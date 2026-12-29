/**
 * What the launcher's links need from the stored matches (design 168): the list by map, the match
 * behind a bracket's tie, and the rules a match was played with. SQLite in memory. Run: `npm test`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify, { type FastifyInstance } from 'fastify';
import { Db } from '../db';
import { KvStore } from '../kv';
import { HttpError } from '../lib/errors';
import type { AppContext } from '../context';
import { insertTournament } from '../tournaments/store';
import { registerTournamentsRest } from '../tournaments/rest';
import { BROWSE_FILTERS, parseBrowseQuery, registerMatchesBrowse } from './browse';
import { registerMatchesRest } from './rest';

function appOf(): { app: FastifyInstance; db: Db } {
    const db = new Db(':memory:');
    db.migrate('migrations');
    for (const id of ['ana', 'luis']) {
        db.raw().prepare('INSERT INTO users (id, discord_id, discord_username, display_name) VALUES (?, ?, ?, ?)').run(id, `dc-${id}`, id, id);
    }
    const kv = new KvStore(db);
    kv.init();
    const app = Fastify();
    app.setErrorHandler((err, _req, reply) => {
        const e = err as unknown as HttpError;
        void reply.status(e.status ?? 500).send({ error: { code: e.code, message: e.message } });
    });
    const ctx = { db, kv, config: { devAuthBypass: false, rankedModIds: ['*'] } } as unknown as AppContext;
    registerMatchesBrowse(app, ctx);
    registerMatchesRest(app, ctx);
    registerTournamentsRest(app, ctx);
    return { app, db };
}

function play(db: Db, id: string, map: string | null, civ = 'British', lobbyId: string | null = null): void {
    db.raw().prepare(`INSERT INTO matches (id, lobby_id, host_user_id, mod_id, mod_combined_hash, map_name, started_at, ended_at, duration_seconds, rated)
        VALUES (?, ?, 'ana', 'wol', 'h', ?, datetime('now'), datetime('now'), 1200, 1)`).run(id, lobbyId, map);
    db.raw().prepare(`INSERT INTO match_participants (match_id, user_id, team, civ, result) VALUES (?, 'ana', 1, ?, 1), (?, 'luis', 2, 'Danes', 0)`).run(id, civ, id);
}

test('THE ONE THAT MATTERS: a map is found however it is written, and the total agrees', async () => {
    const { app, db } = appOf();
    play(db, 'm1', 'ESOC_Florida');
    play(db, 'm2', 'ESOC Florida', 'Danes');
    play(db, 'm3', 'esoc_florida');
    play(db, 'm4', 'ESOC_Florida_Large');
    play(db, 'm5', null);
    const ask = async (q: string) => {
        const r = await app.inject({ method: 'GET', url: `/matches?${q}` });
        assert.equal(r.statusCode, 200, r.body);
        return r.json() as { items: { id: string }[]; total: number; filters: string[] };
    };
    for (const name of ['ESOC%20Florida', 'ESOC_Florida', 'esoc%20FLORIDA']) {
        const page = await ask(`map=${name}`);
        assert.deepEqual(page.items.map((m) => m.id).sort(), ['m1', 'm2', 'm3'], name);
        assert.equal(page.total, 3);
        assert.ok(page.filters.includes('map'));
    }
    const both = await ask('map=ESOC%20Florida&civ=British');
    assert.deepEqual(both.items.map((m) => m.id).sort(), ['m1', 'm3']);
    assert.equal(both.total, 2);
    assert.equal((await ask('map=%20%20')).total, 5, 'an empty map is no filter');
    assert.equal((await ask("map=x'%20OR%201=1")).total, 0);
});

test('the map is read like the other names: trimmed, cut, and only as text', () => {
    assert.ok((BROWSE_FILTERS as readonly string[]).includes('map'));
    assert.equal(parseBrowseQuery({ map: ' ESOC Florida ' }).map, 'ESOC Florida');
    assert.equal(parseBrowseQuery({ map: 'x'.repeat(200) }).map?.length, 64);
    assert.equal(parseBrowseQuery({ map: ['a', 'b'] }).map, null);
    assert.equal(parseBrowseQuery({}).map, null);
});

test('a tie that was played says which match decided it, and one that was not says null', async () => {
    const { app, db } = appOf();
    await insertTournament(db, {
        id: 't1', name: 'Copa', modId: 'wol', ownerUserId: 'ana', format: '1v1',
        teamSource: 'solo', entryMode: 'open', capacity: 8, visibility: 'public', inviteCode: null,
    } as Parameters<typeof insertTournament>[1]);
    play(db, 'm1', 'ESOC_Florida');
    const raw = db.raw();
    for (const id of ['ana', 'luis']) {
        raw.prepare(`INSERT INTO tournament_entrants (id, tournament_id, kind, display_name, captain_user_id, status)
                     VALUES (?, 't1', 'solo', ?, ?, 'confirmed')`).run(`e-${id}`, id, id);
    }
    raw.prepare(`INSERT INTO tournament_matches (id, tournament_id, round, position, entrant1_id, entrant2_id, winner_entrant_id, status, outcome, match_id)
                 VALUES ('s1', 't1', 1, 0, 'e-ana', 'e-luis', 'e-ana', 'done', 'played', 'm1')`).run();
    raw.prepare(`INSERT INTO tournament_matches (id, tournament_id, round, position, entrant1_id, status, outcome, winner_entrant_id)
                 VALUES ('s2', 't1', 1, 1, 'e-ana', 'done', 'walkover', 'e-ana')`).run();
    const r = await app.inject({ method: 'GET', url: '/tournaments/t1' });
    assert.equal(r.statusCode, 200, r.body);
    const ties = (r.json() as { matches: { id: string; match_id: string | null }[] }).matches;
    assert.equal(ties.find((m) => m.id === 's1')!.match_id, 'm1');
    assert.equal(ties.find((m) => m.id === 's2')!.match_id, null);
});

test('a match in the history says the rules its room had, and nothing when the room is gone', async () => {
    const { app, db } = appOf();
    db.raw().prepare(`INSERT INTO lobbies (id, host_user_id, title, mod_id, mod_combined_hash, status, max_players, competitive, game_rules)
                      VALUES ('L', 'ana', 'Sala', 'wol', 'h', 'closed', 2, 0, 5)`).run();
    play(db, 'm1', 'ESOC_Florida', 'British', 'L');
    play(db, 'm2', 'ESOC_Florida');
    const r = await app.inject({ method: 'GET', url: '/matches/history/ana' });
    assert.equal(r.statusCode, 200, r.body);
    const rows = (r.json() as { matches: { id: string; game_rules: number | null }[] }).matches;
    assert.equal(rows.find((m) => m.id === 'm1')!.game_rules, 5);
    assert.equal(rows.find((m) => m.id === 'm2')!.game_rules, null);
});
