/**
 * What GET /lobbies/:id/live says of a match under way (design 168): the chance each side had, how
 * often the two have beaten each other, how long such a match lasts and who has closed his game.
 * Real rooms over fake sockets and SQLite in memory. Run: `npm test`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import Fastify, { type FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import { Db } from '../db';
import { KvStore } from '../kv';
import { signJwt } from '../lib/jwt';
import { HttpError } from '../lib/errors';
import type { AppContext } from '../context';
import { resetRatingPrivacyForTests, setRatingPrivate } from '../elo/ratingPrivacy';
import { LobbyRoomRegistry } from './LobbyRoom';
import { registerLobbiesRest } from './rest';
import {
    buildLive, clearLiveMemo, forgetUsualSecondsForTests, loadLiveLobby, usualSeconds,
    USUAL_MEMO_MS, USUAL_MIN_MATCHES,
} from './live';

const KEY = 'test-key';
type Frame = Record<string, any>;

class FakeWs extends EventEmitter {
    readyState = 1;
    frames: Frame[] = [];
    send(data: string): void { this.frames.push(JSON.parse(data)); }
    close(): void { this.readyState = 3; this.emit('close'); }
    last(type: string): Frame | undefined { return this.frames.filter((f) => f.type === type).at(-1); }
}

const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r)); };

interface Seat { id: string; team?: 1 | 2; role?: 'spectator'; rating?: number; games?: number }

interface World {
    db: Db;
    app: FastifyInstance;
    ctx: AppContext;
    ws: Record<string, FakeWs>;
    say(who: string, frame: object): Promise<void>;
    live(): Promise<Frame>;
}

/** A room with these people in it, the first one its host; the match is not started. */
async function world(seats: Seat[], lobby: Record<string, unknown> = {}): Promise<World> {
    resetRatingPrivacyForTests();
    forgetUsualSecondsForTests();
    clearLiveMemo();
    const db = new Db(':memory:');
    db.migrate('migrations');
    const raw = db.raw();
    const kv = new KvStore(db);
    kv.init();
    const rooms = new LobbyRoomRegistry();
    const ctx = {
        db, kv, rooms,
        config: {
            jwtSigningKey: KEY, lobbyMaxPlayers: 8, rankedModIds: ['*'], discordWebhookUrls: [], ipHashSecret: 's',
            chatMsgsPerMin: 100, devAuthBypass: false, minLauncherVersion: '', maxActiveGames: 16,
        },
        globalChat: { refreshPlayers() { /* nobody is watching */ } },
    } as unknown as AppContext;
    for (const s of seats) {
        raw.prepare(`INSERT INTO users (id, discord_id, discord_username, display_name) VALUES (?, ?, ?, ?)`)
            .run(s.id, `dc-${s.id}`, s.id, s.id);
        for (const mode of ['default', 'team']) {
            raw.prepare(`INSERT INTO player_ratings (user_id, mode, rating, rd, volatility, games_played, last_rated_at)
                         VALUES (?, ?, ?, 72, 0.06, ?, datetime('now', '-40 days'))`)
                .run(s.id, mode, s.rating ?? 1500, s.games ?? 20);
        }
    }
    const cols = {
        id: 'L', host_user_id: seats[0]!.id, title: 'Sala', mod_id: 'wol', mod_combined_hash: 'h', status: 'open',
        max_players: 2, competitive: 1, ...lobby,
    };
    raw.prepare(`INSERT INTO lobbies (${Object.keys(cols).join(', ')}) VALUES (${Object.keys(cols).map(() => '?').join(', ')})`)
        .run(...Object.values(cols));
    for (const s of seats) {
        raw.prepare(`INSERT INTO lobby_members (lobby_id, user_id, role, team) VALUES ('L', ?, ?, ?)`)
            .run(s.id, s.role ?? 'player', s.team ?? null);
    }
    const room = rooms.getOrCreate('L', seats[0]!.id);
    const ws: Record<string, FakeWs> = {};
    for (const s of seats) {
        const sock = new FakeWs();
        room.handleConnection(sock as unknown as WebSocket, ctx);
        const now = Math.floor(Date.now() / 1000);
        const token = await signJwt({ sub: s.id, du: s.id, iat: now, exp: now + 3600 }, KEY);
        sock.emit('message', Buffer.from(JSON.stringify({ type: 'hello', token, features: ['room_teams', 'room_edit'] })));
        await settle();
        assert.ok(sock.last('room_state'), `${s.id} got in`);
        ws[s.id] = sock;
    }
    const app = Fastify();
    app.setErrorHandler((err, _req, reply) => {
        const e = err as unknown as HttpError;
        void reply.status(e.status ?? 500).send({ error: { code: e.code, message: e.message } });
    });
    registerLobbiesRest(app, ctx);
    return {
        db, app, ctx, ws,
        async say(who, frame) {
            ws[who]!.emit('message', Buffer.from(JSON.stringify(frame)));
            await settle();
        },
        async live() {
            const r = await app.inject({ method: 'GET', url: '/lobbies/L/live' });
            assert.equal(r.statusCode, 200, r.body);
            return r.json();
        },
    };
}

