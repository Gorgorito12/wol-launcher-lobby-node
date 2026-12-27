/**
 * The room of teams (design 162) as its launchers see it: shuffling, moving several, swapping and
 * changing the open room, through real hello frames on fake sockets over SQLite in memory. The
 * rules themselves are in roomTeams.test.ts, swapRequests.test.ts and roomSettings.test.ts.
 *
 * Three people are in most of these rooms on purpose: a launcher that announces `room_edit`, and an
 * OLDER one beside it, which has to end up seeing the same room from the frames it has always had.
 * Run: `npm test`.
 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher } from 'undici';
import type { FastifyBaseLogger } from 'fastify';
import type { WebSocket } from 'ws';
import { Db } from '../db';
import { signJwt } from '../lib/jwt';
import { sha256Hex } from '../lib/ids';
import type { Config } from '../env';
import type { AppContext } from '../context';
import { resetRatingPrivacyForTests, setRatingPrivate } from '../elo/ratingPrivacy';
import { announceLobbyCreated, configure, finalizeRoom } from './discordAnnounce';
import { LobbyRoomRegistry } from './LobbyRoom';
import { SWAP_TTL_MS } from './swapRequests';

const KEY = 'test-key';
const NEW = ['room_teams', 'room_stake', 'room_edit'];
const OLD = ['room_teams', 'room_stake'];
/** What only a launcher that announced `room_edit` may receive. */
const NEW_FRAMES = ['teams_set', 'teams_preview', 'swap_requested', 'swap_state', 'room_settings_changed'];

type Frame = Record<string, any>;

class FakeWs extends EventEmitter {
    readyState = 1;
    frames: Frame[] = [];
    send(data: string): void { this.frames.push(JSON.parse(data)); }
    close(): void { this.readyState = 3; this.emit('close'); }
    last(type: string): Frame | undefined { return this.frames.filter((f) => f.type === type).at(-1); }
    all(type: string): Frame[] { return this.frames.filter((f) => f.type === type); }
    types(): string[] { return this.frames.map((f) => f.type); }
}

const settle = () => new Promise((r) => setImmediate(r));

interface Seat {
    id: string;
    team?: 1 | 2;
    /** Announced features; NEW when absent. */
    features?: string[];
    role?: 'spectator';
    /** Team rating and matches, 1500 over 20 when absent; and the 1v1 ones. */
    rating?: number;
    games?: number;
    solo?: number;
}

interface World {
    db: Db;
    ctx: AppContext;
    ws: Record<string, FakeWs>;
    say(who: string, frame: object): Promise<void>;
    join(seat: Seat): Promise<FakeWs>;
    row(): Record<string, any>;
    teams(): Record<string, number | null>;
    clear(): void;
}

/** A room with these people already in it, the first one its host. */
async function world(seats: Seat[], lobby: Record<string, unknown> = {}): Promise<World> {
    resetRatingPrivacyForTests();
    const db = new Db(':memory:');
    db.migrate('migrations');
    const raw = db.raw();
    const rooms = new LobbyRoomRegistry();
    const ctx = {
        db, rooms,
        config: {
            jwtSigningKey: KEY, lobbyMaxPlayers: 8, rankedModIds: ['*'], discordWebhookUrls: [], ipHashSecret: 's',
            chatMsgsPerMin: 100,
        },
        globalChat: { refreshPlayers() { /* nobody is watching */ } },
    } as unknown as AppContext;
    const addUser = (s: Seat) => {
        raw.prepare(`INSERT INTO users (id, discord_id, discord_username, display_name) VALUES (?, ?, ?, ?)`)
            .run(s.id, `dc-${s.id}`, s.id, s.id);
        const rate = raw.prepare(
            `INSERT INTO player_ratings (user_id, mode, rating, rd, volatility, games_played, last_rated_at)
             VALUES (?, ?, ?, 72, 0.06, ?, datetime('now'))`);
        rate.run(s.id, 'team', s.rating ?? 1500, s.games ?? 20);
        rate.run(s.id, 'default', s.solo ?? 1500, 20);
    };
    const seat = (s: Seat) => raw.prepare(
        `INSERT INTO lobby_members (lobby_id, user_id, role, team) VALUES ('L', ?, ?, ?)`,
    ).run(s.id, s.role ?? 'player', s.team ?? null);
    seats.forEach(addUser);
    const cols = {
        id: 'L', host_user_id: seats[0]!.id, title: 'Sala', mod_id: 'wol', mod_combined_hash: 'h', status: 'open',
        max_players: 4, competitive: 1, ...lobby,
    };
    raw.prepare(`INSERT INTO lobbies (${Object.keys(cols).join(', ')}) VALUES (${Object.keys(cols).map(() => '?').join(', ')})`)
        .run(...Object.values(cols));
    seats.forEach(seat);

    const room = rooms.getOrCreate('L', seats[0]!.id);
    const ws: Record<string, FakeWs> = {};
    const hello = async (s: Seat) => {
        const sock = new FakeWs();
        room.handleConnection(sock as unknown as WebSocket, ctx);
        const now = Math.floor(Date.now() / 1000);
        const token = await signJwt({ sub: s.id, du: s.id, iat: now, exp: now + 3600 }, KEY);
        sock.emit('message', Buffer.from(JSON.stringify({ type: 'hello', token, features: s.features ?? NEW })));
        await settle();
        assert.ok(sock.last('room_state'), `${s.id} got in`);
        ws[s.id] = sock;
        return sock;
    };
    for (const s of seats) await hello(s);
    const w: World = {
        db, ctx, ws,
        async say(who, frame) {
            ws[who]!.emit('message', Buffer.from(JSON.stringify(frame)));
            await settle();
        },
        async join(s) {
            addUser(s);
            seat(s);
            return hello(s);
        },
        row: () => raw.prepare(`SELECT * FROM lobbies WHERE id = 'L'`).get() as Record<string, any>,
        teams: () => Object.fromEntries((raw.prepare(`SELECT user_id, team FROM lobby_members`).all() as
            { user_id: string; team: number | null }[]).map((r) => [r.user_id, r.team])),
        clear: () => { for (const s of Object.values(ws)) s.frames.length = 0; },
    };
    w.clear();
    return w;
}

