/**
 * An observer in a room, from the join to the stored result, against SQLite in memory: they take a
 * seat of the room and of the game, and count for nothing else. Run: `npm test`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import Fastify, { type FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import { Db } from '../db';
import { KvStore } from '../kv';
import { HttpError } from '../lib/errors';
import { signJwt } from '../lib/jwt';
import type { AppContext } from '../context';
import { registerMatchesRest } from '../matches/rest';
import { LobbyRoomRegistry } from './LobbyRoom';
import { registerLobbiesRest } from './rest';

const KEY = 'test-key';
type Frame = Record<string, any>;

class FakeWs extends EventEmitter {
    readyState = 1;
    code: number | null = null;
    frames: Frame[] = [];
    send(data: string): void { this.frames.push(JSON.parse(data)); }
    close(code?: number): void {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.code = code ?? null;
        this.emit('close');
    }
    last(type: string): Frame | undefined { return this.frames.filter((f) => f.type === type).at(-1); }
}

/** What the launcher of today announces, and what the one before design 172 did. */
const NEW = ['room_teams', 'room_stake', 'room_edit', 'room_roles'];
const OLD = NEW.slice(0, 3);

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

async function world(room: Record<string, unknown> = {}) {
    const db = new Db(':memory:');
    db.migrate('migrations');
    const raw = db.raw();
    for (const id of ['ana', 'beto', 'obs', 'obs2', 'caro']) {
        // Not new accounts: the rule for those is another matter.
        raw.prepare(`INSERT INTO users (id, discord_id, discord_username, display_name, created_at) VALUES (?, ?, ?, ?, '2025-01-01 00:00:00')`)
            .run(id, `dc-${id}`, id, id);
    }
    const kv = new KvStore(db);
    kv.init();
    const rooms = new LobbyRoomRegistry();
    const ctx = {
        db, kv, rooms,
        config: {
            devAuthBypass: true, minLauncherVersion: '', lobbyMaxPlayers: 8, maxActiveGames: 16, rankedModIds: ['*'],
            discordWebhookUrls: [], ipHashSecret: 'test', jwtSigningKey: KEY, chatMsgsPerMin: 100, competitiveAbandonSeconds: 300,
        },
        globalChat: new Proxy({}, { get: () => () => {} }),
    } as unknown as AppContext;
    const app: FastifyInstance = Fastify();
    app.addHook('preHandler', async (req) => {
        const me = req.headers['x-me'];
        if (typeof me === 'string') { req.authenticated = true; req.userId = me; }
    });
    app.setErrorHandler((err: Error, _req, reply) => err instanceof HttpError
        ? reply.code(err.status).send({ code: err.code })
        : reply.code(500).send({ code: err.stack }));
    registerLobbiesRest(app, ctx);
    registerMatchesRest(app, ctx);
    const post = (url: string, me: string, payload: object = {}) =>
        app.inject({ method: 'POST', url, headers: { 'x-me': me }, payload });

    const created = await post('/lobbies', 'ana', {
        title: 'Sala', mod_id: 'wol', mod_combined_hash: 'h', max_players: 3, spectator_slots: 1, competitive: true, ...room,
    });
    assert.equal(created.statusCode, 201, created.body);
    const id = created.json().id as string;
    const ws: Record<string, FakeWs> = {};
    const w = {
        db, raw, id, ws, post, rooms, ctx,
        join: (me: string, watch = false) => post(`/lobbies/${id}/join`, me, { mod_combined_hash: 'h', as_spectator: watch }),
        /** With the key /join gave (as launchers up to 1.2.0i do), or with their own session. */
        async hello(me: string, joinToken?: string, features: string[] = NEW) {
            const sock = new FakeWs();
            rooms.getOrCreate(id, 'ana').handleConnection(sock as unknown as WebSocket, ctx);
            const now = Math.floor(Date.now() / 1000);
            const token = await signJwt({ sub: me, du: me, iat: now, exp: now + 3600 }, KEY);
            sock.emit('message', Buffer.from(JSON.stringify({ type: 'hello', ...(joinToken ? { join_token: joinToken } : { token }), features })));
            await settle();
            assert.ok(sock.last('room_state'), `${me} got in: ${JSON.stringify(sock.frames)}`);
            ws[me] = sock;
        },
        async say(me: string, frame: object) {
            ws[me]!.emit('message', Buffer.from(JSON.stringify(frame)));
            await settle();
        },
        /** Two or more at the same instant: nobody's answer is waited for. */
        async atOnce(...said: [string, object][]) {
            for (const [me, frame] of said) ws[me]!.emit('message', Buffer.from(JSON.stringify(frame)));
            await settle();
        },
        /** One more player, in, with the launcher they have. */
        async enter(me: string, watch = false, features = NEW) {
            assert.equal((await this.join(me, watch)).statusCode, 200, me);
            await this.hello(me, undefined, features);
        },
        roles: () => Object.fromEntries((raw.prepare(`SELECT user_id, role FROM lobby_members WHERE lobby_id = ? ORDER BY user_id`).all(id) as
            { user_id: string; role: string }[]).map((r) => [r.user_id, r.role])),
        member: (me: string) => raw.prepare(`SELECT role, is_ready, team FROM lobby_members WHERE lobby_id = ? AND user_id = ?`).get(id, me),
        refused: (me: string) => ws[me]!.last('error')?.code as string | undefined,
        lobby: () => raw.prepare(`SELECT * FROM lobbies WHERE id = ?`).get(id) as Record<string, any>,
        rows: (table: string) => (raw.prepare(`SELECT user_id FROM ${table} WHERE lobby_id = ? ORDER BY user_id`).all(id) as
            { user_id: string }[]).map((r) => r.user_id),
        /** Sends the clock of the match back, so what follows is past the grace windows. */
        async start() {
            await this.say('ana', { type: 'start_game' });
            assert.equal(this.lobby().status, 'in_game', JSON.stringify(ws.ana!.last('error')));
        },
    };
    await w.hello('ana');
    return w;
}