let serial = 0;
/** One stored match; `parts` is user → [team, result]. */
function play(db: Db, parts: Record<string, [number, number]>, over: Record<string, unknown> = {}): void {
    const id = `m${++serial}`;
    const cols = {
        id, host_user_id: Object.keys(parts)[0]!, mod_id: 'wol', mod_combined_hash: 'h', started_at: '2026-12-01 10:00:00',
        ended_at: '2026-12-01 10:30:00', duration_seconds: 1200, rated: 1, rating_mode: 'default',
        created_at: new Date(Date.now() - 86_400_000).toISOString().replace('T', ' ').slice(0, 19), ...over,
    };
    db.raw().prepare(`INSERT INTO matches (${Object.keys(cols).join(', ')}) VALUES (${Object.keys(cols).map(() => '?').join(', ')})`)
        .run(...Object.values(cols));
    for (const [user, [team, result]] of Object.entries(parts)) {
        db.raw().prepare(`INSERT INTO match_participants (match_id, user_id, team, civ, result) VALUES (?, ?, ?, 'British', ?)`)
            .run(id, user, team, result);
    }
}

const DUEL: Seat[] = [{ id: 'halcon', rating: 1700 }, { id: 'siux', rating: 1500 }];
const PAIRS: Seat[] = [
    { id: 'halcon', team: 1, rating: 1600 }, { id: 'charrua', team: 1, rating: 1500 },
    { id: 'siux', team: 2, rating: 1560 }, { id: 'boyero', team: 2, rating: 1590 },
];
const FOUR = ['odds', 'head_to_head', 'usual_seconds', 'left'];
const none = (body: Frame) => FOUR.filter((k) => k in body);

test('THE ONE THAT MATTERS: a competitive 1v1 says what the room was saying, and never the deviation', async () => {
    const w = await world(DUEL);
    const said = w.ws.siux!.last('room_odds') ?? w.ws.siux!.last('room_state')!.odds;
    await w.say('halcon', { type: 'start_game' });
    const body = await w.live();
    assert.equal(body.phase, 'playing');
    assert.equal(body.odds.players.halcon + body.odds.players.siux, 100);
    assert.ok(body.odds.players.halcon > 60);
    assert.deepEqual(body.odds.players, said.players);
    assert.deepEqual(body.left, []);
    assert.doesNotMatch(JSON.stringify(body), /"rd"|"rd_team"|rdTeam|volatility/);
});

test('teams: the two sides, spectators not counted, and nothing moves when somebody leaves the room', async () => {
    const w = await world([...PAIRS, { id: 'mira', role: 'spectator', rating: 2400 }], { max_players: 5, spectator_slots: 1 });
    await w.say('halcon', { type: 'start_game' });
    const before = await w.live();
    assert.equal(before.odds.mode, 'team');
    assert.equal(before.odds.teams['1'] + before.odds.teams['2'], 100);
    assert.equal('head_to_head' in before, false, 'only in a 1v1');
    w.db.raw().prepare(`DELETE FROM lobby_members WHERE user_id = 'boyero'`).run();
    w.ws.boyero!.close();
    clearLiveMemo();
    const after = await w.live();
    assert.equal(after.members.length, 4);
    assert.deepEqual(after.odds, before.odds);
});

test('somebody being placed, or keeping his rating private: the reason and no figure', async () => {
    const placing = await world([DUEL[0]!, { id: 'lautaro', games: 3 }]);
    await placing.say('halcon', { type: 'start_game' });
    assert.deepEqual((await placing.live()).odds, { mode: 'default', teams: null, players: null, hidden_reason: 'placement' });

    const w = await world(DUEL);
    await w.say('halcon', { type: 'start_game' });
    assert.ok((await w.live()).odds.players);
    // Hidden from now on, though the match began while it was shown.
    setRatingPrivate('siux', true);
    clearLiveMemo();
    assert.deepEqual((await w.live()).odds, { mode: 'default', teams: null, players: null, hidden_reason: 'private' });
    resetRatingPrivacyForTests();
});

test('a casual match has no forecast and no score between them; how long it lasts, yes', async () => {
    const w = await world(DUEL, { competitive: 0 });
    play(w.db, { halcon: [1, 1], siux: [2, 0] });
    for (let i = 0; i < USUAL_MIN_MATCHES; i++) play(w.db, { halcon: [1, 1], siux: [2, 0] }, { duration_seconds: 1320 });
    await w.say('halcon', { type: 'start_game' });
    const body = await w.live();
    assert.equal('odds' in body, false);
    assert.equal('head_to_head' in body, false);
    assert.equal(body.usual_seconds, 1320);
    await w.say('siux', { type: 'game_exited', seconds_into_match: 0 });
    assert.deepEqual((await w.live()).left, ['siux']);
});