/** The room an older launcher draws: who is on which side by `member_team` alone. */
function drawnBy(ws: FakeWs, from: Record<string, number | null>): Record<string, number | null> {
    const out = { ...from };
    for (const f of ws.all('member_team')) out[f.user_id] = f.team;
    return out;
}

/** The worked example of the design, seated as 1480+1700 against 1560+1300 (71 to 29). */
const lopsided = (over: Record<string, Partial<Seat>> = {}): Seat[] => [
    { id: 'host', team: 1, rating: 1480 }, { id: 'ana', team: 1, rating: 1700 },
    { id: 'luis', team: 2, rating: 1560 }, { id: 'sara', team: 2, rating: 1300 },
].map((s) => ({ ...s, ...over[s.id] }) as Seat);

const START = { host: 1, ana: 1, luis: 2, sara: 2 } as const;
const EVEN = { host: 1, ana: 2, luis: 1, sara: 2 } as const;

const codeOf = (ws: FakeWs) => ws.last('error')?.code;

// ---------------------------------------------------------------- hello

test('hello: the room says it takes the new frames, and who else does', async () => {
    const w = await world([{ id: 'host' }, { id: 'old', features: OLD }]);
    const ana = await w.join({ id: 'ana' });
    const state = ana.last('room_state')!;
    assert.equal(state.room_edit, true);
    assert.equal(state.members.host.room_edit, true);
    assert.equal('room_edit' in state.members.old, false, 'absent, never false');
    // The shape as it is now: the list she came from may be older than a change of it.
    assert.deepEqual(
        [state.title, state.max_players, state.spectator_slots, state.competitive, state.game_rules, state.friends_only, state.is_private],
        ['Sala', 4, 0, true, 0, false, false]);
    assert.equal(w.ws.host!.last('member_joined')!.room_edit, true);
    const late = await w.join({ id: 'late', features: OLD });
    assert.equal('room_edit' in w.ws.host!.last('member_joined')!, false);
    assert.equal(late.last('room_state')!.room_edit, true);
});

// ---------------------------------------------------------------- shuffle

test('THE ONE THAT MATTERS: a shuffle reaches the new launchers whole and an older one player by player', async () => {
    const w = await world(lopsided({ luis: { features: OLD } }));
    await w.say('ana', { type: 'ready', ready: true });
    w.clear();
    await w.say('host', { type: 'shuffle_teams' });
    assert.deepEqual(w.ws.ana!.last('teams_set'), {
        type: 'teams_set', teams: EVEN, by: 'host', how: 'shuffle', same: false, odds: { 1: 53, 2: 47 },
    });
    assert.deepEqual(w.teams(), EVEN);
    // The older one draws the same teams, and never hears a frame it does not know.
    assert.deepEqual(drawnBy(w.ws.luis!, START), EVEN);
    assert.equal(w.ws.luis!.all('member_team').length, 2, 'one per player who moved');
    assert.equal(w.ws.luis!.types().some((t) => NEW_FRAMES.includes(t)), false);
    // Everybody: the moves first, then what they add up to, then the odds.
    const order = w.ws.host!.types().filter((t) => ['member_team', 'teams_set', 'room_odds'].includes(t));
    assert.deepEqual(order, ['member_team', 'member_team', 'teams_set', 'room_odds']);
    assert.equal(w.ws.ana!.all('member_ready').length, 0, 'nobody has to say ready again');
});

test('again: the same split is the only even one, and it says so without moving anybody', async () => {
    const w = await world(lopsided());
    await w.say('host', { type: 'shuffle_teams' });
    w.clear();
    await w.say('host', { type: 'shuffle_teams' });
    assert.equal(w.ws.ana!.last('teams_set')!.same, true);
    assert.deepEqual(w.ws.ana!.last('teams_set')!.teams, EVEN);
    assert.equal(w.ws.ana!.all('member_team').length, 0);
});

test('a room that is not full is not shuffled', async () => {
    const w = await world(lopsided().slice(0, 3));
    await w.say('host', { type: 'shuffle_teams' });
    assert.equal(codeOf(w.ws.host!), 'teams_not_full');
    assert.deepEqual(w.ws.host!.last('error')!.details, { have: 3, need: 4 });
    await w.say('ana', { type: 'shuffle_teams' });
    assert.equal(codeOf(w.ws.ana!), 'forbidden');
});

