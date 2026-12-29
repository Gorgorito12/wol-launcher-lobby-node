/**
 * The badge of whoever wrote and left (design 164): `authors` in `global_state` and `author` on a
 * line by somebody appearing offline, through real hello frames on fake sockets over SQLite in
 * memory. Run: `npm test`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { WebSocket } from 'ws';
import { Db } from '../db';
import { signJwt } from '../lib/jwt';
import type { AppContext } from '../context';
import { resetRatingPrivacyForTests, setRatingPrivate } from '../elo/ratingPrivacy';
import { GlobalChatRoom } from './GlobalChatRoom';

const KEY = 'test-key';

class FakeWs extends EventEmitter {
    readyState = 1;
    frames: Record<string, any>[] = [];
    send(data: string): void { this.frames.push(JSON.parse(data)); }
    close(): void { this.readyState = 3; this.emit('close'); }
    last(type: string): Record<string, any> | undefined { return this.frames.filter((f) => f.type === type).at(-1); }
}

const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r)); };

function world(): { db: Db; room: GlobalChatRoom; ctx: AppContext; queries: string[] } {
    resetRatingPrivacyForTests();
    const db = new Db(':memory:');
    db.migrate('migrations');
    const raw = db.raw();
    for (const id of ['ana', 'beto', 'caro', 'dani', 'eva']) {
        raw.prepare(`INSERT INTO users (id, discord_id, discord_username, display_name, avatar_url) VALUES (?, ?, ?, ?, ?)`)
            .run(id, `dc-${id}`, id, id.toUpperCase(), `https://cdn/${id}.png`);
    }
    const rate = raw.prepare(
        `INSERT INTO player_ratings (user_id, mode, rating, rd, volatility, games_played, last_rated_at)
         VALUES (?, 'default', ?, 72, 0.06, ?, datetime('now'))`);
    rate.run('ana', 1700, 40);
    rate.run('beto', 1650, 30);
    rate.run('caro', 1600, 25);
    rate.run('dani', 1490, 3);          // still being placed
    const queries: string[] = [];
    const spy = new Proxy(db, {
        get(target, key) {
            if (key === 'prepare') return (sql: string) => { queries.push(sql); return target.prepare(sql); };
            const v = (target as unknown as Record<string | symbol, unknown>)[key];
            return typeof v === 'function' ? v.bind(target) : v;
        },
    });
    const room = new GlobalChatRoom();
    const ctx = {
        db: spy,
        config: {
            jwtSigningKey: KEY, globalChatMaxConnections: 50, globalChatInvitesPerMin: 50,
            globalChatMinIntervalMs: 0, globalChatMsgsPerMin: 100, globalChatHistory: 50,
            globalChatTimeoutStrikes: 5, globalChatTimeoutMs: 1000,
        },
        globalChat: room,
    } as unknown as AppContext;
    return { db, room, ctx, queries };
}

async function connect(room: GlobalChatRoom, ctx: AppContext, userId: string): Promise<FakeWs> {
    const ws = new FakeWs();
    room.handleConnection(ws as unknown as WebSocket, ctx);
    const now = Math.floor(Date.now() / 1000);
    const token = await signJwt({ sub: userId, du: userId, iat: now, exp: now + 3600 }, KEY);
    ws.emit('message', Buffer.from(JSON.stringify({ type: 'hello', token })));
    await settle();
    return ws;
}

async function say(ws: FakeWs, body: string): Promise<void> {
    ws.emit('message', Buffer.from(JSON.stringify({ type: 'chat', body })));
    await settle();
}

const idsOf = (list: { userId: string }[] | undefined): string[] => (list ?? []).map((u) => u.userId).sort();

test('THE ONE THAT MATTERS: whoever wrote and left keeps his badge, once, and nobody is said to be here', async () => {
    const { room, ctx } = world();
    const beto = await connect(room, ctx, 'beto');
    const caro = await connect(room, ctx, 'caro');
    for (let i = 0; i < 10; i++) await say(beto, `line ${i}`);
    await say(caro, 'I stay');
    beto.close();
    await settle();

    const ana = await connect(room, ctx, 'ana');
    const state = ana.last('global_state')!;
    assert.equal(state.history.length, 11);
    assert.deepEqual(idsOf(state.onlineUsers), ['ana', 'caro']);
    assert.equal(state.online, 2);
    assert.deepEqual(idsOf(state.authors), ['beto'], 'the absent author, once; the connected one is in the list already');
    const [author] = state.authors;
    assert.equal(author.ladderRank, 2, 'his place now');
    assert.equal(author.rating, 1650);
    assert.equal(author.login, 'beto');
    assert.equal(author.avatarUrl, 'https://cdn/beto.png');
    assert.equal(author.badgeMode, 'highest');
    assert.equal('status' in author, false);
    assert.equal('lobbyId' in author, false);
    // The presence frame everybody gets is what it always was.
    assert.equal('authors' in ana.last('presence')!, false);
});

test('the entry of an absent author is the one the list would give him', async () => {
    const { room, ctx } = world();
    const beto = await connect(room, ctx, 'beto');
    await say(beto, 'hello');
    const listed = beto.last('presence')!.onlineUsers.find((u: { userId: string }) => u.userId === 'beto');
    beto.close();
    await settle();
    const { status, lobbyId, ...same } = listed;
    const authors = (await connect(room, ctx, 'ana')).last('global_state')!.authors as Record<string, any>[];
    // The deviation grows by the millisecond between the two reads.
    const whole = (a: Record<string, any>) => ({ ...a, rd: Math.round(a.rd) });
    assert.deepEqual(authors.map(whole), [whole(same)]);
});

test('somebody being placed goes without his number, and a private rating without its place', async () => {
    const { db, room, ctx } = world();
    for (const id of ['dani', 'caro']) {
        const ws = await connect(room, ctx, id);
        await say(ws, 'hello');
        ws.close();
    }
    db.raw().prepare('UPDATE users SET rating_private = 1 WHERE id = ?').run('caro');
    setRatingPrivate('caro', true);
    await settle();
    const authors = (await connect(room, ctx, 'ana')).last('global_state')!.authors as Record<string, any>[];
    const dani = authors.find((a) => a.userId === 'dani')!;
    assert.equal(dani.rating, null);
    assert.equal(dani.rd, null);
    assert.equal(dani.gamesPlayed, 3);
    assert.equal(dani.inPlacement, true);
    const caro = authors.find((a) => a.userId === 'caro')!;
    assert.equal(caro.rating, null);
    assert.equal('ladderRank' in caro, false);
    resetRatingPrivacyForTests();
});

test('a line by somebody appearing offline carries his badge, and the list still does not have him', async () => {
    const { db, room, ctx } = world();
    db.raw().prepare('UPDATE users SET appear_offline = 1 WHERE id = ?').run('beto');
    const ana = await connect(room, ctx, 'ana');
    const beto = await connect(room, ctx, 'beto');
    await say(beto, 'nobody sees me here');
    const frame = ana.last('chat')!;
    assert.equal(frame.line.body, 'nobody sees me here');
    assert.equal(frame.author.userId, 'beto');
    assert.equal(frame.author.ladderRank, 2);
    assert.equal('status' in frame.author, false);
    assert.equal('lobbyId' in frame.author, false);
    assert.deepEqual(idsOf(ana.last('presence')!.onlineUsers), ['ana']);
    // Whoever is in the list needs no copy of himself on every line.
    await say(ana, 'hi');
    assert.equal('author' in beto.last('chat')!, false);
});

test('a line silenced for somebody who blocked its author carries the badge too', async () => {
    const { db, room, ctx } = world();
    db.raw().prepare('UPDATE users SET appear_offline = 1 WHERE id = ?').run('beto');
    db.raw().prepare('INSERT INTO user_blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)').run('ana', 'beto', 'now');
    const ana = await connect(room, ctx, 'ana');
    const beto = await connect(room, ctx, 'beto');
    beto.emit('message', Buffer.from(JSON.stringify({ type: 'chat', body: '@ana hello', mentions: ['ana'] })));
    await settle();
    const frame = ana.last('chat')!;
    assert.equal('mentions' in frame.line, false);
    assert.equal(frame.author.userId, 'beto');
});

test('with the ratings unreadable the chat opens the same, without authors', async () => {
    const { db, room, ctx } = world();
    const beto = await connect(room, ctx, 'beto');
    await say(beto, 'hello');
    beto.close();
    await settle();
    db.raw().exec('DROP TABLE player_ratings');
    const ana = await connect(room, ctx, 'ana');
    const state = ana.last('global_state')!;
    assert.equal(state.history.length, 1);
    assert.deepEqual(idsOf(state.onlineUsers), ['ana']);
    assert.equal(state.onlineUsers[0].rating, null);
    assert.equal('authors' in state, false);
});

test('ten absent authors cost the same reads as one', async () => {
    const count = async (writers: string[]) => {
        const { room, ctx, queries } = world();
        for (const id of writers) {
            const ws = await connect(room, ctx, id);
            await say(ws, 'hello');
            ws.close();
        }
        await settle();
        queries.length = 0;
        const ana = await connect(room, ctx, 'ana');
        assert.equal(ana.last('global_state')!.authors.length, writers.length);
        return queries.length;
    };
    assert.equal(await count(['beto', 'caro', 'dani', 'eva']), await count(['beto']));
});