test('a room waiting and a finished match carry none of the four', async () => {
    const w = await world(DUEL);
    for (let i = 0; i < USUAL_MIN_MATCHES; i++) play(w.db, { halcon: [1, 1], siux: [2, 0] });
    assert.deepEqual(none(await w.live()), []);
    await w.say('halcon', { type: 'start_game' });
    assert.deepEqual(none(await w.live()).sort(), [...FOUR].sort());
    play(w.db, { halcon: [1, 1], siux: [2, 0] }, { lobby_id: 'L' });
    clearLiveMemo();
    const ended = await w.live();
    assert.equal(ended.phase, 'ended');
    assert.deepEqual(none(ended), []);
});

test('between them: rated 1v1s that somebody won, and nothing when they never played', async () => {
    const w = await world(DUEL);
    await w.say('halcon', { type: 'start_game' });
    assert.equal('head_to_head' in await w.live(), false);
    play(w.db, { halcon: [1, 1], siux: [2, 0] });
    play(w.db, { halcon: [1, 1], siux: [2, 0] });
    play(w.db, { halcon: [1, 0], siux: [2, 1] });
    play(w.db, { halcon: [1, 0.5], siux: [2, 0.5] });
    play(w.db, { halcon: [1, 1], siux: [2, 0] }, { rated: 0 });
    play(w.db, { halcon: [1, 1], siux: [2, 0] }, { rating_mode: 'team' });
    clearLiveMemo();
    assert.deepEqual((await w.live()).head_to_head, { a: 'halcon', b: 'siux', a_wins: 2, b_wins: 1 });
});

test('the usual length: not with 19 matches, yes with 20, of the same mod and size, and kept an hour', async () => {
    const w = await world([...DUEL, { id: 'extra', role: 'spectator' }], { max_players: 3, spectator_slots: 1 });
    const duel = (over: Record<string, unknown> = {}) => play(w.db, { halcon: [1, 1], siux: [2, 0] }, over);
    const now = Date.now();
    for (let i = 0; i < USUAL_MIN_MATCHES - 1; i++) duel({ duration_seconds: 1200 + i * 60 });
    // None of these counts: too short, another mod, nobody won, given up, too old, more players.
    duel({ duration_seconds: 240 });
    duel({ mod_id: 'aoe3-tad' });
    play(w.db, { halcon: [1, 0.5], siux: [2, 0.5] });
    duel({ decided_by: 'abandon' });
    duel({ created_at: '2020-01-01 00:00:00' });
    play(w.db, { halcon: [1, 1], siux: [2, 0], extra: [2, 0] });
    assert.equal(await usualSeconds(w.db, 'wol', 2, now), null);
    duel({ duration_seconds: 1200 + 19 * 60 });
    assert.equal(await usualSeconds(w.db, 'wol', 2, now), null, 'the answer is kept');
    assert.equal(await usualSeconds(w.db, 'wol', 2, now + USUAL_MEMO_MS + 1), 1200 + 9.5 * 60, 'the median');
    assert.equal(await usualSeconds(w.db, 'wol', 4, now), null);
});

test('who has closed his game: one, then empty again in the room\'s next match', async () => {
    const w = await world(PAIRS, { max_players: 4 });
    await w.say('halcon', { type: 'start_game' });
    assert.deepEqual((await w.live()).left, []);
    await w.say('boyero', { type: 'game_exited', seconds_into_match: 0 });
    assert.deepEqual((await w.live()).left, ['boyero'], 'seen at once, not when the answer expires');
    await w.say('halcon', { type: 'game_ended' });
    assert.deepEqual(none(await w.live()), []);
    await w.say('halcon', { type: 'start_game' });
    assert.deepEqual((await w.live()).left, []);
    // The frame of the match before, arriving late, does not take him out of this one.
    await w.say('siux', { type: 'game_exited', seconds_into_match: 1800 });
    assert.deepEqual((await w.live()).left, []);
});

test('after a restart: worked out again while nobody is missing, and left out otherwise', async () => {
    const w = await world(DUEL);
    await w.say('halcon', { type: 'start_game' });
    const said = (await w.live()).odds;
    const row = (await loadLiveLobby(w.db, 'L'))!;
    const again = await buildLive(w.db, row);
    assert.deepEqual(again.odds, said);
    assert.equal('left' in again, false, 'nobody knows who had left');
    w.db.raw().prepare(`DELETE FROM lobby_members WHERE user_id = 'siux'`).run();
    assert.equal('odds' in await buildLive(w.db, row), false);
});

test('an unreadable history costs its own facts and nothing else', async () => {
    const w = await world(DUEL);
    await w.say('halcon', { type: 'start_game' });
    const row = (await loadLiveLobby(w.db, 'L'))!;
    const broken = new Proxy(w.db, {
        get(target, key) {
            if (key === 'prepare') {
                return (sql: string) => {
                    if (/a_wins|duration_seconds AS s/.test(sql)) throw new Error('disk I/O error');
                    return target.prepare(sql);
                };
            }
            const v = (target as unknown as Record<string | symbol, unknown>)[key];
            return typeof v === 'function' ? v.bind(target) : v;
        },
    });
    const body = await buildLive(broken, row, w.ctx.rooms.get('L')!.liveFacts());
    assert.equal(body.phase, 'playing');
    assert.ok(body.odds);
    assert.equal('usual_seconds' in body, false);
    assert.equal('head_to_head' in body, false);
});