test('PRIVACY: with somebody placing, or keeping his rating to himself, no frame carries the odds', async () => {
    for (const hide of ['placing', 'private'] as const) {
        // Two team matches: his 1v1 decides the split, and nobody is told a number about it.
        const w = await world(lopsided(hide === 'placing' ? { ana: { rating: 1500, games: 2, solo: 1700 } } : {}));
        if (hide === 'private') setRatingPrivate('ana', true);
        await w.say('host', { type: 'shuffle_teams' });
        assert.deepEqual(w.ws.host!.last('teams_set')!.teams, EVEN, hide);
        await w.say('host', { type: 'preview_teams', teams: { ana: 1, luis: 2 } });
        await w.say('host', { type: 'set_teams', teams: { ana: 1, luis: 2 } });
        await w.say('host', { type: 'swap_teams', user_id: 'luis' });
        assert.equal(w.ws.host!.all('teams_set').length, 3);
        assert.equal(w.ws.host!.all('teams_preview').length, 1);
        for (const f of [...w.ws.host!.frames, ...w.ws.sara!.frames]) {
            assert.equal('odds' in f, false, `${hide}: ${f.type} carries odds`);
            if (f.type === 'room_odds') assert.equal(f.teams, null);
        }
    }
    resetRatingPrivacyForTests();
});

// ---------------------------------------------------------------- several at once

test('the edit: one too many changes nothing at all; two full teams can trade', async () => {
    const w = await world(lopsided());
    await w.say('host', { type: 'set_teams', teams: { luis: 1 } });
    assert.equal(codeOf(w.ws.host!), 'team_full');
    await w.say('host', { type: 'set_teams', teams: { ana: 2, luis: 1, gone: 1 } });
    assert.equal(codeOf(w.ws.host!), 'not_in_room');
    assert.deepEqual(w.teams(), START);
    assert.equal(w.ws.ana!.all('member_team').length, 0);
    assert.equal(w.ws.ana!.all('teams_set').length, 0);

    await w.say('host', { type: 'set_teams', teams: { ana: 2, luis: 1 } });
    assert.deepEqual(w.ws.sara!.last('teams_set'),
        { type: 'teams_set', teams: EVEN, by: 'host', how: 'edit', odds: { 1: 53, 2: 47 } });
    await w.say('host', { type: 'set_teams', teams: { sara: null } });
    assert.deepEqual(w.ws.sara!.last('teams_set')!.teams, { ...EVEN, sara: null });
    assert.deepEqual(w.ws.sara!.last('teams_set')!.odds, w.ws.sara!.last('room_odds')!.teams, 'whatever room_odds says');
    assert.equal(w.teams().sara, null);
    await w.say('host', { type: 'set_teams', teams: { ana: null } });
    assert.equal('odds' in w.ws.sara!.last('teams_set')!, false, 'nor when it says nothing: a side is empty');
    await w.say('host', { type: 'set_teams', teams: { ana: 2 } });

    // Nothing to change: his editor is answered, and the room hears nothing.
    w.clear();
    await w.say('host', { type: 'set_teams', teams: { ana: 2 } });
    assert.equal(w.ws.host!.all('teams_set').length, 1);
    assert.equal(w.ws.ana!.all('teams_set').length, 0);
    await w.say('ana', { type: 'set_teams', teams: { ana: 1 } });
    assert.equal(codeOf(w.ws.ana!), 'forbidden');
});

test('the preview: only the host hears it, the odds are those of the teams asked about, and nothing moves', async () => {
    const w = await world(lopsided());
    await w.say('host', { type: 'preview_teams', teams: { ana: 2, luis: 1 } });
    assert.deepEqual(w.ws.host!.frames, [{ type: 'teams_preview', teams: EVEN, odds: { 1: 53, 2: 47 } }]);
    await w.say('host', { type: 'preview_teams', teams: {} });
    assert.deepEqual(w.ws.host!.last('teams_preview'), { type: 'teams_preview', teams: START, odds: { 1: 71, 2: 29 } });
    await w.say('host', { type: 'preview_teams', teams: { luis: 1 } });
    assert.equal(codeOf(w.ws.host!), 'team_full');
    assert.deepEqual(w.teams(), START);
    for (const id of ['ana', 'luis', 'sara']) assert.equal(w.ws[id]!.frames.length, 0, id);
    await w.say('ana', { type: 'preview_teams', teams: {} });
    assert.equal(codeOf(w.ws.ana!), 'forbidden');
});

// ---------------------------------------------------------------- swapping

