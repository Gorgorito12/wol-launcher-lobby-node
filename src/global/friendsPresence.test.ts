/**
 * What friends change in the global room, driven through real hello frames on fake sockets over
 * SQLite in memory: appearing offline, the room in the players list, invitations a player does
 * not take, a friends-only room's toast, and mentions by somebody blocked. Run: `npm test`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { WebSocket } from 'ws';
import { Db } from '../db';
import { signJwt } from '../lib/jwt';
import type { AppContext } from '../context';
import * as messages from '../messages/store';
import * as friends from '../friends/store';
import { invitedByHost } from '../lobbies/friendsOnly';
import { GlobalChatRoom, withoutMention } from './GlobalChatRoom';

const KEY = 'test-key';

class FakeWs extends EventEmitter {
    readyState = 1;
    frames: Record<string, any>[] = [];
    send(data: string): void { this.frames.push(JSON.parse(data)); }
    close(): void { this.readyState = 3; }
    last(type: string): Record<string, any> | undefined { return this.frames.filter((f) => f.type === type).at(-1); }
    all(type: string): Record<string, any>[] { return this.frames.filter((f) => f.type === type); }
}

const settle = () => new Promise((r) => setImmediate(r));

function world(): { db: Db; room: GlobalChatRoom; ctx: AppContext } {
    const db = new Db(':memory:');
    db.migrate('migrations');
    const insert = db.raw().prepare(
        `INSERT INTO users (id, discord_id, discord_username, display_name) VALUES (?, ?, ?, ?)`,
    );
    for (const id of ['ana', 'beto', 'caro', 'dani', 'eva']) insert.run(id, `dc-${id}`, id, id.toUpperCase());
    const room = new GlobalChatRoom();
    const ctx = {
        db,
        config: {
            jwtSigningKey: KEY, globalChatMaxConnections: 50, globalChatInvitesPerMin: 50,
            globalChatMinIntervalMs: 0, globalChatMsgsPerMin: 100, globalChatHistory: 50,
            globalChatTimeoutStrikes: 5, globalChatTimeoutMs: 1000,
        },
        globalChat: room,
    } as unknown as AppContext;
    return { db, room, ctx };
}

async function connect(room: GlobalChatRoom, ctx: AppContext, userId: string): Promise<FakeWs> {
    const ws = new FakeWs();
    room.handleConnection(ws as unknown as WebSocket, ctx);
    const now = Math.floor(Date.now() / 1000);
    const token = await signJwt({ sub: userId, du: userId, iat: now, exp: now + 3600 }, KEY);
    ws.emit('message', Buffer.from(JSON.stringify({ type: 'hello', token, features: ['friends'] })));
    await settle();
    return ws;
}

async function frame(ws: FakeWs, f: object): Promise<void> {
    ws.emit('message', Buffer.from(JSON.stringify(f)));
    await settle();
}

const ids = (presence: Record<string, any> | undefined): string[] =>
    (presence?.onlineUsers ?? []).map((u: { userId: string }) => u.userId).sort();

function lobby(db: Db, id: string, host: string, members: string[], tournamentMatchId: string | null = null): void {
    db.raw().prepare(
        `INSERT INTO lobbies (id, host_user_id, title, mod_id, mod_combined_hash, status, tournament_match_id)
         VALUES (?, ?, 'Room', 'wol', 'h', 'open', ?)`,
    ).run(id, host, tournamentMatchId);
    for (const m of members) db.raw().prepare(`INSERT INTO lobby_members (lobby_id, user_id) VALUES (?, ?)`).run(id, m);
}

test('a player appearing offline is in neither the list nor the count, and still hears everything', async () => {
    const { db, room, ctx } = world();
    db.raw().prepare('UPDATE users SET appear_offline = 1 WHERE id = ?').run('beto');
    const ana = await connect(room, ctx, 'ana');
    const beto = await connect(room, ctx, 'beto');

    assert.deepEqual(ids(ana.last('presence')), ['ana']);
    assert.equal(ana.last('presence')!.online, 1);
    assert.equal(room.onlineCount, 1);
    // He got his own state and every broadcast, only without himself in it.
    assert.deepEqual(ids(beto.last('global_state')), ['ana']);
    assert.equal(beto.last('global_state')!.online, 1);

    // Live, both ways.
    room.setAppearOffline('beto', false);
    await settle();
    assert.deepEqual(ids(ana.last('presence')), ['ana', 'beto']);
    assert.equal(ana.last('presence')!.online, 2);
    room.setAppearOffline('beto', true);
    await settle();
    assert.deepEqual(ids(ana.last('presence')), ['ana']);
    assert.equal(ana.last('presence')!.online, 1);
});

test('the list says which room each player is in, never a tournament room', async () => {
    const { db, room, ctx } = world();
    lobby(db, 'L1', 'ana', ['ana']);
    lobby(db, 'T1', 'beto', ['beto'], 'tm1');
    const ana = await connect(room, ctx, 'ana');
    await connect(room, ctx, 'beto');
    await connect(room, ctx, 'caro');
    const users = ana.last('presence')!.onlineUsers as Record<string, any>[];
    const of = (id: string) => users.find((u) => u.userId === id)!;
    assert.equal(of('ana').lobbyId, 'L1');
    assert.equal(of('ana').status, 'in_room');
    assert.equal('lobbyId' in of('beto'), false);
    assert.equal(of('beto').status, 'in_room');
    assert.equal('lobbyId' in of('caro'), false);
    assert.equal(of('caro').status, 'idle');
});

test('invitations: offline in the same words when hidden, refused alike, and the host\'s remembered', async () => {
    const { db, room, ctx } = world();
    lobby(db, 'L2', 'ana', ['ana', 'dani']);
    db.raw().prepare('UPDATE users SET appear_offline = 1 WHERE id = ?').run('beto');
    const ana = await connect(room, ctx, 'ana');
    await connect(room, ctx, 'beto');
    const caro = await connect(room, ctx, 'caro');
    const dani = await connect(room, ctx, 'dani');
    const eva = await connect(room, ctx, 'eva');
    const invite = (ws: FakeWs, target: string) => frame(ws, { type: 'invite', target_user_id: target, lobby_id: 'L2' });
    const lastError = (ws: FakeWs) => ws.last('error')?.code;

    await invite(ana, 'beto');
    assert.equal(lastError(ana), 'invite_target_offline');
    await invite(ana, 'nobody');
    assert.equal(lastError(ana), 'invite_target_offline');

    await friends.saveSettings(db, 'caro', { invites_from: 'none' });
    await invite(ana, 'caro');
    assert.equal(lastError(ana), 'invite_refused');
    await friends.saveSettings(db, 'caro', { invites_from: 'friends' });
    ana.frames.length = 0;
    await invite(ana, 'caro');
    assert.equal(lastError(ana), 'invite_refused');
    await friends.saveSettings(db, 'caro', { invites_from: 'all' });
    await messages.block(db, 'caro', 'ana', Date.now());
    ana.frames.length = 0;
    await invite(ana, 'caro');
    assert.equal(lastError(ana), 'invite_refused');
    assert.equal(caro.all('invite').length, 0);
    assert.equal(invitedByHost('L2', 'caro', Date.now()), false);

    // Delivered: the host's invitation opens the room, a member's does not.
    ana.frames.length = 0;
    await invite(ana, 'eva');
    assert.equal(eva.last('invite')!.lobbyId, 'L2');
    assert.equal(ana.last('invite_sent')!.login, 'eva');
    assert.equal(invitedByHost('L2', 'eva', Date.now()), true);
    // Caro blocked Ana, not Dani: Dani's invitation reaches her, and opens nothing.
    await invite(dani, 'caro');
    assert.equal(caro.last('invite')!.lobbyId, 'L2');
    assert.equal(caro.last('invite')!.from.userId, 'dani');
    assert.equal(invitedByHost('L2', 'caro', Date.now()), false);
});

test('a friends-only room is toasted to the host and his friends alone', async () => {
    const { room, ctx } = world();
    const ana = await connect(room, ctx, 'ana');
    const beto = await connect(room, ctx, 'beto');
    const caro = await connect(room, ctx, 'caro');
    room.announceLobbyCreated({
        id: 'F1', title: 'Amigos', modId: 'wol', maxPlayers: 4, hostUserId: 'ana', hostName: 'ANA',
        hostAvatar: null, competitive: false, friendsOnly: true, onlyTo: new Set(['ana', 'beto']),
    });
    assert.equal(ana.last('lobby_created')!.lobby.friendsOnly, true);
    assert.equal(beto.last('lobby_created')!.lobby.id, 'F1');
    assert.equal(caro.all('lobby_created').length, 0);
    room.announceLobbyCreated({
        id: 'O1', title: 'Open', modId: 'wol', maxPlayers: 4, hostUserId: 'ana', hostName: 'ANA',
        hostAvatar: null, competitive: false,
    });
    assert.equal(caro.last('lobby_created')!.lobby.friendsOnly, false);
});

test('a mention by somebody blocked rings nothing, now or in the history, and the author cannot tell', async () => {
    const { db, room, ctx } = world();
    await messages.block(db, 'caro', 'ana', Date.now());
    const ana = await connect(room, ctx, 'ana');
    const beto = await connect(room, ctx, 'beto');
    const caro = await connect(room, ctx, 'caro');
    await frame(ana, { type: 'chat', body: 'hola @caro y @beto', mentions: ['caro', 'beto'] });

    assert.deepEqual(ana.last('chat')!.line.mentions, ['caro', 'beto']);
    assert.deepEqual(beto.last('chat')!.line.mentions, ['caro', 'beto']);
    assert.deepEqual(caro.last('chat')!.line.mentions, ['beto']);
    assert.equal(caro.last('chat')!.line.body, 'hola @caro y @beto');

    // A reconnect replaces the socket; the history is filtered for whoever asks.
    const again = await connect(room, ctx, 'caro');
    assert.deepEqual(again.last('global_state')!.history.at(-1).mentions, ['beto']);
    const anaAgain = await connect(room, ctx, 'ana');
    assert.deepEqual(anaAgain.last('global_state')!.history.at(-1).mentions, ['caro', 'beto']);

    // Somebody appearing offline cannot be mentioned into showing he is here.
    db.raw().prepare('UPDATE users SET appear_offline = 1 WHERE id = ?').run('eva');
    await connect(room, ctx, 'eva');
    await frame(anaAgain, { type: 'chat', body: 'hola @eva', mentions: ['eva'] });
    assert.equal(anaAgain.last('chat')!.line.body, 'hola @eva');
    assert.equal(anaAgain.last('chat')!.line.mentions, undefined);
});

test('without the mention: a copy, and no empty list left behind', () => {
    const line = { id: 'l', body: '@a', mentions: ['a'] };
    assert.deepEqual(withoutMention(line, 'a'), { id: 'l', body: '@a' });
    assert.deepEqual(line.mentions, ['a']);
    assert.equal(withoutMention(line, 'b'), line);
});

test('answering somebody quotes what he said and rings for him as a mention does', async () => {
    const { db, room, ctx } = world();
    const ana = await connect(room, ctx, 'ana');
    const beto = await connect(room, ctx, 'beto');
    assert.equal(ana.last('global_state')!.chat_reply, true);
    await frame(ana, { type: 'chat', body: 'alguien para un 1v1?' });
    const said = ana.last('chat')!.line.id;

    // Whatever else the frame claims, the words are the ones that were said.
    await frame(beto, { type: 'chat', body: 'voy', reply_to: said, reply: { login: 'ana', body: 'mentira' } });
    const line = ana.last('chat')!.line;
    assert.deepEqual(line.reply, { id: said, userId: 'ana', login: 'ana', body: 'alguien para un 1v1?' });
    assert.deepEqual(line.mentions, ['ana']);
    const again = await connect(room, ctx, 'ana');
    assert.deepEqual(again.last('global_state')!.history.at(-1).reply, line.reply);

    // Named as well: once. To oneself: a quote, and nobody to tell.
    await frame(beto, { type: 'chat', body: '@ana voy', mentions: ['ana'], reply_to: said });
    assert.deepEqual(beto.last('chat')!.line.mentions, ['ana']);
    await frame(again, { type: 'chat', body: 'sigo aqui', reply_to: said });
    assert.equal(again.last('chat')!.line.reply.id, said);
    assert.equal(again.last('chat')!.line.mentions, undefined);

    // No longer in the chat: said all the same.
    await frame(beto, { type: 'chat', body: 'tarde', reply_to: 'gone' });
    assert.equal(again.last('chat')!.line.body, 'tarde');
    assert.equal(again.last('chat')!.line.reply, undefined);

    // Somebody who blocked the author is not told, and the author cannot see it.
    await messages.block(db, 'ana', 'beto', Date.now());
    await frame(beto, { type: 'chat', body: 'eh', reply_to: said });
    assert.equal(again.last('chat')!.line.mentions, undefined);
    assert.deepEqual(beto.last('chat')!.line.mentions, ['ana']);
});