/** Ana against Beto, one more watching, all in the room. */
async function duel(room: Record<string, unknown> = {}) {
    const w = await world(room);
    assert.equal((await w.join('obs', true)).statusCode, 200);
    await w.hello('obs');
    assert.equal((await w.join('beto')).statusCode, 200);
    await w.hello('beto');
    return w;
}

const report = (w: { id: string }, people: Record<string, number>) => ({
    lobby_id: w.id, mod_id: 'wol', mod_combined_hash: 'h', map_name: 'ESOC_Arizona', duration_seconds: 1500,
    started_at: '2026-12-31T10:00:00Z', ended_at: '2026-12-31T10:25:00Z', game_seed: 123, game_host_time: 456, replay_sha256: 'a'.repeat(64),
    participants: Object.entries(people).map(([user_id, result], i) => ({ user_id, result, team: i + 1 })),
});

test('THE ONE THAT MATTERS: a competitive 1v1 with somebody watching scores, for the two who played', async () => {
    const w = await duel();
    await w.start();
    assert.deepEqual(JSON.parse(w.lobby().roster_at_start).sort(), ['ana', 'beto']);
    const answer = await w.post('/matches', 'ana', report(w, { ana: 1, beto: 0 }));
    assert.equal(answer.statusCode < 300, true, answer.body);
    assert.equal(answer.json().rated, true, answer.body);
    const played = (w.raw.prepare(`SELECT user_id FROM match_participants ORDER BY user_id`).all() as { user_id: string }[]).map((r) => r.user_id);
    assert.deepEqual(played, ['ana', 'beto']);
    const rated = (w.raw.prepare(`SELECT user_id FROM player_ratings WHERE games_played > 0 ORDER BY user_id`).all() as { user_id: string }[]);
    assert.deepEqual(rated.map((r) => r.user_id), ['ana', 'beto']);
});

test('an observer gives no reading and no civilizations, and a report that names them does not score', async () => {
    const w = await duel();
    await w.start();
    assert.equal((await w.post('/matches/confirm', 'obs', { lobby_id: w.id, result: 1 })).statusCode, 403);
    assert.equal((await w.post('/matches/civs', 'obs', { lobby_id: w.id, civs: { ana: 'British' } })).statusCode, 403);
    assert.equal((await w.post('/matches/confirm', 'beto', { lobby_id: w.id, result: 0 })).statusCode, 200);
    const answer = await w.post('/matches', 'ana', report(w, { ana: 1, obs: 0 }));
    assert.equal(answer.json().rated, false);
});

test('an observer who leaves, or closes the game, is not a walkout; a player still is', async () => {
    const w = await duel();
    await w.start();
    await w.say('obs', { type: 'game_exited', seconds_into_match: 400 });
    w.ws.obs!.close();
    await settle();
    assert.deepEqual([w.rows('lobby_abandons'), w.rows('lobby_game_exits')], [[], []]);
    assert.equal(w.lobby().status, 'in_game', 'the match goes on');
    await w.say('beto', { type: 'game_exited', seconds_into_match: 400 });
    w.ws.beto!.close();
    await settle();
    assert.deepEqual([w.rows('lobby_abandons'), w.rows('lobby_game_exits')], [['beto'], ['beto']]);
});