test('a swap that is accepted: he is asked, both move, and everybody is told once', async () => {
    const w = await world(lopsided());
    await w.say('ana', { type: 'swap_teams', user_id: 'luis' });
    assert.deepEqual(w.ws.luis!.frames, [{ type: 'swap_requested', from: 'ana' }]);
    assert.deepEqual(w.ws.ana!.frames, [{ type: 'swap_state', to: 'luis', state: 'waiting' }]);
    assert.equal(w.ws.host!.frames.length + w.ws.sara!.frames.length, 0, 'nobody else hears it');

    await w.say('luis', { type: 'swap_answer', from: 'ana', accept: true });
    assert.deepEqual(w.teams(), EVEN);
    assert.deepEqual(w.ws.sara!.last('teams_set'),
        { type: 'teams_set', teams: EVEN, by: 'ana', how: 'swap', with: 'luis', odds: { 1: 53, 2: 47 } });
    assert.deepEqual(w.ws.ana!.all('swap_state').map((f) => f.state), ['waiting', 'accepted']);
    const types = w.ws.ana!.types();
    assert.ok(types.lastIndexOf('swap_state') > types.indexOf('teams_set'), 'he is already in his new team');
    assert.equal(w.ws.luis!.all('swap_state').length, 0, 'he answered it himself');
    assert.equal(w.ws.host!.all('swap_state').length, 0);
});

test('a "no": only whoever asked is told, and he waits before asking the same person again', async () => {
    const w = await world(lopsided());
    await w.say('ana', { type: 'swap_teams', user_id: 'luis' });
    await w.say('luis', { type: 'swap_answer', from: 'ana', accept: false });
    assert.deepEqual(w.ws.ana!.last('swap_state'), { type: 'swap_state', to: 'luis', state: 'declined' });
    assert.deepEqual(w.teams(), START);
    await w.say('ana', { type: 'swap_teams', user_id: 'luis' });
    assert.equal(codeOf(w.ws.ana!), 'swap_wait');
    assert.deepEqual(w.ws.ana!.last('error')!.details, { retry_after: 30 });
    await w.say('ana', { type: 'swap_teams', user_id: 'sara' });
    assert.deepEqual(w.ws.sara!.last('swap_requested'), { type: 'swap_requested', from: 'ana' });
    // One at a time, and the one being asked is taken too.
    await w.say('ana', { type: 'swap_teams', user_id: 'luis' });
    assert.equal(codeOf(w.ws.ana!), 'swap_busy');
    await w.say('sara', { type: 'swap_teams', user_id: 'host' });
    assert.equal(codeOf(w.ws.sara!), 'swap_busy');
});

/** What the two hear when a request ends without an answer. */
function assertOver(w: World, state: 'cancelled' | 'expired'): void {
    assert.deepEqual(w.ws.ana!.last('swap_state'), { type: 'swap_state', to: 'luis', state });
    // His window was asking him: without this it would go on doing it.
    assert.deepEqual(w.ws.luis!.last('swap_state'), { type: 'swap_state', from: 'ana', to: 'luis', state: 'cancelled' });
}

test('nobody answers: it expires at 30 seconds, not before', async (t: TestContext) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    const w = await world(lopsided());
    await w.say('ana', { type: 'swap_teams', user_id: 'luis' });
    t.mock.timers.tick(SWAP_TTL_MS - 1);
    assert.equal(w.ws.ana!.last('swap_state')!.state, 'waiting');
    t.mock.timers.tick(1);
    assertOver(w, 'expired');
    assert.deepEqual(w.teams(), START);
    // An answer that was already on its way says the same thing again and moves nobody.
    w.clear();
    await w.say('luis', { type: 'swap_answer', from: 'ana', accept: true });
    assert.deepEqual(w.ws.luis!.frames, [{ type: 'swap_state', from: 'ana', to: 'luis', state: 'cancelled' }]);
    assert.deepEqual(w.teams(), START);
    // Not a "no": she may ask again at once, and the first one's timer says nothing about it.
    await w.say('ana', { type: 'swap_teams', user_id: 'luis' });
    assert.equal(w.ws.ana!.last('swap_state')!.state, 'waiting');
});

test('it ends when it stops making sense: withdrawn, somebody leaves, the teams move, the game starts', async () => {
    const ends: Record<string, (w: World) => Promise<void>> = {
        withdrawn: (w) => w.say('ana', { type: 'swap_cancel' }),
        'the host shuffles': (w) => w.say('host', { type: 'shuffle_teams' }),
        'the host edits': (w) => w.say('host', { type: 'set_teams', teams: { host: 2, sara: 1 } }),
        'the host moves somebody': (w) => w.say('host', { type: 'move_player', user_id: 'sara', team: null }),
        'the host swaps with somebody else': (w) => w.say('host', { type: 'swap_teams', user_id: 'sara' }),
        'one of them leaves his team': (w) => w.say('luis', { type: 'set_team', team: null }),
        'the countdown starts': (w) => w.say('host', { type: 'start_game' }),
        'the room changes': (w) => w.say('host', { type: 'room_settings', title: 'Otra sala' }),
    };
    for (const [why, end] of Object.entries(ends)) {
        const w = await world(lopsided());
        await w.say('ana', { type: 'swap_teams', user_id: 'luis' });
        await end(w);
        assert.equal(w.ws.ana!.last('swap_state')!.state, 'cancelled', why);
        assertOver(w, 'cancelled');
        const before = w.teams();
        await w.say('luis', { type: 'swap_answer', from: 'ana', accept: true });
        assert.deepEqual(w.teams(), before, `${why}: a late yes moves nobody`);
    }
    // Something else happening to the room does not end it.
    const w = await world(lopsided());
    await w.say('ana', { type: 'swap_teams', user_id: 'luis' });
    await w.say('sara', { type: 'set_team', team: null });
    await w.say('host', { type: 'preview_teams', teams: {} });
    await w.say('sara', { type: 'ready', ready: true });
    assert.equal(w.ws.ana!.last('swap_state')!.state, 'waiting');
});

