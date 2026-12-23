/**
 * Friends against SQLite in memory, built from the migrations, and the routes over them; with
 * what friends change in private messages. Run: `npm test`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import Fastify, { type FastifyInstance } from 'fastify';
import { Db } from '../db';
import { KvStore } from '../kv';
import { HttpError } from '../lib/errors';
import type { AppContext } from '../context';
import * as messages from '../messages/store';
import { registerMessagesRest } from '../messages/rest';
import * as store from './store';
import { registerFriendsRest } from './rest';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 23, 12);

function freshDb(extra: string[] = []): Db {
    const db = new Db(':memory:');
    db.migrate('migrations');
    const insert = db.raw().prepare(
        `INSERT INTO users (id, discord_id, discord_username, display_name) VALUES (?, ?, ?, ?)`,
    );
    for (const id of ['ana', 'beto', 'caro', ...extra]) insert.run(id, `dc-${id}`, id, id.toUpperCase());
    return db;
}

const ok = (out: Awaited<ReturnType<typeof store.request>>): store.RequestOutcome => {
    if ('refusal' in out) throw new Error(`refused: ${out.refusal}`);
    return out;
};
const refusal = (out: Awaited<ReturnType<typeof store.request>>): string | null =>
    ('refusal' in out ? out.refusal : null);

test('a request waits on both sides, and answering it makes them friends', async () => {
    const db = freshDb();
    assert.deepEqual(ok(await store.request(db, 'ana', 'beto', NOW)), { state: 'outgoing', changed: true });
    assert.equal(await store.stateBetween(db, 'ana', 'beto'), 'outgoing');
    assert.equal(await store.stateBetween(db, 'beto', 'ana'), 'incoming');
    // Asking again is an answer, not a second request.
    assert.deepEqual(ok(await store.request(db, 'ana', 'beto', NOW)), { state: 'outgoing', changed: false });

    const lists = await store.lists(db, 'beto');
    assert.deepEqual(lists.incoming.map((p) => p.user_id), ['ana']);
    assert.deepEqual(lists.incoming[0], { user_id: 'ana', login: 'ana', display_name: 'ANA', avatar_url: null });
    assert.deepEqual((await store.lists(db, 'ana')).outgoing.map((p) => p.user_id), ['beto']);

    assert.deepEqual(ok(await store.request(db, 'beto', 'ana', NOW + 1)), { state: 'friends', changed: true });
    assert.equal(await store.areFriends(db, 'ana', 'beto'), true);
    assert.deepEqual((await store.lists(db, 'ana')).friends.map((p) => p.user_id), ['beto']);
    assert.deepEqual([...await store.friendIds(db, 'beto')], ['ana']);
    assert.deepEqual(ok(await store.request(db, 'ana', 'beto', NOW + 2)), { state: 'friends', changed: false });
});

test('two who ask each other are friends at once, whoever asked first', async () => {
    const db = freshDb();
    ok(await store.request(db, 'caro', 'ana', NOW));
    assert.equal(ok(await store.request(db, 'ana', 'caro', NOW)).state, 'friends');
    assert.equal(await store.stateBetween(db, 'caro', 'ana'), 'friends');
});

test('a decline makes the asker wait seven days, and only for that person', async () => {
    const db = freshDb();
    ok(await store.request(db, 'ana', 'beto', NOW));
    assert.equal(await store.remove(db, 'beto', 'ana', NOW), 'incoming');
    assert.equal(await store.stateBetween(db, 'ana', 'beto'), 'none');

    const again = await store.request(db, 'ana', 'beto', NOW + 6 * DAY);
    assert.equal(refusal(again), 'friend_wait');
    assert.ok('details' in again && (again.details!.retry_after as number) > 0);
    // Somebody else, and the decliner himself, are not held back.
    assert.equal(ok(await store.request(db, 'ana', 'caro', NOW + DAY)).state, 'outgoing');
    assert.equal(ok(await store.request(db, 'ana', 'beto', NOW + 7 * DAY + 1)).state, 'outgoing');
});

test('the one who declined may still ask, and that ends the wait', async () => {
    const db = freshDb();
    ok(await store.request(db, 'ana', 'beto', NOW));
    await store.remove(db, 'beto', 'ana', NOW);
    ok(await store.request(db, 'beto', 'ana', NOW + DAY));
    assert.equal(ok(await store.request(db, 'ana', 'beto', NOW + DAY)).state, 'friends');
});

test('cancelling a request and ending a friendship start no wait', async () => {
    const db = freshDb();
    ok(await store.request(db, 'ana', 'beto', NOW));
    assert.equal(await store.remove(db, 'ana', 'beto', NOW), 'outgoing');
    assert.equal(await store.stateBetween(db, 'beto', 'ana'), 'none');
    assert.equal(ok(await store.request(db, 'ana', 'beto', NOW + 1)).state, 'outgoing');
    ok(await store.request(db, 'beto', 'ana', NOW + 2));
    assert.equal(await store.remove(db, 'beto', 'ana', NOW + 3), 'friends');
    assert.equal(await store.areFriends(db, 'ana', 'beto'), false);
    assert.equal(await store.remove(db, 'beto', 'ana', NOW + 4), 'none');
    // Either of them may ask again at once.
    assert.equal(ok(await store.request(db, 'ana', 'beto', NOW + 5)).state, 'outgoing');
});

test('nobody, a banned player and oneself cannot be asked', async () => {
    const db = freshDb();
    db.raw().prepare('UPDATE users SET is_banned = 1 WHERE id = ?').run('caro');
    assert.equal(refusal(await store.request(db, 'ana', 'nobody', NOW)), 'not_found');
    assert.equal(refusal(await store.request(db, 'ana', 'caro', NOW)), 'not_found');
    assert.equal(refusal(await store.request(db, 'ana', 'ana', NOW)), 'self');
});

test('twenty requests a day, cancelled ones included', async () => {
    const crowd = Array.from({ length: store.MAX_REQUESTS_PER_DAY + 1 }, (_, i) => `p${i}`);
    const db = freshDb(crowd);
    for (const p of crowd.slice(0, store.MAX_REQUESTS_PER_DAY)) {
        ok(await store.request(db, 'ana', p, NOW));
        await store.remove(db, 'ana', p, NOW);
    }
    const last = crowd[store.MAX_REQUESTS_PER_DAY]!;
    assert.equal(refusal(await store.request(db, 'ana', last, NOW + 1000)), 'friend_daily_limit');
    // Answering somebody is not a request.
    ok(await store.request(db, 'beto', 'ana', NOW + 1000));
    assert.equal(ok(await store.request(db, 'ana', 'beto', NOW + 1000)).state, 'friends');
    assert.equal(ok(await store.request(db, 'ana', last, NOW + DAY + 1)).state, 'outgoing');
});

test('fifty requests may wait at once', async () => {
    const crowd = Array.from({ length: store.MAX_PENDING_OUT + 1 }, (_, i) => `p${i}`);
    const db = freshDb(crowd);
    // Spread over three days so the daily cap is not what stops it.
    for (const [i, p] of crowd.slice(0, store.MAX_PENDING_OUT).entries()) {
        ok(await store.request(db, 'ana', p, NOW + Math.floor(i / store.MAX_REQUESTS_PER_DAY) * (DAY + 1)));
    }
    const later = NOW + 3 * DAY;
    assert.equal(refusal(await store.request(db, 'ana', crowd.at(-1)!, later)), 'friend_pending_limit');
    await store.remove(db, 'ana', 'p0', later);
    assert.equal(ok(await store.request(db, 'ana', crowd.at(-1)!, later)).state, 'outgoing');
});

test('two hundred friends at most, on either side of an answer', async () => {
    const crowd = Array.from({ length: store.MAX_FRIENDS }, (_, i) => `p${i}`);
    const db = freshDb(crowd);
    // Ana asked Caro while she still had room.
    ok(await store.request(db, 'ana', 'caro', NOW));
    const befriend = db.raw().prepare(
        `INSERT INTO friendships (user_a, user_b, asked_by, status, asked_at, accepted_at) VALUES (?, ?, ?, 'accepted', ?, ?)`,
    );
    for (const p of crowd) {
        const [x, y] = store.pairOf('ana', p);
        befriend.run(x, y, 'ana', NOW, NOW);
    }
    const limit = { limit: store.MAX_FRIENDS, side: 'mine' };

    // Full, Ana may neither ask nor answer...
    const ask = await store.request(db, 'ana', 'beto', NOW);
    assert.equal(refusal(ask), 'friend_limit');
    assert.deepEqual('details' in ask ? ask.details : null, limit);
    ok(await store.request(db, 'beto', 'ana', NOW));
    const answer = await store.request(db, 'ana', 'beto', NOW);
    assert.deepEqual('details' in answer ? answer.details : null, limit);
    // ...and Caro cannot accept what Ana asked: the full list is the other one.
    const accept = await store.request(db, 'caro', 'ana', NOW);
    assert.equal(refusal(accept), 'friend_limit');
    assert.deepEqual('details' in accept ? accept.details : null, { ...limit, side: 'theirs' });
    // One fewer, and both go through.
    await store.remove(db, 'ana', 'p0', NOW);
    assert.equal(ok(await store.request(db, 'caro', 'ana', NOW)).state, 'friends');
});

test('a block ends a friendship or a request either way, and refuses a new one in one word', async () => {
    const db = freshDb();
    ok(await store.request(db, 'ana', 'beto', NOW));
    ok(await store.request(db, 'beto', 'ana', NOW));
    assert.deepEqual(await messages.block(db, 'ana', 'beto', NOW), { unfriended: true });
    assert.equal(await store.areFriends(db, 'ana', 'beto'), false);
    assert.equal(refusal(await store.request(db, 'beto', 'ana', NOW)), 'friend_refused');
    assert.equal(refusal(await store.request(db, 'ana', 'beto', NOW)), 'friend_refused');
    assert.deepEqual(await messages.block(db, 'ana', 'beto', NOW), { unfriended: false });

    // A pending request, asked by the one who is then blocked.
    ok(await store.request(db, 'caro', 'ana', NOW));
    assert.deepEqual(await messages.block(db, 'ana', 'caro', NOW), { unfriended: true });
    assert.equal(await store.stateBetween(db, 'ana', 'caro'), 'none');
    await messages.unblock(db, 'ana', 'caro');
    assert.equal(ok(await store.request(db, 'caro', 'ana', NOW)).state, 'outgoing');
});

test('messages from friends only: everybody else is refused as by a block; nobody is "you are off"', async () => {
    const db = freshDb();
    await store.saveSettings(db, 'ana', { messages_from: 'friends' });
    assert.equal(await messages.refusalFor(db, 'beto', 'ana', NOW), 'refused');
    assert.equal(await messages.receives(db, 'ana'), true);
    ok(await store.request(db, 'beto', 'ana', NOW));
    assert.equal(await messages.refusalFor(db, 'beto', 'ana', NOW), 'refused');
    ok(await store.request(db, 'ana', 'beto', NOW));
    assert.equal(await messages.refusalFor(db, 'beto', 'ana', NOW), null);

    await store.saveSettings(db, 'ana', { messages_from: 'none' });
    assert.equal(await messages.refusalFor(db, 'beto', 'ana', NOW), 'refused');
    assert.equal(await messages.refusalFor(db, 'ana', 'beto', NOW), 'you_are_off');
    assert.equal(await messages.receives(db, 'ana'), false);
    // The old switch speaks the same column, and keeps the old one in step for a rollback.
    await messages.setReceives(db, 'ana', true);
    assert.equal((await store.settings(db, 'ana')).messages_from, 'all');
    await messages.setReceives(db, 'ana', false);
    const row = db.raw().prepare('SELECT messages_from, messages_off FROM users WHERE id = ?').get('ana') as Record<string, unknown>;
    assert.deepEqual({ ...row }, { messages_from: 'none', messages_off: 1 });
});

test('the migration carries messages_off over as nobody', () => {
    const db = new Db(':memory:');
    const raw = db.raw();
    // Everything up to 0037, a player who had turned messages off, then 0038.
    raw.exec(`CREATE TABLE _migrations (filename TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')))`);
    const dir = 'migrations';
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
        if (f >= '0038') break;
        raw.exec(readFileSync(`${dir}/${f}`, 'utf8'));
        raw.prepare('INSERT INTO _migrations (filename) VALUES (?)').run(f);
    }
    raw.prepare(`INSERT INTO users (id, discord_id, discord_username, display_name, messages_off) VALUES ('q', 'dq', 'q', 'Q', 1)`).run();
    raw.prepare(`INSERT INTO users (id, discord_id, discord_username, display_name) VALUES ('r', 'dr', 'r', 'R')`).run();
    db.migrate(dir);
    const rows = raw.prepare('SELECT id, messages_from, invites_from, appear_offline FROM users ORDER BY id').all() as Record<string, unknown>[];
    assert.deepEqual(rows.map((r) => ({ ...r })), [
        { id: 'q', messages_from: 'none', invites_from: 'all', appear_offline: 0 },
        { id: 'r', messages_from: 'all', invites_from: 'all', appear_offline: 0 },
    ]);
});

test('writing to a friend is never one of the ten new people a day', async () => {
    const crowd = Array.from({ length: 12 }, (_, i) => `p${i}`);
    const db = freshDb(crowd);
    // Two friends written to first, today.
    for (const p of ['p10', 'p11']) {
        ok(await store.request(db, 'ana', p, NOW - 9000));
        ok(await store.request(db, p, 'ana', NOW - 9000));
        await messages.insertMessage(db, 'ana', p, 'hola', NOW - 8000);
    }
    for (const p of crowd.slice(0, messages.MAX_NEW_PEOPLE_PER_DAY)) {
        assert.equal(await messages.refusalFor(db, 'ana', p, NOW), null, p);
        await messages.insertMessage(db, 'ana', p, 'hi', NOW - 1000);
    }
    // Ten strangers: the eleventh new person is refused, a friend is not.
    assert.equal(await messages.refusalFor(db, 'ana', 'beto', NOW), 'too_many_people');
    ok(await store.request(db, 'ana', 'caro', NOW));
    ok(await store.request(db, 'caro', 'ana', NOW));
    assert.equal(await messages.refusalFor(db, 'ana', 'caro', NOW), null);
});

test('invitations: blocked, from nobody, or friends only, all refused alike', async () => {
    const db = freshDb();
    assert.equal(store.inviteRefused(await store.inviteFacts(db, 'ana', 'beto')), false);

    await store.saveSettings(db, 'beto', { invites_from: 'none' });
    assert.equal(store.inviteRefused(await store.inviteFacts(db, 'ana', 'beto')), true);

    await store.saveSettings(db, 'beto', { invites_from: 'friends' });
    assert.equal(store.inviteRefused(await store.inviteFacts(db, 'ana', 'beto')), true);
    ok(await store.request(db, 'ana', 'beto', NOW));
    ok(await store.request(db, 'beto', 'ana', NOW));
    assert.equal(store.inviteRefused(await store.inviteFacts(db, 'ana', 'beto')), false);

    await store.saveSettings(db, 'beto', { invites_from: 'all' });
    await messages.block(db, 'beto', 'ana', NOW);
    assert.equal(store.inviteRefused(await store.inviteFacts(db, 'ana', 'beto')), true);
    // A block by the INVITER does not stop the invitation; it is the target's choice.
    assert.equal(store.inviteRefused(await store.inviteFacts(db, 'beto', 'ana')), false);
});

test('settings: null and absent leave a value, anything else but the three words is refused', () => {
    assert.deepEqual(store.parseSettings({ messages_from: null, invites_from: 'friends' }), { invites_from: 'friends' });
    assert.deepEqual(store.parseSettings(undefined), {});
    assert.deepEqual(store.parseSettings({ appear_offline: true }), { appear_offline: true });
    assert.ok('error' in store.parseSettings({ messages_from: 'some' }));
    assert.ok('error' in store.parseSettings({ invites_from: 1 }));
    assert.ok('error' in store.parseSettings({ appear_offline: 'yes' }));
});

type Sent = { to: string; feature: string; frame: Record<string, any> };

function appOf(db: Db, sent: Sent[], offline: [string, boolean][] = []): FastifyInstance {
    const kv = new KvStore(db);
    kv.init();
    const ctx = {
        db, kv, config: { devAuthBypass: false },
        globalChat: {
            isMuted: () => false,
            sendToFeature: (to: string, feature: string, frame: Record<string, any>) => { sent.push({ to, feature, frame }); return true; },
            setAppearOffline: (id: string, on: boolean) => { offline.push([id, on]); },
        },
    } as unknown as AppContext;
    const app = Fastify();
    app.addHook('preHandler', async (req) => {
        const me = req.headers['x-me'];
        if (typeof me === 'string') { req.authenticated = true; req.userId = me; }
    });
    app.setErrorHandler((err: Error, _req, reply) => {
        if (err instanceof HttpError) return reply.code(err.status).send({ code: err.code, details: err.details });
        return reply.code(500).send({ code: err.message });
    });
    registerMessagesRest(app, ctx);
    registerFriendsRest(app, ctx);
    return app;
}

test('the routes: ask, answer, refuse, remove, and the other launcher told each time', async () => {
    const db = freshDb();
    const sent: Sent[] = [];
    const offline: [string, boolean][] = [];
    const app = appOf(db, sent, offline);
    const call = (method: 'POST' | 'DELETE' | 'GET', url: string, me: string, payload?: object) =>
        app.inject({ method, url, headers: { 'x-me': me }, payload });

    assert.equal((await app.inject({ method: 'POST', url: '/friends/beto' })).statusCode, 401);
    assert.equal((await call('POST', '/friends/ana', 'ana')).statusCode, 400);
    assert.equal((await call('POST', '/friends/nobody', 'ana')).statusCode, 404);

    assert.deepEqual((await call('POST', '/friends/beto', 'ana')).json(), { state: 'outgoing' });
    assert.deepEqual((await call('POST', '/friends/beto', 'ana')).json(), { state: 'outgoing' });
    assert.deepEqual((await call('POST', '/friends/ana', 'beto')).json(), { state: 'friends' });
    assert.deepEqual(sent.map((s) => [s.to, s.feature, s.frame.type, s.frame.user.user_id, s.frame.state]), [
        ['beto', store.FRIENDS_FEATURE, 'friend_update', 'ana', 'incoming'],
        ['ana', store.FRIENDS_FEATURE, 'friend_update', 'beto', 'friends'],
    ]);

    const social = (await call('GET', '/social', 'ana')).json();
    assert.deepEqual(Object.keys(social).sort(), ['blocked', 'conversations', 'friends', 'incoming', 'outgoing', 'settings']);
    assert.deepEqual(social.friends.map((p: { user_id: string }) => p.user_id), ['beto']);
    assert.deepEqual(social.settings, { messages_from: 'all', invites_from: 'all', appear_offline: false });

    // Caro asks Ana, Ana says no: Caro's launcher drops the line and Caro must wait.
    await call('POST', '/friends/ana', 'caro');
    sent.length = 0;
    assert.deepEqual((await call('DELETE', '/friends/caro', 'ana')).json(), { state: 'none' });
    assert.deepEqual(sent.map((s) => [s.to, s.frame.user.user_id, s.frame.state]), [['caro', 'ana', 'none']]);
    const wait = await call('POST', '/friends/ana', 'caro');
    assert.equal(wait.statusCode, 429);
    assert.equal(wait.json().code, 'friend_wait');
    // Nothing to undo is still an answer, and nobody is told.
    sent.length = 0;
    assert.deepEqual((await call('DELETE', '/friends/caro', 'ana')).json(), { state: 'none' });
    assert.equal(sent.length, 0);

    // Blocking a friend tells him the friendship is gone, and a request from him is refused.
    assert.equal((await call('POST', '/blocks/beto', 'ana')).json().blocked, true);
    assert.deepEqual(sent.map((s) => [s.to, s.frame.type, s.frame.user.user_id, s.frame.state]), [['beto', 'friend_update', 'ana', 'none']]);
    const refused = await call('POST', '/friends/ana', 'beto');
    assert.equal(refused.statusCode, 403);
    assert.equal(refused.json().code, 'friend_refused');
    await app.close();
});

test('the settings route saves, answers the whole of it, and makes appearing offline live', async () => {
    const db = freshDb();
    const offline: [string, boolean][] = [];
    const app = appOf(db, [], offline);
    const post = (payload: object) => app.inject({ method: 'POST', url: '/social/settings', headers: { 'x-me': 'ana' }, payload });

    assert.deepEqual((await post({ messages_from: 'friends', invites_from: null })).json(),
        { messages_from: 'friends', invites_from: 'all', appear_offline: false });
    assert.deepEqual(offline, []);
    assert.deepEqual((await post({ appear_offline: true, invites_from: 'none' })).json(),
        { messages_from: 'friends', invites_from: 'none', appear_offline: true });
    assert.deepEqual(offline, [['ana', true]]);
    assert.equal((await post({ invites_from: 'nobody' })).statusCode, 400);
    assert.equal((await post({ appear_offline: 1 })).statusCode, 400);
    // The old messages switch reads the new column.
    assert.equal((await app.inject({ method: 'GET', url: '/messages', headers: { 'x-me': 'ana' } })).json().receive, true);
    await post({ messages_from: 'none' });
    assert.equal((await app.inject({ method: 'GET', url: '/messages', headers: { 'x-me': 'ana' } })).json().receive, false);
    await app.close();
});