test('an observer cannot abort the match for everybody; a player can', async () => {
    const w = await duel();
    await w.start();
    await w.say('obs', { type: 'cancel_game' });
    assert.equal(w.ws.obs!.last('error')!.code, 'forbidden');
    assert.equal(w.lobby().status, 'in_game');
    await w.say('beto', { type: 'cancel_game' });
    assert.equal(w.lobby().status, 'open');
});

test('the room goes to the next PLAYER, though the observer came in first', async () => {
    const w = await duel();
    w.ws.ana!.close();
    await settle();
    assert.equal(w.lobby().host_user_id, 'beto');
    assert.equal(w.ws.obs!.last('host_changed')!.new_host_user_id, 'beto');
});

test('with nobody left to play the room closes, and the observer is told', async () => {
    for (const leave of ['socket', 'rest'] as const) {
        const w = await world();
        await w.join('obs', true);
        await w.hello('obs');
        if (leave === 'socket') w.ws.ana!.close();
        else await w.post(`/lobbies/${w.id}/leave`, 'ana');
        await settle();
        assert.equal(w.lobby().status, 'closed', leave);
        assert.equal(w.ws.obs!.code, 4006, leave);
        assert.deepEqual(w.rows('lobby_members'), [], leave);
    }
});

test('the seats: one to watch, two to play, and the host is one who plays', async () => {
    const w = await duel();
    assert.equal((await w.join('obs2', true)).statusCode, 409, 'one seat to watch');
    assert.equal((await w.join('caro')).statusCode, 409, 'two to play');
    assert.equal((await w.join('ana', true)).statusCode, 403, 'the host plays');
});

test('a room with no observers freezes everybody, as always', async () => {
    const w = await world({ max_players: 2, spectator_slots: 0 });
    await w.join('beto');
    await w.hello('beto');
    await w.start();
    assert.deepEqual(JSON.parse(w.lobby().roster_at_start).sort(), ['ana', 'beto']);
});

test('a guest whose connection drops comes back with the key they came in with, and only to that room', async () => {
    const w = await world();
    const key = (await w.join('beto')).json().join_token as string;
    await w.hello('beto', key);
    await w.hello('beto', key);
    // The same key, in a room it was not given for.
    const other = new FakeWs();
    w.rooms.getOrCreate('OTRA', 'caro').handleConnection(other as unknown as WebSocket, w.ctx);
    other.emit('message', Buffer.from(JSON.stringify({ type: 'hello', join_token: key })));
    await settle();
    assert.equal(other.code, 4002);
    // And it is no way back in for somebody who left.
    assert.equal((await w.post(`/lobbies/${w.id}/leave`, 'beto')).statusCode, 200);
    const gone = new FakeWs();
    w.rooms.getOrCreate(w.id, 'ana').handleConnection(gone as unknown as WebSocket, w.ctx);
    gone.emit('message', Buffer.from(JSON.stringify({ type: 'hello', join_token: key })));
    await settle();
    assert.equal(gone.code, 4004);
});

test('a casual 2v2 keeps who won, and moves no rating', async () => {
    const w = await world({ max_players: 4, spectator_slots: 0, competitive: false });
    for (const id of ['beto', 'caro', 'obs']) {
        assert.equal((await w.join(id)).statusCode, 200);
        await w.hello(id);
    }
    await w.start();
    const body = report(w, { ana: 1, beto: 1, caro: 0, obs: 0 });
    body.participants.forEach((p, i) => { p.team = i < 2 ? 0 : 1; });
    const answer = await w.post('/matches', 'ana', body);
    assert.equal(answer.statusCode < 300, true, answer.body);
    assert.deepEqual([answer.json().rated, answer.json().unrated_reason], [false, 'not_competitive']);
    const rows = w.raw.prepare(`SELECT user_id, team, result FROM match_participants ORDER BY user_id`).all() as Record<string, unknown>[];
    assert.deepEqual(rows.map((r) => [r.user_id, r.team, r.result]), [['ana', 0, 1], ['beto', 0, 1], ['caro', 1, 0], ['obs', 1, 0]]);
    assert.equal((w.raw.prepare(`SELECT COUNT(*) n FROM player_ratings WHERE games_played > 0`).get() as { n: number }).n, 0);
});