test('it ends when either of them goes, and the other one is told', async () => {
    for (const goes of ['ana', 'luis']) {
        const w = await world(lopsided());
        await w.say('ana', { type: 'swap_teams', user_id: 'luis' });
        w.ws[goes]!.close();
        await settle();
        const stays = w.ws[goes === 'ana' ? 'luis' : 'ana']!;
        assert.equal(stays.last('swap_state')!.state, 'cancelled', goes);
    }
});

test('the host swaps at once, even with an older launcher; nobody else can ask one', async () => {
    const w = await world(lopsided({ luis: { features: OLD } }));
    await w.say('ana', { type: 'swap_teams', user_id: 'luis' });
    assert.equal(codeOf(w.ws.ana!), 'swap_needs_update');
    assert.equal(w.ws.luis!.frames.length, 0);

    await w.say('host', { type: 'swap_teams', user_id: 'luis' });
    assert.deepEqual(w.teams(), { host: 2, ana: 1, luis: 1, sara: 2 });
    assert.deepEqual(drawnBy(w.ws.luis!, START), w.teams());
    assert.equal(w.ws.luis!.types().some((t) => NEW_FRAMES.includes(t)), false);
    const set = w.ws.ana!.last('teams_set')!;
    assert.deepEqual([set.how, set.by, set.with], ['swap', 'host', 'luis']);
    assert.equal(w.ws.host!.all('swap_state').length, 0, 'there was nothing to wait for');
    await w.say('ana', { type: 'swap_teams', user_id: 'luis' });
    assert.equal(codeOf(w.ws.ana!), 'bad_team', 'the same side now');
});

// ---------------------------------------------------------------- an older launcher

test('an older launcher hears nothing new, whatever happens in the room', async () => {
    const w = await world(lopsided({ sara: { features: OLD } }));
    await w.say('host', { type: 'shuffle_teams' });
    await w.say('host', { type: 'set_teams', teams: { host: 1, ana: 1, luis: 2, sara: 2 } });
    await w.say('ana', { type: 'swap_teams', user_id: 'luis' });
    await w.say('luis', { type: 'swap_answer', from: 'ana', accept: true });
    await w.say('host', { type: 'room_settings', title: 'Otra sala', friends_only: true });
    assert.equal(w.ws.sara!.types().some((t) => NEW_FRAMES.includes(t)), false);
    assert.deepEqual(drawnBy(w.ws.sara!, START), EVEN);
    assert.equal(w.ws.sara!.last('room_renamed')!.title, 'Otra sala');
});

// ---------------------------------------------------------------- the open room changes

test('2v2 to casual: ready comes off, the teams stay, and everybody is told what the room is', async () => {
    const w = await world(lopsided());
    await w.say('ana', { type: 'ready', ready: true });
    w.clear();
    await w.say('host', { type: 'room_settings', competitive: false, game_rules: 5 });
    assert.deepEqual(w.ws.luis!.last('room_settings_changed'), {
        type: 'room_settings_changed', title: 'Sala', max_players: 4, spectator_slots: 0, competitive: false,
        game_rules: 5, friends_only: false, is_private: false, changed: ['competitive', 'game_rules'],
        ready_cleared: true, teams: START, by: 'host',
    });
    assert.deepEqual(w.ws.luis!.all('member_ready'), [{ type: 'member_ready', user_id: 'ana', ready: false }]);
    assert.equal(w.ws.luis!.all('member_team').length, 0);
    assert.deepEqual([w.row().competitive, w.row().game_rules], [0, 5]);
    // Changing it back at once is too soon; what changes nothing is answered to him alone.
    await w.say('host', { type: 'room_settings', competitive: true });
    assert.equal(codeOf(w.ws.host!), 'settings_too_fast');
    w.clear();
    await w.say('host', { type: 'room_settings', competitive: false });
    assert.deepEqual(w.ws.host!.last('room_settings_changed')!.changed, []);
    assert.equal(w.ws.luis!.frames.length, 0);
});

test('a casual room with five becomes a 3v3, and what was played in it before stays casual', async () => {
    const w = await world(['host', 'a', 'b', 'c', 'd'].map((id) => ({ id })), {
        max_players: 8, competitive: 0, game_rules: 5,
        started_at: '2026-12-26 10:00:00', ended_at: '2026-12-26 10:40:00', roster_at_start: '["host","a"]',
    });
    await w.say('host', { type: 'room_settings', competitive: true, max_players: 6 });
    const f = w.ws.a!.last('room_settings_changed')!;
    assert.deepEqual([f.competitive, f.max_players, f.game_rules], [true, 6, 0]);
    assert.deepEqual(f.changed, ['max_players', 'competitive', 'game_rules']);
    const row = w.row();
    assert.deepEqual([row.competitive, row.max_players, row.started_at, row.roster_at_start], [1, 6, null, '[]']);
    // The new shape is what the room runs on: six seats, so three a side.
    for (const id of ['host', 'a', 'b']) await w.say(id, { type: 'set_team', team: 1 });
    assert.equal(w.teams().b, 1);
    await w.say('c', { type: 'set_team', team: 1 });
    assert.equal(codeOf(w.ws.c!), 'team_full');
    await w.say('host', { type: 'start_game' });
    assert.equal(codeOf(w.ws.host!), 'start_missing_players');
    assert.deepEqual(w.ws.host!.last('error')!.details, { have: 5, need: 6 });
});

