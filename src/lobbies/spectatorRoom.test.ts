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
        async hello(me: string, joinToken?: string) {
            const sock = new FakeWs();
            rooms.getOrCreate(id, 'ana').handleConnection(sock as unknown as WebSocket, ctx);
            const now = Math.floor(Date.now() / 1000);
            const token = await signJwt({ sub: me, du: me, iat: now, exp: now + 3600 }, KEY);
            sock.emit('message', Buffer.from(JSON.stringify({ type: 'hello', ...(joinToken ? { join_token: joinToken } : { token }), features: ['room_teams', 'room_stake', 'room_edit'] })));
            await settle();
            assert.ok(sock.last('room_state'), `${me} got in: ${JSON.stringify(sock.frames)}`);
            ws[me] = sock;
        },
        async say(me: string, frame: object) {
            ws[me]!.emit('message', Buffer.from(JSON.stringify(frame)));
            await settle();
        },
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