// ---------------------------------------------------------------- playing or observing (design 172)

const WATCH = { type: 'set_role', role: 'spectator' };
const PLAY = { type: 'set_role', role: 'player' };

test('THE ONE THAT MATTERS: two press the last seat to observe at the same time, and one gets it', async () => {
    const w = await world({ max_players: 5, spectator_slots: 1, competitive: false });
    await w.enter('beto');
    await w.enter('caro');
    await w.atOnce(['beto', WATCH], ['caro', WATCH]);
    assert.deepEqual(w.roles(), { ana: 'player', beto: 'spectator', caro: 'player' });
    assert.deepEqual([w.refused('beto'), w.refused('caro')], [undefined, 'no_watch_seat']);
    // And the last one to play, the same.
    const d = await world({ max_players: 4, spectator_slots: 2 });
    await d.enter('obs', true);
    await d.enter('obs2', true);
    await d.atOnce(['obs', PLAY], ['obs2', PLAY]);
    assert.deepEqual(d.roles(), { ana: 'player', obs: 'player', obs2: 'spectator' });
    assert.equal(d.refused('obs2'), 'no_play_seat');
});

test('a player goes to observe and comes back, in the room and in its rows', async () => {
    const w = await world();
    await w.enter('beto');
    await w.say('ana', { type: 'ready', ready: true });
    await w.say('beto', { type: 'ready', ready: true });
    await w.say('beto', WATCH);
    assert.deepEqual(w.member('beto'), { role: 'spectator', is_ready: 0, team: null });
    for (const who of ['ana', 'beto']) {
        assert.deepEqual(w.ws[who]!.last('member_role'), { type: 'member_role', user_id: 'beto', role: 'spectator', team: null });
    }
    assert.equal(w.ws.ana!.last('room_state')!.room_roles, true);
    // Nobody left, and nobody else's "ready" was touched.
    assert.equal(w.lobby().current_players, 2);
    assert.equal(w.ws.ana!.frames.some((f) => f.type === 'member_left' || (f.type === 'member_ready' && f.user_id === 'ana' && !f.ready)), false);
    assert.equal((w.member('ana') as { is_ready: number }).is_ready, 1);
    await w.say('beto', PLAY);
    assert.deepEqual(w.member('beto'), { role: 'player', is_ready: 0, team: null });
    // Asking for what they already are is answered to them alone, and is no error.
    const heard = w.ws.ana!.frames.length;
    await w.say('beto', PLAY);
    assert.equal(w.ws.beto!.last('member_role')!.role, 'player');
    assert.deepEqual([w.ws.ana!.frames.length, w.refused('beto')], [heard, undefined]);
});

test('every reason a role is refused, and nothing changes', async () => {
    const w = await duel();
    const refuses = async (me: string, frame: object, code: string) => {
        const before = w.roles();
        await w.say(me, frame);
        assert.equal(w.refused(me), code);
        assert.deepEqual(w.roles(), before, code);
    };
    await refuses('beto', { type: 'set_role', role: 'host' }, 'bad_role');
    await refuses('ana', WATCH, 'host_plays');
    await refuses('beto', WATCH, 'no_watch_seat');
    await refuses('obs', PLAY, 'no_play_seat');
    w.raw.prepare(`UPDATE lobbies SET matchmaking_match_id = 'mm'`).run();
    await refuses('beto', WATCH, 'room_fixed');
    await refuses('beto', { type: 'ask_watch' }, 'room_fixed');
    w.raw.prepare(`UPDATE lobbies SET matchmaking_match_id = NULL`).run();
    // The row alone: a restart forgets the room's clock and not the match.
    w.raw.prepare(`UPDATE lobbies SET status = 'in_game'`).run();
    await refuses('beto', WATCH, 'game_in_progress');
    await refuses('beto', { type: 'ask_watch' }, 'game_in_progress');
    w.raw.prepare(`UPDATE lobbies SET status = 'open'`).run();
    await w.start();
    await refuses('obs', PLAY, 'game_in_progress');
});