test('a 1v1 with four inside is refused, and nothing changes', async () => {
    const w = await world(lopsided());
    await w.say('host', { type: 'room_settings', title: 'Uno contra uno', max_players: 2 });
    assert.equal(codeOf(w.ws.host!), 'room_too_small');
    assert.deepEqual(w.ws.host!.last('error')!.details, { have: 4, need: 2, role: 'player' });
    assert.deepEqual([w.row().title, w.row().max_players], ['Sala', 4]);
    assert.equal(w.ws.ana!.frames.length, 0);
    await w.say('ana', { type: 'room_settings', title: 'Mia' });
    assert.equal(codeOf(w.ws.ana!), 'forbidden');
    await w.say('host', { type: 'room_settings', title: ' a ' });
    assert.equal(codeOf(w.ws.host!), 'bad_title');
});

test('with an older launcher inside, the shape waits for it; the name does not', async () => {
    const w = await world(lopsided({ luis: { features: OLD } }));
    await w.say('luis', { type: 'ready', ready: true });
    w.clear();
    await w.say('host', { type: 'room_settings', competitive: false });
    assert.equal(codeOf(w.ws.host!), 'members_need_update');
    assert.deepEqual(w.ws.host!.last('error')!.details, { user_ids: ['luis'] });
    assert.equal(w.row().competitive, 1);

    await w.say('host', { type: 'room_settings', title: 'Otra sala' });
    assert.equal(w.row().title, 'Otra sala');
    assert.deepEqual(w.ws.luis!.last('room_renamed'), { type: 'room_renamed', title: 'Otra sala', by: 'host' });
    assert.equal(w.ws.luis!.all('member_ready').length, 0, 'the same game: he is still ready');
    assert.equal(w.ws.ana!.last('room_settings_changed')!.ready_cleared, false);
});

test('2v2 to 3v3 keeps the teams; three on a side to a 2v2 empties them, for everybody', async () => {
    const w = await world(lopsided());
    await w.say('host', { type: 'room_settings', max_players: 6 });
    assert.deepEqual(w.ws.ana!.last('room_settings_changed')!.teams, START);
    assert.deepEqual(w.teams(), START);

    const three = await world([
        { id: 'host', team: 1 }, { id: 'ana', team: 1 }, { id: 'luis', team: 1 }, { id: 'sara', team: 2 },
    ], { max_players: 6 });
    await three.say('host', { type: 'room_settings', max_players: 4 });
    const none = { host: null, ana: null, luis: null, sara: null };
    assert.deepEqual(three.ws.ana!.last('room_settings_changed')!.teams, none);
    assert.deepEqual(three.teams(), none);
    assert.deepEqual(drawnBy(three.ws.ana!, { host: 1, ana: 1, luis: 1, sara: 2 }), none);
    const types = three.ws.ana!.types();
    assert.ok(types.indexOf('room_settings_changed') > types.lastIndexOf('member_team'));
});

test('the password is stored hashed, is in no frame, and an empty one takes it off', async (t: TestContext) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    const w = await world(lopsided());
    await w.say('host', { type: 'room_settings', password: 'secreta-123' });
    assert.deepEqual([w.row().is_private, w.row().password_hash], [1, await sha256Hex('secreta-123')]);
    const f = w.ws.ana!.last('room_settings_changed')!;
    assert.deepEqual([f.is_private, f.changed, f.ready_cleared], [true, ['password'], false]);
    for (const ws of Object.values(w.ws)) {
        const said = JSON.stringify(ws.frames);
        assert.equal(said.includes('secreta-123') || said.includes(w.row().password_hash), false);
    }
    t.mock.timers.tick(2000);
    await w.say('host', { type: 'room_settings', title: 'Con clave' });
    assert.equal(w.row().is_private, 1, 'a change that does not name it leaves it');
    t.mock.timers.tick(2000);
    await w.say('host', { type: 'room_settings', password: '' });
    assert.deepEqual([w.row().is_private, w.row().password_hash], [0, null]);
    assert.equal(w.ws.ana!.last('room_settings_changed')!.is_private, false);
});

test('a competitive game waiting for its result keeps the room competitive, not its name', async () => {
    const last = { started_at: '2026-12-26 10:00:00', ended_at: '2026-12-26 10:40:00', roster_at_start: '["host","ana"]' };
    const w = await world(lopsided(), last);
    const reported = (id: string, at: string) => w.db.raw().prepare(
        `INSERT INTO matches (id, lobby_id, host_user_id, mod_id, mod_combined_hash, started_at, ended_at, created_at)
         VALUES (?, 'L', 'host', 'wol', 'h', 'x', 'x', ?)`).run(id, at);
    reported('m1', '2026-12-26 09:40:00');
    await w.say('host', { type: 'room_settings', competitive: false });
    assert.equal(codeOf(w.ws.host!), 'game_in_progress', 'the game before that one was reported, not this one');
    await w.say('host', { type: 'room_settings', title: 'Otra sala' });
    assert.equal(w.row().title, 'Otra sala');

    const done = await world(lopsided(), last);
    done.db.raw().prepare(
        `INSERT INTO matches (id, lobby_id, host_user_id, mod_id, mod_combined_hash, started_at, ended_at, created_at)
         VALUES ('m2', 'L', 'host', 'wol', 'h', 'x', 'x', '2026-12-26 10:41:00')`).run();
    await done.say('host', { type: 'room_settings', competitive: false });
    assert.equal(done.row().competitive, 0);
});

