/**
 * The "one active lobby" guard, and the ban it used to be. Run: `npm test`.
 *
 * As in `ladder.test.ts`, the SQL is verified against a real database on deploy (see
 * DEPLOY.md) — there is no database harness here. What is pinned is the DECISION the query
 * encodes, so a later edit cannot quietly restore the old behaviour while the tests stay
 * green.
 *
 * The bug it exists for: the guard read
 *
 *     SELECT lobby_id FROM lobby_members WHERE user_id = ? AND lobby_id != ? LIMIT 1
 *
 * with no join to `lobbies` and no status filter. One row that outlived its lobby — a
 * `/leave` that never landed, a server restart — refused that player EVERY room, for ever,
 * and he could not clear it himself because joining was exactly what was refused. It
 * surfaced as a launcher dialog with no button but OK, and only `player:unstick` undid it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import type { AppContext } from '../context';
import { Db } from '../db';
import { KvStore } from '../kv';
import { ALREADY_IN_LOBBY_SQL, registerLobbiesRest } from './rest';
import { LobbyRoomRegistry } from './LobbyRoom';
import { Errors, HttpError } from '../lib/errors';

const squash = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

test('THE ONE THAT MATTERS: the guard only counts lobbies that are still alive', () => {
    const sql = squash(ALREADY_IN_LOBBY_SQL);

    // It must reach `lobbies` at all — the old version never did.
    assert.ok(sql.includes('join lobbies'), 'the guard must join lobbies to see their status');
    assert.ok(sql.includes('l.status'), 'the guard must filter on lobby status');

    // And the statuses it accepts are the live ones, the same set the presence panel uses.
    for (const alive of ['open', 'locked', 'in_game']) {
        assert.ok(sql.includes(`'${alive}'`), `a ${alive} lobby must still block a join`);
    }

    // A closed lobby must NOT appear in the accepted set: that is the whole fix.
    assert.ok(!sql.includes("'closed'"), 'a closed lobby must never block a join');
});

test('the guard is still per-user and still ignores the room being joined', () => {
    const sql = squash(ALREADY_IN_LOBBY_SQL);
    assert.ok(sql.includes('m.user_id = ?'), 'it must be scoped to one player');
    // Without this a re-join of the room you are already in would refuse itself.
    assert.ok(sql.includes('m.lobby_id != ?'), 'the target room must be excluded');
});

test('it hands back the blocking lobby id, so a client can offer to leave it', () => {
    assert.ok(squash(ALREADY_IN_LOBBY_SQL).startsWith('select m.lobby_id'));

    const err = Errors.AlreadyInLobby({ lobby_id: 'abc123' });
    assert.equal(err.status, 409);
    assert.equal(err.code, 'already_in_lobby');
    assert.deepEqual(err.details, { lobby_id: 'abc123' });
});

test('an older caller that passes no details still gets the plain refusal', () => {
    const err = Errors.AlreadyInLobby();
    assert.equal(err.code, 'already_in_lobby');
    assert.equal(err.details, undefined);
});

/**
 * The launcher changes rooms on this answer: from inside one room it asks the other to let him in, and
 * takes `already_in_lobby` as "everything else is fine" before leaving. A check moved after it would
 * take him out of his room for one that then refuses him.
 */
test('THE ONE THAT MATTERS: being in another room is the last thing refused, and changes nothing', async () => {
    const db = new Db(':memory:');
    db.migrate('migrations');
    const raw = db.raw();
    for (const id of ['ana', 'beto', 'caro']) {
        raw.prepare(`INSERT INTO users (id, discord_id, discord_username, display_name, created_at) VALUES (?, ?, ?, ?, '2025-01-01 00:00:00')`)
            .run(id, `dc-${id}`, id, id);
    }
    const kv = new KvStore(db);
    kv.init();
    const ctx = {
        db, kv, rooms: new LobbyRoomRegistry(),
        config: {
            devAuthBypass: true, minLauncherVersion: '', lobbyMaxPlayers: 8, maxActiveGames: 16, rankedModIds: ['*'],
            discordWebhookUrls: [], ipHashSecret: 'test', jwtSigningKey: 'k', chatMsgsPerMin: 100,
        },
        globalChat: new Proxy({}, { get: () => () => {} }),
    } as unknown as AppContext;
    const app = Fastify();
    app.addHook('preHandler', async (req) => {
        req.authenticated = true;
        req.userId = String(req.headers['x-me']);
    });
    app.setErrorHandler((err: Error, _req, reply) => err instanceof HttpError
        ? reply.code(err.status).send({ code: err.code, details: err.details })
        : reply.code(500).send({ code: err.stack }));
    registerLobbiesRest(app, ctx);
    const post = (url: string, me: string, payload: object) =>
        app.inject({ method: 'POST', url, headers: { 'x-me': me }, payload });
    const open = async (me: string, more: object = {}) => {
        const made = await post('/lobbies', me, { title: 'Sala', mod_id: 'wol', mod_combined_hash: 'h', max_players: 2, ...more });
        assert.equal(made.statusCode, 201, made.body);
        return made.json().id as string;
    };

    const own = await open('caro');
    const room = await open('ana', { password: 'secreta' });
    const ask = async (more: object = {}) =>
        (await post(`/lobbies/${room}/join`, 'caro', { mod_combined_hash: 'h', password: 'secreta', ...more })).json();
    const set = (sql: string) => raw.prepare(`UPDATE lobbies SET ${sql} WHERE id = ?`).run(room);

    // Each thing that would refuse him says so, although he is in another room too.
    assert.equal((await ask({ password: 'otra' })).code, 'forbidden');
    assert.equal((await ask({ mod_combined_hash: 'x' })).code, 'mod_mismatch');
    assert.equal((await ask({ as_spectator: true })).code, 'lobby_full');
    set(`friends_only = 1`);
    assert.equal((await ask()).code, 'friends_only');
    set(`friends_only = 0, status = 'in_game'`);
    assert.equal((await ask()).code, 'conflict');
    set(`status = 'open'`);
    raw.prepare(`INSERT INTO lobby_members (lobby_id, user_id, role) VALUES (?, 'beto', 'player')`).run(room);
    assert.equal((await ask()).code, 'lobby_full');
    raw.prepare(`DELETE FROM lobby_members WHERE lobby_id = ? AND user_id = 'beto'`).run(room);

    // Only then his own room, by name, and he is still in it and nowhere else.
    assert.deepEqual(await ask(), { code: 'already_in_lobby', details: { lobby_id: own } });
    assert.deepEqual(raw.prepare(`SELECT lobby_id FROM lobby_members WHERE user_id = 'caro'`).all().map((r) => (r as { lobby_id: string }).lobby_id), [own]);

    assert.equal((await post(`/lobbies/${own}/leave`, 'caro', {})).statusCode, 200);
    assert.equal((await ask()).lobby_id, room);
    await app.close();
});