test('in a team room whoever observes has no team, and comes back into the one they ask for', async () => {
    const w = await world({ max_players: 5, spectator_slots: 1 });
    for (const id of ['beto', 'caro', 'obs2']) await w.enter(id);
    for (const [id, team] of [['ana', 1], ['beto', 1], ['caro', 2], ['obs2', 2]] as const) await w.say(id, { type: 'set_team', team });
    await w.say('beto', WATCH);
    assert.deepEqual(w.member('beto'), { role: 'spectator', is_ready: 0, team: null });
    await w.say('beto', { ...PLAY, team: 2 });
    assert.equal(w.refused('beto'), 'team_full');
    await w.say('beto', { ...PLAY, team: 1 });
    assert.deepEqual(w.member('beto'), { role: 'player', is_ready: 0, team: 1 });
    assert.deepEqual(w.ws.caro!.last('member_role'), { type: 'member_role', user_id: 'beto', role: 'player', team: 1 });
});

test('the host opens a seat: one more in the room, whoever asked observes, and nobody says "ready" again', async () => {
    const w = await world({ max_players: 2, spectator_slots: 0 });
    await w.enter('beto');
    await w.say('ana', { type: 'ready', ready: true });
    await w.say('beto', { type: 'ask_watch' });
    assert.deepEqual(w.ws.ana!.last('watch_requested'), { type: 'watch_requested', from: 'beto' });
    assert.equal(w.ws.beto!.last('watch_state')!.state, 'waiting');
    await w.say('beto', { type: 'watch_answer', user_id: 'beto', accept: true });
    assert.equal(w.refused('beto'), 'forbidden', 'only the host answers');
    await w.say('ana', { type: 'watch_answer', user_id: 'beto', accept: true });
    assert.deepEqual([w.lobby().max_players, w.lobby().spectator_slots, w.lobby().competitive], [3, 1, 1]);
    assert.deepEqual(w.roles(), { ana: 'player', beto: 'spectator' });
    for (const who of ['ana', 'beto']) {
        const told = w.ws[who]!.frames.map((f) => f.type);
        const settings = w.ws[who]!.last('room_settings_changed')!;
        assert.deepEqual([settings.changed, settings.ready_cleared, settings.max_players], [['max_players', 'spectator_slots'], false, 3]);
        assert.ok(told.lastIndexOf('room_settings_changed') < told.lastIndexOf('member_role'), 'the seat, and then who takes it');
        assert.equal(w.ws[who]!.last('watch_state')!.state, 'accepted');
    }
    assert.equal((w.member('ana') as { is_ready: number }).is_ready, 1);
    // It is not one of the host's changes: the next one need not wait.
    await w.say('ana', { type: 'room_settings', title: 'Otra sala' });
    assert.equal(w.lobby().title, 'Otra sala');
});

test('with two asking, the second stays while another seat fits, and ends when none does', async () => {
    const w = await world({ max_players: 4, spectator_slots: 0, competitive: false });
    for (const id of ['beto', 'caro', 'obs']) await w.enter(id);
    for (const id of ['beto', 'caro', 'obs']) await w.say(id, { type: 'ask_watch' });
    const yes = (user_id: string) => w.say('ana', { type: 'watch_answer', user_id, accept: true });
    await yes('beto');
    assert.deepEqual(['caro', 'obs'].map((id) => w.ws[id]!.last('watch_state')!.state), ['waiting', 'waiting']);
    await yes('caro');
    assert.deepEqual([w.lobby().max_players, w.lobby().spectator_slots], [6, 2]);
    assert.equal(w.ws.obs!.last('watch_state')!.state, 'cancelled', 'two seats to observe is all a room has');
    await w.say('obs', { type: 'ask_watch' });
    assert.equal(w.refused('obs'), 'watch_full');
});

test('every reason a seat is not asked for', async () => {
    const free = await world();
    await free.enter('beto');
    await free.say('beto', { type: 'ask_watch' });
    assert.equal(free.refused('beto'), 'watch_seat_free');
    await free.say('ana', { type: 'ask_watch' });
    assert.equal(free.refused('ana'), 'host_plays');

    const big = await world({ max_players: 8, spectator_slots: 0, competitive: false });
    await big.enter('beto');
    await big.say('beto', { type: 'ask_watch' });
    assert.equal(big.refused('beto'), 'room_full_size');

    const w = await world({ max_players: 4, spectator_slots: 0, competitive: false });
    await w.enter('beto');
    await w.enter('caro', false, ['room_teams']);
    await w.say('beto', { type: 'ask_watch' });
    assert.deepEqual([w.refused('beto'), w.ws.beto!.last('error')!.details], ['members_need_update', { user_ids: ['caro'] }]);
    w.ws.caro!.close();
    await settle();
    await w.say('beto', { type: 'ask_watch' });
    await w.say('ana', { type: 'watch_answer', user_id: 'beto', accept: false });
    assert.equal(w.ws.beto!.last('watch_state')!.state, 'declined');
    await w.say('beto', { type: 'ask_watch' });
    assert.equal(w.refused('beto'), 'watch_wait');
    assert.ok(w.ws.beto!.last('error')!.details.retry_after > 25);
    // A host whose launcher could never answer.
    await w.hello('ana', undefined, OLD);
    const old = await world({ max_players: 2, spectator_slots: 0 });
    old.ws.ana!.frames = [];
    for (const a of (old.rooms.get(old.id) as unknown as { attached: Map<unknown, { features: Set<string> }> }).attached.values()) a.features.delete('room_roles');
    await old.enter('beto');
    await old.say('beto', { type: 'ask_watch' });
    assert.equal(old.refused('beto'), 'watch_needs_update');
});

