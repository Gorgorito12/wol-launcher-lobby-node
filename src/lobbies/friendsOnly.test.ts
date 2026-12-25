/**
 * Rooms for the host's friends: the join rule, who hears that one opened, and the routes that
 * create and enter one, against SQLite in memory. Run: `npm test`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify, { type FastifyInstance } from 'fastify';
import { Db } from '../db';
import { KvStore } from '../kv';
import { HttpError } from '../lib/errors';
import type { AppContext } from '../context';
import { LobbyRoomRegistry } from './LobbyRoom';
import { registerLobbiesRest } from './rest';
import * as friends from '../friends/store';
import {
    announcementFor, forgetRoomInvites, HOST_INVITE_TTL_MS, invitedByHost, mayEnterFriendsRoom,
    rememberHostInvite, resolveFriendsOnly,
} from './friendsOnly';

const NOW = Date.UTC(2026, 11, 23, 12);

test('THE RULE: the host, a friend of the host, or somebody the host invited; nobody else', () => {
    const base = { joinerId: 'x', hostId: 'h', friendOfHost: false, invitedByHost: false };
    assert.equal(mayEnterFriendsRoom({ ...base, joinerId: 'h' }), true, 'host');
    assert.equal(mayEnterFriendsRoom({ ...base, friendOfHost: true }), true, 'friend');
    assert.equal(mayEnterFriendsRoom({ ...base, invitedByHost: true }), true, 'invited');
    assert.equal(mayEnterFriendsRoom(base), false, 'stranger');
});

test('an invitation lasts a day, and ends with its room', () => {
    rememberHostInvite('room1', 'x', NOW);
    assert.equal(invitedByHost('room1', 'x', NOW + HOST_INVITE_TTL_MS), true);
    assert.equal(invitedByHost('room1', 'x', NOW + HOST_INVITE_TTL_MS + 1), false);
    assert.equal(invitedByHost('room2', 'x', NOW), false);
    rememberHostInvite('room1', 'y', NOW);
    forgetRoomInvites('room1');
    assert.equal(invitedByHost('room1', 'y', NOW), false);
});

test('a room bound to a bracket or to the queue is never for friends only', () => {
    assert.equal(resolveFriendsOnly(true, { bound: false }), true);
    assert.equal(resolveFriendsOnly(true, { bound: true }), false);
    assert.equal(resolveFriendsOnly('yes', { bound: false }), false);
    assert.equal(resolveFriendsOnly(undefined, { bound: false }), false);
});

test('who hears that a room opened', () => {
    assert.deepEqual(announcementFor({ isPrivate: false, friendsOnly: false, announce: true }), { toast: 'everybody', discord: true });
    assert.deepEqual(announcementFor({ isPrivate: false, friendsOnly: true, announce: true }), { toast: 'friends', discord: false });
    assert.deepEqual(announcementFor({ isPrivate: true, friendsOnly: true, announce: true }), { toast: 'nobody', discord: false });
    assert.deepEqual(announcementFor({ isPrivate: false, friendsOnly: false, announce: false }), { toast: 'nobody', discord: false });
});

function freshDb(): Db {
    const db = new Db(':memory:');
    db.migrate('migrations');
    const insert = db.raw().prepare(
        `INSERT INTO users (id, discord_id, discord_username, display_name) VALUES (?, ?, ?, ?)`,
    );
    for (const id of ['ana', 'beto', 'caro', 'dani', 'eva']) insert.run(id, `dc-${id}`, id, id.toUpperCase());
    return db;
}

type Announced = { id: string; friendsOnly?: boolean; onlyTo?: ReadonlySet<string> | null };

function appOf(db: Db, announced: Announced[]): FastifyInstance {
    const kv = new KvStore(db);
    kv.init();
    const ctx = {
        db, kv, rooms: new LobbyRoomRegistry(),
        config: {
            devAuthBypass: true, minLauncherVersion: '', lobbyMaxPlayers: 8, maxActiveGames: 16,
            rankedModIds: [], discordWebhookUrls: [], ipHashSecret: 'test', jwtSigningKey: 'test',
        },
        globalChat: {
            refreshPlayers: () => {},
            announceLobbyCreated: (l: Announced) => { announced.push(l); },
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
    registerLobbiesRest(app, ctx);
    return app;
}

test('the routes: created as asked and said so, told to friends only, entered by the rule', async () => {
    const db = freshDb();
    // Ana and Beto are friends.
    await friends.request(db, 'ana', 'beto', NOW);
    await friends.request(db, 'beto', 'ana', NOW);
    const announced: Announced[] = [];
    const app = appOf(db, announced);
    const post = (url: string, me: string, payload: object) => app.inject({ method: 'POST', url, headers: { 'x-me': me }, payload });
    const room = { title: 'Amigos', mod_id: 'wol', mod_combined_hash: 'h1' };

    const created = await post('/lobbies', 'ana', { ...room, friends_only: true });
    assert.equal(created.statusCode, 201);
    const id = created.json().id as string;
    assert.equal(created.json().friends_only, true);
    assert.equal(announced.length, 1);
    assert.equal(announced[0]!.friendsOnly, true);
    assert.deepEqual([...announced[0]!.onlyTo!].sort(), ['ana', 'beto']);

    const list = (await app.inject({ method: 'GET', url: '/lobbies' })).json();
    assert.equal(list.lobbies.find((l: { id: string }) => l.id === id).friends_only, true);
    assert.equal((await app.inject({ method: 'GET', url: `/lobbies/${id}` })).json().friends_only, true);

    const join = (me: string) => post(`/lobbies/${id}/join`, me, { mod_combined_hash: 'h1' });
    const stranger = await join('caro');
    assert.equal(stranger.statusCode, 403);
    assert.equal(stranger.json().code, 'friends_only');
    assert.equal((await join('ana')).statusCode, 200, 'host');
    assert.equal((await join('beto')).statusCode, 200, 'friend');
    rememberHostInvite(id, 'caro', Date.now());
    assert.equal((await join('caro')).statusCode, 200, 'invited');
    assert.equal((await join('dani')).json().code, 'friends_only', 'still a stranger');

    // An ordinary room: everybody is told, and anybody enters.
    const open = await post('/lobbies', 'eva', room);
    assert.equal(open.json().friends_only, false);
    assert.equal(announced[1]!.friendsOnly, false);
    assert.equal(announced[1]!.onlyTo, null);
    assert.equal((await post(`/lobbies/${open.json().id}/join`, 'dani', { mod_combined_hash: 'h1' })).statusCode, 200);
    await app.close();
});

/** The queue seats the host when it opens the room, and both then come in by the same route. */
test('the host enters his own room even when his rival came in first, and it still holds two', async () => {
    const app = appOf(freshDb(), []);
    const post = (url: string, me: string, payload: object) => app.inject({ method: 'POST', url, headers: { 'x-me': me }, payload });
    const created = await post('/lobbies', 'ana', { title: '1v1', mod_id: 'wol', mod_combined_hash: 'h1', max_players: 2 });
    const id = created.json().id as string;
    const join = async (me: string) => (await post(`/lobbies/${id}/join`, me, { mod_combined_hash: 'h1' })).statusCode;
    assert.equal(await join('beto'), 200, 'the rival first');
    assert.equal(await join('ana'), 200, 'the host after him');
    assert.equal(await join('beto'), 200, 'coming back to his own seat');
    assert.equal(await join('caro'), 409, 'a third one');
});