// ---------------------------------------------------------------- the room's Discord message

/**
 * A pretend Discord: what is sent to the webhook is kept, in order, and nothing can leave this
 * machine. A POST is answered after `postDelayMs`, so a room can change while it is on its way.
 */
function discord(t: TestContext, db: Db, postDelayMs = 1): Frame[] {
    const before = getGlobalDispatcher();
    const agent = new MockAgent();
    agent.disableNetConnect();
    setGlobalDispatcher(agent);
    const sent: Frame[] = [];
    for (const method of ['POST', 'PATCH']) {
        agent.get('https://discord.invalid')
            .intercept({ path: (p) => p.startsWith('/api/webhooks/1/x'), method })
            .reply(200, (o) => {
                const embed = JSON.parse(String(o.body)).embeds[0];
                const field = (name: string) => embed.fields.find((f: Frame) => f.name === name)?.value;
                sent.push({
                    method, title: embed.title.slice(embed.title.indexOf(' ') + 1), players: field('Players'),
                    status: field('Status').split(' ')[1], ranked: field('Mode') !== undefined, rules: field('Rules'),
                });
                return { id: '99' };
            })
            .delay(method === 'POST' ? postDelayMs : 1)
            .persist();
    }
    const quiet = { info() {}, warn() {}, debug() {}, error() {} } as unknown as FastifyBaseLogger;
    const config = (discordWebhookUrls: string[]) =>
        ({ discordWebhookUrls, discordWebhookModIds: [['*']], discordPlayersRoleIds: ['1'] }) as unknown as Config;
    configure(config(['https://discord.invalid/api/webhooks/1/x']), quiet, db);
    t.after(async () => {
        // The announcer remembers rooms for the life of the process: end this one while Discord is
        // still pretend, so no later test edits its message for real.
        finalizeRoom('L');
        await new Promise((r) => setTimeout(r, 50));
        configure(config([]), quiet, db);
        setGlobalDispatcher(before);
        await agent.close();
    });
    return sent;
}