test('a question ends when whoever asked leaves or takes it back, the match begins, the host changes or the seats do', async () => {
    const ends = async (how: (w: Awaited<ReturnType<typeof world>>) => Promise<unknown>, who: string[]) => {
        const w = await world({ max_players: 4, spectator_slots: 0, competitive: false });
        await w.enter('beto');
        await w.enter('caro');
        await w.say('caro', { type: 'ask_watch' });
        await how(w);
        await settle();
        for (const id of who) assert.equal(w.ws[id]!.last('watch_state')!.state, 'cancelled', how.toString());
        // And a yes that arrives late changes nothing.
        const host = w.lobby().host_user_id as string;
        await w.say(host, { type: 'watch_answer', user_id: 'caro', accept: true });
        assert.notEqual(w.roles().caro, 'spectator');
        return w;
    };
    await ends(async (w) => w.ws.caro!.close(), ['ana']);
    await ends((w) => w.say('caro', { type: 'watch_cancel' }), ['ana', 'caro']);
    await ends((w) => w.start(), ['ana', 'caro']);
    await ends(async (w) => w.ws.ana!.close(), ['caro']);
    await ends((w) => w.say('ana', { type: 'room_settings', max_players: 6 }), ['ana', 'caro']);
});

test('after changing role the match is of those who play', async () => {
    const w = await duel();
    await w.say('obs', PLAY);
    assert.equal(w.refused('obs'), 'no_play_seat');
    w.ws.beto!.close();
    await settle();
    await w.say('obs', PLAY);
    await w.enter('caro', true);
    await w.start();
    assert.deepEqual(JSON.parse(w.lobby().roster_at_start).sort(), ['ana', 'obs']);
});

test('a launcher from before hears it with the frames it has', async () => {
    const w = await world({ max_players: 5, spectator_slots: 1, competitive: false });
    w.raw.prepare(`INSERT INTO player_ratings (user_id, mode, rating, rd, games_played) VALUES ('beto', 'default', 1490, 300, 3)`).run();
    await w.enter('beto');
    await w.enter('caro', false, OLD);
    await w.say('beto', WATCH);
    const told = w.ws.caro!.frames.slice(-4).map((f) => f.type);
    assert.ok(told.includes('member_joined') && told.includes('member_ready'), told.join());
    const joined = w.ws.caro!.last('member_joined')!;
    assert.deepEqual([joined.user_id, joined.role, joined.team], ['beto', 'spectator', null]);
    assert.deepEqual(w.ws.caro!.last('member_ready'), { type: 'member_ready', user_id: 'beto', ready: false });
    assert.equal(w.ws.caro!.last('member_role'), undefined);
    // Still being placed, so no number of theirs goes out in it.
    assert.deepEqual([joined.in_placement, joined.rating], [true, undefined]);
    // And the one who knows the new frame gets that one alone.
    assert.equal(w.ws.ana!.frames.filter((f) => f.type === 'member_joined' && f.role === 'spectator').length, 0);
});

test('a restart of the server keeps the role', async () => {
    const w = await world();
    await w.enter('beto');
    await w.say('beto', WATCH);
    const again = new LobbyRoomRegistry();
    Object.assign(w.ctx, { rooms: again });
    const sock = new FakeWs();
    again.getOrCreate(w.id, 'ana').handleConnection(sock as unknown as WebSocket, w.ctx);
    const now = Math.floor(Date.now() / 1000);
    sock.emit('message', Buffer.from(JSON.stringify({ type: 'hello', token: await signJwt({ sub: 'beto', du: 'beto', iat: now, exp: now + 3600 }, KEY), features: NEW })));
    await settle();
    assert.equal(sock.last('room_state')!.members.beto.role, 'spectator');
});
