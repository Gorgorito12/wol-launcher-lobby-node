/**
 * The highlights of any month (design 160) against SQLite in memory, built from the migrations,
 * and their route. Run: `npm test`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify, { type FastifyInstance } from 'fastify';
import { Db } from '../db';
import { KvStore } from '../kv';
import { HttpError } from '../lib/errors';
import type { AppContext } from '../context';
import { computeHighlights, isAskableMonth, monthBounds, monthOf, monthTotals, previousMonth, type HighlightRow, type Highlights } from './highlights';
import { invalidateMatchStatsCaches, registerStatsRest } from './rest';

const H = 60 * 60 * 1000;
const now = Date.now();
const current = monthOf(now);
const before = previousMonth(current);
const old = previousMonth(previousMonth(before));

const sqlite = (ms: number) => new Date(ms).toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');

function row(match: string, user: string, atMs: number): HighlightRow {
    return {
        user_id: user, display_name: user, avatar_url: null, mode: 'default', atMs, result: 1,
        rating_before: 1500, rating_after: 1510, ordinal: 20, match_id: match,
    };
}

function play(db: Db, id: string, atMs: number, rated = 1): void {
    db.raw().prepare(`INSERT INTO matches (id, host_user_id, mod_id, mod_combined_hash, started_at, ended_at, duration_seconds, rated, created_at)
        VALUES (?, 'ana', 'wol', 'h', ?, ?, 1200, ?, ?)`).run(id, sqlite(atMs), sqlite(atMs), rated, sqlite(atMs));
    db.raw().prepare(`INSERT INTO match_participants (match_id, user_id, team, civ, result, rating_before, rating_after)
        VALUES (?, 'ana', 1, 'British', 1, 1500, 1510), (?, 'luis', 2, 'Danes', 0, 1500, 1490)`).run(id, id);
}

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
    invalidateMatchStatsCaches();
    registerStatsRest(app, { db, kv, config: { devAuthBypass: false } } as unknown as AppContext);
    return { app, db };
}

test('a month can be asked for once it has begun, and only when it is well written', () => {
    const at = Date.UTC(2026, 11, 25, 12);
    for (const good of ['2026-12', '2026-11', '2025-01']) assert.equal(isAskableMonth(good, at), true, good);
    for (const bad of ['2027-01', '2026-13', '2026-00', '2026-1', '', 'diciembre', '2026-12-01', '2026-12\n', ' 2026-12']) {
        assert.equal(isAskableMonth(bad, at), false, JSON.stringify(bad));
    }
    // The month starts on the 1st at 06:00 UTC, so January is not there yet at 05:00.
    assert.equal(isAskableMonth('2027-01', Date.UTC(2027, 0, 1, 5)), false);
    assert.equal(isAskableMonth('2027-01', Date.UTC(2027, 0, 1, 7)), true);
});

test('THE ONE THAT MATTERS: the calendar and the page of a month say the same number', () => {
    const edge = monthBounds('2026-10').startMs;
    const rows = [
        row('a', 'ana', edge - H), row('a', 'luis', edge - H), // still September
        row('b', 'ana', edge), row('b', 'luis', edge), row('c', 'ana', edge + H), row('c', 'luis', edge + H),
        row('d', 'ana', monthBounds('2026-12').startMs + H),
    ];
    const months = monthTotals(rows);
    assert.deepEqual(months, [
        { month: '2026-09', total_rated: 1 }, { month: '2026-10', total_rated: 2 }, { month: '2026-12', total_rated: 1 },
    ]);
    for (const m of months) {
        assert.equal(computeHighlights(rows, monthBounds(m.month), now).total_rated, m.total_rated, m.month);
    }
    assert.deepEqual(monthTotals([]), []);
});

test('the route answers the two months of always, plus the list of the ones that can be chosen', async () => {
    const { app, db } = appOf();
    play(db, 'm1', monthBounds(old).startMs + H);
    play(db, 'm2', monthBounds(old).startMs + 2 * H);
    play(db, 'm3', monthBounds(before).startMs + H);
    play(db, 'unrated', monthBounds(before).startMs + 2 * H, 0);

    const res = await app.inject({ url: '/stats/highlights' });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { current: Highlights; previous: Highlights; months: unknown };
    assert.equal(body.current.month, current);
    assert.equal(body.current.so_far, true);
    assert.equal(body.previous.month, before);
    assert.equal(body.previous.total_rated, 1);
    assert.deepEqual(body.months, [{ month: old, total_rated: 2 }, { month: before, total_rated: 1 }]);

    const one = await app.inject({ url: `/stats/highlights?month=${old}` });
    assert.equal(one.statusCode, 200);
    const asked = one.json() as { month: Highlights };
    assert.equal(asked.month.month, old);
    assert.equal(asked.month.total_rated, 2);
    assert.equal(asked.month.so_far, false);
    assert.equal(asked.month.most_wins?.user_id, 'ana');

    // A month nobody played is an answer, not an error.
    const quiet = await app.inject({ url: '/stats/highlights?month=2020-01' });
    assert.equal(quiet.statusCode, 200);
    assert.equal((quiet.json() as { month: Highlights }).month.total_rated, 0);
    await app.close();
});

test('a month badly written, still to come, or sent twice is refused', async () => {
    const { app } = appOf();
    for (const q of ['month=2026-13', 'month=2999-01', 'month=', 'month=ayer', `month=${before}&month=${old}`]) {
        const res = await app.inject({ url: `/stats/highlights?${q}` });
        assert.equal(res.statusCode, 400, q);
        assert.equal((res.json() as { error: { code: string } }).error.code, 'bad_month', q);
    }
    await app.close();
});
