/**
 * The profile's cover (design 140) against SQLite in memory, built from the migrations, and its
 * route. Run: `npm test`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Fastify, { type FastifyInstance } from 'fastify';
import { Db } from '../db';
import { KvStore } from '../kv';
import { HttpError } from '../lib/errors';
import type { AppContext } from '../context';
import { parseProfileCover, profileCover, warIds } from './profileCover';
import { registerUsersRest } from './rest';

function freshDb(): Db {
    const db = new Db(':memory:');
    db.migrate('migrations');
    db.raw().prepare('INSERT INTO users (id, discord_id, discord_username, display_name) VALUES (?, ?, ?, ?)')
        .run('ana', 'dc-ana', 'ana', 'ANA');
    return db;
}

function win(db: Db, id: string, at: string, mod = 'wol'): void {
    db.raw().prepare('INSERT INTO player_achievements (user_id, mod_key, achievement_id, tier, earned_at) VALUES (?, ?, ?, 0, ?)')
        .run('ana', mod, id, at);
}

function appOf(db: Db): FastifyInstance {
    const kv = new KvStore(db);
    kv.init();
    const app = Fastify();
    app.setErrorHandler((err, _req, reply) => {
        const e = err as unknown as HttpError;
        void reply.status(e.status ?? 500).send({ error: { code: e.code, message: e.message } });
    });
    app.addHook('preHandler', async (req) => { req.authenticated = true; req.userId = 'ana'; });
    registerUsersRest(app, { db, kv, config: { devAuthBypass: false } } as unknown as AppContext);
    return app;
}

test('a cover is a war of the catalogue, or auto', () => {
    assert.equal(parseProfileCover('auto'), 'auto');
    assert.equal(parseProfileCover('war_pacific'), 'war_pacific');
    // 'war_chiefs' is a medal, but not of a war: it has no painting.
    for (const bad of ['war_chiefs', 'war_nothing', 'first_blood', '', null, undefined, 1, {}]) {
        assert.equal(parseProfileCover(bad), null, `accepted ${JSON.stringify(bad)}`);
    }
    assert.equal(warIds().length, 16);
});

test('every existing player reads as auto, never NULL', () => {
    assert.match(readFileSync('migrations/0039_profile_cover.sql', 'utf8'),
        /ADD COLUMN profile_cover TEXT NOT NULL DEFAULT 'auto'/);
});

test('auto wears the latest war won, and nothing before the first one', async () => {
    const db = freshDb();
    assert.deepEqual(await profileCover(db, 'ana'), { chosen: 'auto', shown: null, won: [] });
    win(db, 'war_pacific', '2026-10-01T00:00:00Z');
    win(db, 'war_crimean', '2026-11-01T00:00:00Z');
    win(db, 'first_blood', '2026-12-01T00:00:00Z');
    win(db, 'war_opium', '2026-12-01T00:00:00Z', 'another-mod');
    assert.deepEqual(await profileCover(db, 'ana'),
        { chosen: 'auto', shown: 'war_crimean', won: ['war_crimean', 'war_pacific'] });
    assert.equal(await profileCover(db, 'nobody'), null);
});

test('THE ONE THAT MATTERS: only a war the player won can be worn', async () => {
    const db = freshDb();
    win(db, 'war_pacific', '2026-10-01T00:00:00Z');
    win(db, 'war_crimean', '2026-11-01T00:00:00Z');
    const app = appOf(db);
    const send = (cover: unknown) => app.inject({ method: 'POST', url: '/me/profile-cover', payload: { profile_cover: cover } });

    const locked = await send('war_opium');
    assert.equal(locked.statusCode, 409);
    assert.equal(locked.json().error.code, 'profile_cover_locked');
    assert.equal((await send('war_chiefs')).statusCode, 400);
    assert.equal((await profileCover(db, 'ana'))?.shown, 'war_crimean');

    const ok = await send('war_pacific');
    assert.equal(ok.statusCode, 200);
    assert.deepEqual(ok.json(), { profile_cover: 'war_pacific', profile_cover_shown: 'war_pacific' });
    assert.equal((await profileCover(db, 'ana'))?.shown, 'war_pacific');

    // Back to the latest one.
    assert.deepEqual((await send('auto')).json(), { profile_cover: 'auto', profile_cover_shown: 'war_crimean' });
});

test('a medal taken back takes its cover with it', async () => {
    const db = freshDb();
    win(db, 'war_pacific', '2026-10-01T00:00:00Z');
    win(db, 'war_crimean', '2026-11-01T00:00:00Z');
    db.raw().prepare("UPDATE users SET profile_cover = 'war_pacific' WHERE id = 'ana'").run();
    db.raw().prepare("UPDATE player_achievements SET revoked_at = datetime('now') WHERE achievement_id = 'war_pacific'").run();
    assert.deepEqual(await profileCover(db, 'ana'), { chosen: 'auto', shown: 'war_crimean', won: ['war_crimean'] });
});

test('the standing carries the cover, and a private rating keeps it from everybody else', () => {
    // A cover says which medal its owner holds, and a private rating hides his medals.
    const src = readFileSync('src/matches/rest.ts', 'utf8');
    assert.match(src, /const cover = ownerPrivate && !self \? null : await profileCover\(ctx\.db, userId\)/);
    assert.match(src, /profile_covers_won: self \? cover\?\.won : undefined/);
});
