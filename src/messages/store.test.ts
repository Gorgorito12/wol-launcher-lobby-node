/**
 * Private messages against SQLite in memory, built from the migrations, and the routes over them.
 * Run: `npm test`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify, { type FastifyInstance } from 'fastify';
import { Db } from '../db';
import { KvStore } from '../kv';
import { HttpError } from '../lib/errors';
import type { AppContext } from '../context';
import * as store from './store';
import { MESSAGES_FEATURE, registerMessagesRest } from './rest';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 22, 12);

function freshDb(extra: string[] = []): Db {
    const db = new Db(':memory:');
    db.migrate('migrations');
    for (const id of ['ana', 'beto', 'caro', ...extra]) {
        db.raw().prepare(
            `INSERT INTO users (id, discord_id, discord_username, display_name) VALUES (?, ?, ?, ?)`,
        ).run(id, `dc-${id}`, id, id.toUpperCase());
    }
    return db;
}

test('a conversation is one row per person, latest first, with what I have not read', async () => {
    const db = freshDb();
    await store.insertMessage(db, 'beto', 'ana', 'hola', NOW - 3000);
    await store.insertMessage(db, 'beto', 'ana', 'estas?', NOW - 2000);
    await store.insertMessage(db, 'ana', 'caro', 'gg', NOW - 1000);
    const list = await store.conversations(db, 'ana', NOW);
    assert.deepEqual(list.map((c) => [c.user_id, c.last_body, c.last_from, c.unread]),
        [['caro', 'gg', 'ana', 0], ['beto', 'estas?', 'beto', 2]]);
    // The sender sees the same conversation with nothing unread.
    assert.equal((await store.conversations(db, 'beto', NOW))[0]!.unread, 0);
});

test('reading marks up to the message seen, and only what was sent to me', async () => {
    const db = freshDb();
    const first = await store.insertMessage(db, 'beto', 'ana', '1', NOW - 3000);
    await store.insertMessage(db, 'beto', 'ana', '2', NOW - 2000);
    assert.equal(await store.markRead(db, 'beto', 'ana', 999, NOW), 0);
    assert.equal(await store.markRead(db, 'ana', 'beto', first.id, NOW), 1);
    assert.equal((await store.conversations(db, 'ana', NOW))[0]!.unread, 1);
});

test('pages go back from the newest and nobody else can be read', async () => {
    const db = freshDb();
    for (let i = 0; i < store.PAGE + 5; i++) await store.insertMessage(db, i % 2 ? 'ana' : 'beto', i % 2 ? 'beto' : 'ana', `${i}`, NOW - 100000 + i);
    const last = await store.page(db, 'ana', 'beto', null, NOW);
    assert.equal(last.messages.length, store.PAGE);
    assert.equal(last.more, true);
    assert.equal(last.messages.at(-1)!.body, `${store.PAGE + 4}`);
    const older = await store.page(db, 'ana', 'beto', last.messages[0]!.id, NOW);
    assert.deepEqual(older.messages.map((m) => m.body), ['0', '1', '2', '3', '4']);
    assert.equal(older.more, false);
    assert.equal((await store.page(db, 'caro', 'beto', null, NOW)).messages.length, 0);
});

test('past 30 days a message is neither read nor kept', async () => {
    const db = freshDb();
    await store.insertMessage(db, 'beto', 'ana', 'old', NOW - 31 * DAY);
    await store.insertMessage(db, 'beto', 'ana', 'new', NOW - 29 * DAY);
    // Before the purge has run.
    assert.deepEqual((await store.page(db, 'ana', 'beto', null, NOW)).messages.map((m) => m.body), ['new']);
    assert.equal((await store.conversations(db, 'ana', NOW))[0]!.unread, 1);
    assert.equal(await store.purge(db, NOW), 1);
    assert.equal(await store.purge(db, NOW), 0);
});

test('a block stops one way, clears what was waiting, and is undone', async () => {
    const db = freshDb();
    await store.insertMessage(db, 'beto', 'ana', 'x', NOW);
    await store.block(db, 'ana', 'beto', NOW);
    await store.block(db, 'ana', 'beto', NOW);
    assert.equal((await store.conversations(db, 'ana', NOW))[0]!.unread, 0);
    assert.equal(await store.refusalFor(db, 'beto', 'ana', NOW), 'refused');
    assert.equal(await store.refusalFor(db, 'ana', 'beto', NOW), 'you_blocked');
    assert.deepEqual((await store.blockedBy(db, 'ana')).map((p) => p.user_id), ['beto']);
    assert.equal((await store.blockedBy(db, 'beto')).length, 0);
    await store.unblock(db, 'ana', 'beto');
    assert.equal(await store.refusalFor(db, 'beto', 'ana', NOW), null);
});

test('the switch refuses in the same words as a block, so nobody learns they were blocked', async () => {
    const db = freshDb();
    await store.setReceives(db, 'ana', false);
    assert.equal(await store.receives(db, 'ana'), false);
    assert.equal(await store.refusalFor(db, 'beto', 'ana', NOW), 'refused');
    assert.equal(await store.refusalFor(db, 'ana', 'beto', NOW), 'you_are_off');
    await store.setReceives(db, 'ana', true);
    assert.equal(await store.refusalFor(db, 'beto', 'ana', NOW), null);
});

test('nobody, and a banned player, are not found', async () => {
    const db = freshDb();
    db.raw().prepare('UPDATE users SET is_banned = 1 WHERE id = ?').run('caro');
    assert.equal(await store.refusalFor(db, 'ana', 'nobody', NOW), 'not_found');
    assert.equal(await store.refusalFor(db, 'ana', 'caro', NOW), 'not_found');
});

test('twenty unread is the most one person can leave another', async () => {
    const db = freshDb();
    for (let i = 0; i < store.MAX_UNREAD_WITH_ONE; i++) await store.insertMessage(db, 'beto', 'ana', `${i}`, NOW);
    assert.equal(await store.refusalFor(db, 'beto', 'ana', NOW), 'waiting');
    assert.equal(await store.refusalFor(db, 'ana', 'beto', NOW), null);
    await store.markRead(db, 'ana', 'beto', 9999, NOW);
    assert.equal(await store.refusalFor(db, 'beto', 'ana', NOW), null);
});

test('ten new people a day; answering and going on are free', async () => {
    const crowd = Array.from({ length: 12 }, (_, i) => `p${i}`);
    const db = freshDb(crowd);
    // p11 wrote first: answering is not a new person.
    await store.insertMessage(db, 'p11', 'ana', 'hi', NOW - 5000);
    await store.insertMessage(db, 'ana', 'p11', 'hi back', NOW - 4000);
    for (const p of crowd.slice(0, 10)) {
        assert.equal(await store.refusalFor(db, 'ana', p, NOW), null, p);
        await store.insertMessage(db, 'ana', p, 'hi', NOW - 1000);
    }
    assert.equal(await store.refusalFor(db, 'ana', 'p10', NOW), 'too_many_people');
    assert.equal(await store.refusalFor(db, 'ana', 'p3', NOW), null);
    assert.equal(await store.refusalFor(db, 'ana', 'p10', NOW + DAY), null);
});

function appOf(db: Db, sent: { to: string; feature: string; frame: Record<string, any> }[], muted = new Set<string>()): FastifyInstance {
    const kv = new KvStore(db);
    kv.init();
    const ctx = {
        db, kv, config: { devAuthBypass: false },
        globalChat: {
            isMuted: (id: string) => muted.has(id),
            sendToFeature: (to: string, feature: string, frame: Record<string, any>) => { sent.push({ to, feature, frame }); return true; },
        },
    } as unknown as AppContext;
    const app = Fastify();
    app.addHook('preHandler', async (req) => {
        const me = req.headers['x-me'];
        if (typeof me === 'string') { req.authenticated = true; req.userId = me; }
    });
    app.setErrorHandler((err: Error, _req, reply) => {
        if (err instanceof HttpError) return reply.code(err.status).send({ code: err.code });
        return reply.code(500).send({ code: err.message });
    });
    registerMessagesRest(app, ctx);
    return app;
}

test('sending stores it, rings the other launcher only, and answers why not', async () => {
    const db = freshDb();
    const sent: { to: string; feature: string; frame: Record<string, any> }[] = [];
    const muted = new Set<string>();
    const app = appOf(db, sent, muted);
    const post = (url: string, me: string, payload: object) => app.inject({ method: 'POST', url, headers: { 'x-me': me }, payload });

    const ok = await post('/messages/beto', 'ana', { body: '  hola  ' });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.json().message.body, 'hola');
    assert.deepEqual(sent.map((s) => [s.to, s.feature, s.frame.type, s.frame.from.login]),
        [['beto', MESSAGES_FEATURE, 'direct_message', 'ana']]);

    assert.equal((await post('/messages/ana', 'ana', { body: 'x' })).statusCode, 400);
    assert.equal((await post('/messages/beto', 'ana', { body: '   ' })).statusCode, 400);
    assert.equal((await post('/messages/beto', 'ana', { body: 'x'.repeat(501) })).statusCode, 400);
    assert.equal((await post('/messages/nobody', 'ana', { body: 'x' })).statusCode, 404);
    assert.equal((await app.inject({ method: 'POST', url: '/messages/beto', payload: { body: 'x' } })).statusCode, 401);

    const list = await app.inject({ method: 'GET', url: '/messages', headers: { 'x-me': 'beto' } });
    assert.equal(list.json().conversations[0].unread, 1);
    assert.equal(list.json().receive, true);
    const id = ok.json().message.id;
    assert.equal((await post('/messages/ana/read', 'beto', { up_to: id })).json().read, 1);

    assert.equal((await post('/blocks/ana', 'beto', {})).json().blocked, true);
    assert.equal((await post('/messages/beto', 'ana', { body: 'x' })).json().code, 'dm_refused');
    assert.equal((await app.inject({ method: 'DELETE', url: '/blocks/ana', headers: { 'x-me': 'beto' } })).json().blocked, false);
    assert.equal((await post('/me/messages', 'beto', { receive: false })).json().receive, false);
    assert.equal((await post('/messages/beto', 'ana', { body: 'x' })).json().code, 'dm_refused');
    muted.add('ana');
    assert.equal((await post('/messages/caro', 'ana', { body: 'x' })).json().code, 'dm_muted');
    assert.equal(sent.length, 1);
    await app.close();
});

test('a message answers another of the same two, for as long as that one is kept', async () => {
    const db = freshDb();
    const old = await store.insertMessage(db, 'beto', 'ana', 'jugamos?', NOW - 29 * DAY);
    const other = await store.insertMessage(db, 'beto', 'caro', 'secreto', NOW - 1000);
    const quote = { id: old.id, from_id: 'beto', body: 'jugamos?' };

    assert.deepEqual((await store.insertMessage(db, 'ana', 'beto', 'si', NOW - 900, old.id)).reply, quote);
    // Somebody else's conversation, and an id that never was.
    assert.equal((await store.insertMessage(db, 'ana', 'beto', 'a ver', NOW - 800, other.id)).reply, undefined);
    assert.equal((await store.insertMessage(db, 'ana', 'beto', 'nada', NOW - 700, 9999)).reply, undefined);

    const read = async (now: number) => (await store.page(db, 'beto', 'ana', null, now)).messages.filter((m) => m.from_id === 'ana');
    assert.deepEqual((await read(NOW)).map((m) => m.reply), [quote, undefined, undefined]);
    assert.equal('reply_id' in (await read(NOW))[0]!, false);
    // Two days on the first is past its 30: the quote goes with it, purged or not, and the answer stays.
    const later = NOW + 2 * DAY;
    assert.deepEqual((await read(later)).map((m) => [m.body, m.reply]), [['si', undefined], ['a ver', undefined], ['nada', undefined]]);
    assert.equal(await store.purge(db, later), 1);
    assert.equal((await read(later)).length, 3);
});

test('the routes take reply_to, say so, and ignore one that is not a number', async () => {
    const db = freshDb();
    const sent: { to: string; feature: string; frame: Record<string, any> }[] = [];
    const app = appOf(db, sent);
    const post = (url: string, me: string, payload: object) => app.inject({ method: 'POST', url, headers: { 'x-me': me }, payload });
    const id = (await post('/messages/beto', 'ana', { body: 'hola' })).json().message.id;
    const answer = await post('/messages/ana', 'beto', { body: 'que tal', reply_to: id });
    assert.deepEqual(answer.json().message.reply, { id, from_id: 'ana', body: 'hola' });
    assert.deepEqual(sent.at(-1)!.frame.message.reply, answer.json().message.reply);
    assert.equal((await post('/messages/ana', 'beto', { body: 'x', reply_to: `${id}` })).json().message.reply, undefined);
    const page = await app.inject({ method: 'GET', url: '/messages/ana', headers: { 'x-me': 'beto' } });
    assert.equal(page.json().can_reply, true);
    assert.equal(page.json().messages[1].reply.id, id);
    await app.close();
});