const waitFor = async (what: string, done: () => boolean) => {
    for (let i = 0; i < 400 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(done(), `${what}: never happened`);
};
const announced = { discord_targets: '[{"w":"1","m":"99"}]', current_players: 4 };

test('Discord: the message follows the change, in a room the previous process announced too', async (t: TestContext) => {
    const w = await world(lopsided(), announced);
    const sent = discord(t, w.db);
    await w.say('host', { type: 'room_settings', title: 'Otra sala', competitive: false, game_rules: 5, max_players: 6 });
    await waitFor('the edit', () => sent.length > 0);
    const rules = sent[0]!.rules;
    assert.ok(rules, 'the rules are on it');
    assert.deepEqual(sent, [{ method: 'PATCH', title: 'Otra sala', players: '4 / 6', status: 'Open', ranked: false, rules }]);
    assert.ok(w.row().discord_targets, 'still followed');
});

test('Discord: a room that stops being for everybody stops inviting, once, and is forgotten', async (t: TestContext) => {
    for (const change of [{ password: 'x' }, { friends_only: true }]) {
        const w = await world(lopsided(), announced);
        const sent = discord(t, w.db);
        await w.say('host', { type: 'room_settings', title: 'Otra sala', ...change });
        await waitFor('the last edit', () => sent.length > 0);
        assert.deepEqual(sent.map((s) => [s.method, s.status]), [['PATCH', 'Closed']]);
        assert.equal(w.row().discord_targets, null);
        assert.equal(w.row().status, 'open', 'the room itself goes on');
        // Neither a later change nor the rename that travelled with this one brings it back.
        await w.say('host', { type: 'start_game' });
        await new Promise((r) => setTimeout(r, 2200));
        assert.equal(sent.length, 1, JSON.stringify(change));
    }
});

test('Discord: closed to strangers while its message was still being posted', async (t: TestContext) => {
    const w = await world(lopsided());
    const sent = discord(t, w.db, 150);
    const posting = announceLobbyCreated({
        id: 'L', title: 'Sala', modId: 'wol', maxPlayers: 4, isPrivate: false, hostName: 'host', hostAvatar: null,
        competitive: true, gameRules: 0,
    });
    await w.say('host', { type: 'room_settings', password: 'x' });
    await posting;
    assert.deepEqual(sent.map((s) => [s.method, s.status]), [['POST', 'Open'], ['PATCH', 'Closed']]);
    assert.equal(w.row().discord_targets, null, 'nothing is left to edit it back');
});

// ---------------------------------------------------------------- where none of it applies

test('tournament, quick match and a game under way refuse all of it', async () => {
    const teamFrames = [
        { type: 'shuffle_teams' }, { type: 'set_teams', teams: { ana: 2, luis: 1 } },
        { type: 'preview_teams', teams: {} }, { type: 'swap_teams', user_id: 'luis' },
    ];
    const expect = async (w: World, team: string, settings: string) => {
        for (const f of teamFrames) {
            w.clear();
            await w.say('host', f);
            assert.equal(codeOf(w.ws.host!), team, f.type);
        }
        const before = JSON.stringify(w.row());
        await w.say('host', { type: 'room_settings', title: 'Otra sala', competitive: false });
        assert.equal(codeOf(w.ws.host!), settings);
        assert.equal(JSON.stringify(w.row()), before);
    };
    await expect(await world(lopsided(), { tournament_match_id: 'tm1' }), 'tournament_side_locked', 'room_fixed');
    await expect(await world(lopsided(), { matchmaking_match_id: 'q1' }), 'team_not_supported', 'room_fixed');
    const started = await world(lopsided());
    await started.say('host', { type: 'start_game' });
    assert.ok(started.ws.ana!.last('game_countdown'));
    await expect(started, 'game_in_progress', 'game_in_progress');
    assert.deepEqual(started.teams(), START);
    // After a restart the room forgot the countdown; its row did not.
    const restarted = await world(lopsided(), { status: 'in_game', started_at: '2026-12-26 10:00:00' });
    await restarted.say('host', { type: 'room_settings', title: 'Otra sala' });
    assert.equal(codeOf(restarted.ws.host!), 'game_in_progress');
});

// ---------------------------------------------------------------- casual rooms: a side is optional

test('CASUAL: everybody may pick a side, nobody has to, and half a line-up is not a line-up', async () => {
    const w = await world([{ id: 'host' }, { id: 'ana' }, { id: 'luis', features: OLD }], { competitive: 0 });
    await w.say('host', { type: 'set_team', team: 1 });
    await w.say('luis', { type: 'set_team', team: 2 });
    assert.deepEqual(w.ws.ana!.all('member_team').map((f) => [f.user_id, f.team]), [['host', 1], ['luis', 2]]);
    const sara = await w.join({ id: 'sara' });
    const { members } = sara.last('room_state')!;
    assert.deepEqual([members.host.team, members.ana.team, members.luis.team], [1, null, 2], 'each one\'s own mark');

    await w.say('host', { type: 'start_game' });
    for (const ws of Object.values(w.ws)) assert.equal(ws.last('game_countdown')!.teams, null);
    assert.equal(w.row().status, 'in_game');
    assert.equal(w.row().teams_at_start, null);

    // Three against one is their business; and with everybody on a side it is a whole line-up.
    const full = await world(lopsided({ luis: { team: 1 } }), { competitive: 0 });
    await full.say('host', { type: 'start_game' });
    assert.equal(full.row().status, 'in_game');
});

test('CASUAL: with everybody marked the countdown says it, as it always has', async () => {
    const w = await world(lopsided(), { competitive: 0 });
    await w.say('host', { type: 'start_game' });
    assert.deepEqual(w.ws.ana!.last('game_countdown')!.teams, START);
});

// ---------------------------------------------------------------- the dll says it takes the team

test('whether a player\'s game takes him to his team is told to everybody, and to whoever arrives', async () => {
    const w = await world([{ id: 'host' }, { id: 'old', features: OLD }]);
    await w.say('host', { type: 'set_lan_auto', auto: true, team: true });
    assert.deepEqual(w.ws.old!.last('member_lan_auto'),
        { type: 'member_lan_auto', user_id: 'host', lan_auto: true, lan_team: true });
    await w.say('old', { type: 'set_lan_auto', auto: true });
    assert.deepEqual(w.ws.host!.last('member_lan_auto'), { type: 'member_lan_auto', user_id: 'old', lan_auto: true });
    const ana = await w.join({ id: 'ana' });
    const { members } = ana.last('room_state')!;
    assert.equal(members.host.lanTeam, true);
    assert.equal('lanTeam' in members.old, false, 'nobody said, so nobody is told "by hand"');
});

test('a room chat line can answer another, for everybody in the room and whoever comes later', async () => {
    const w = await world([{ id: 'ana' }, { id: 'beto', features: OLD }]);
    await w.say('ana', { type: 'chat', body: 'listos?' });
    const said = w.ws.beto!.last('chat')!.line.id;
    await w.say('beto', { type: 'chat', body: 'si', reply_to: said });
    const quote = { id: said, userId: 'ana', login: 'ana', body: 'listos?' };
    assert.deepEqual(w.ws.ana!.last('chat')!.line.reply, quote);
    await w.say('beto', { type: 'chat', body: 'ya', reply_to: 'gone' });
    assert.equal(w.ws.ana!.last('chat')!.line.body, 'ya');
    assert.equal(w.ws.ana!.last('chat')!.line.reply, undefined);
    const caro = await w.join({ id: 'caro' });
    assert.equal(caro.last('room_state')!.chat_reply, true);
    assert.deepEqual(caro.last('room_state')!.chat.map((l: Frame) => l.reply), [undefined, quote, undefined]);
});
