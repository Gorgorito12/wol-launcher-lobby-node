/**
 * The general medals (design 169): held once for every mod, each mod with its own. What is pinned
 * here is what must not go wrong: nobody loses one, two mods add up, and an installed launcher is
 * sent what it was always sent.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { Db } from '../db';
import type { AppContext } from '../context';
import { allOf, catalogFor, collectorGoal, GENERAL_KEY, medalCount, PROMOTION_TIERS } from './catalog';
import { evaluateAndAward, listEarned, loadEvalInput, resetAchievementsEpochForTests } from './store';
import { modsOf } from './evaluate';
import { buildLegacyPayload, buildPayload } from './payload';
const MIG = '0042_general_achievements.sql';
let seq = 0;
function db0(): Db {
    resetAchievementsEpochForTests();
    const db = new Db(':memory:');
    db.migrate('migrations');
    for (const id of ['me', 'r', 'z'])
        db.raw()
            .prepare(`INSERT INTO users (id, discord_id, discord_username, display_name) VALUES (?,?,?,?)`)
            .run(id, 'd' + id, id, id);
    return db;
}
function play(db: Db, mod: string, n: number, result = 0, step = 1): void {
    for (let i = 0; i < n; i++) {
        seq++;
        const raw = db.raw();
        raw.prepare(
            `INSERT INTO lobbies (id, host_user_id, created_by, title, mod_id, mod_combined_hash, max_players, status, roster_at_start) VALUES (?, 'r', 'r', 'R', ?, 'h', 2, 'closed', ?)`,
        ).run('L' + seq, mod, JSON.stringify(['me', 'r']));
        raw.prepare(
            `INSERT INTO matches (id, lobby_id, host_user_id, mod_id, mod_combined_hash, started_at, ended_at, duration_seconds, rated, unrated_reason, created_at) VALUES (?, ?, 'r', ?, 'h', datetime('now'), datetime('now'), 1500, 0, 'not_competitive', datetime('now', ?))`,
        ).run('M' + seq, 'L' + seq, mod, `-${(n - i) * step} days`);
        raw.prepare(
            `INSERT INTO match_participants (match_id, user_id, team, civ, result) VALUES (?, 'me', 0, NULL, ?), (?, 'r', 0, NULL, ?)`,
        ).run('M' + seq, result, 'M' + seq, 1 - result);
    }
}
const ctx = (db: Db) => ({ db }) as unknown as AppContext;
const row = (db: Db, mod: string, id: string, at: string, o: { seen?: string; revoked?: string; tier?: number } = {}) =>
    db
        .raw()
        .prepare(
            `INSERT INTO player_achievements (user_id, mod_key, achievement_id, tier, earned_at, seen_at, revoked_at) VALUES ('me',?,?,?,?,?,?)`,
        )
        .run(mod, id, o.tier ?? 0, at, o.seen ?? null, o.revoked ?? null);
const again = (db: Db) => db.raw().exec(readFileSync('migrations/' + MIG, 'utf8'));
const get = (db: Db, mod: string, id: string, tier = 0) =>
    db
        .raw()
        .prepare(`SELECT * FROM player_achievements WHERE user_id='me' AND mod_key=? AND achievement_id=? AND tier=?`)
        .get(mod, id, tier) as Record<string, string | null> | undefined;

test('67 general, 39 of Wars of Liberty, 21 of TAD, 9 of any other', () => {
    assert.deepEqual([GENERAL_KEY, 'wol', 'aoe3-tad', 'improvement-mod'].map(medalCount), [67, 39, 21, 9]);
    assert.deepEqual(
        catalogFor(GENERAL_KEY).map((g) => `${g.id}:${g.items.length}`),
        [
            'first_steps:8',
            'streaks_ranking:10',
            'competitive_1v1:7',
            'competitive_teams:8',
            'formats:7',
            'community:13',
            'feats:10',
        ],
    );
    assert.equal(collectorGoal(GENERAL_KEY), 50);
    for (const m of ['wol', 'aoe3-tad', 'x'])
        for (const d of allOf(m)) assert.ok(!allOf(GENERAL_KEY).some((x) => x.id === d.id), d.id);
});
test('the migration lists exactly the general medals', () => {
    const sql = readFileSync('migrations/' + MIG, 'utf8');
    const ids = [...sql.slice(sql.indexOf('IN ('), sql.indexOf('INSERT')).matchAll(/'([a-z0-9_]+)'/g)].map((m) => m[1]).sort();
    assert.deepEqual(
        ids,
        allOf(GENERAL_KEY)
            .map((d) => d.id)
            .sort(),
    );
});
test('two mods add up, and each mod keeps its own', async () => {
    const db = db0();
    play(db, 'wol', 60);
    play(db, 'aoe3-tad', 40);
    await evaluateAndAward(ctx(db), 'me');
    assert.ok(get(db, '*', 'veteran'));
    assert.ok(!get(db, 'wol', 'veteran'));
    assert.ok(get(db, 'wol', 'mod_regular') && get(db, 'aoe3-tad', 'mod_regular'));
    assert.ok(!get(db, 'wol', 'mod_soul'));
});
test('one casual match of TAD without a winner: Baptism of Fire and Newcomer', async () => {
    const db = db0();
    play(db, 'aoe3-tad', 1, 0.5);
    const r = await evaluateAndAward(ctx(db), 'me');
    assert.deepEqual(r.awarded.map((a) => a.modKey + ' ' + a.id).sort(), ['* baptism_of_fire', 'aoe3-tad mod_first']);
});
test('the same medal in two mods becomes one, with the oldest date; nothing is deleted', () => {
    const db = db0();
    row(db, 'wol', 'veteran', '2026-12-10 10:00:00', { seen: '2026-12-10 10:01:00' });
    row(db, 'aoe3-tad', 'veteran', '2026-11-30 10:00:00');
    row(db, 'wol', 'promotion', '2026-12-01 00:00:00', { tier: 1 });
    row(db, 'wol', 'war_pacific', '2026-12-02 00:00:00');
    again(db);
    assert.equal(get(db, '*', 'veteran')!.earned_at, '2026-11-30 10:00:00');
    assert.ok(get(db, '*', 'veteran')!.seen_at, 'seen in one mod is seen');
    assert.ok(get(db, '*', 'promotion', 1));
    assert.ok(!get(db, '*', 'war_pacific'));
    assert.ok(get(db, 'wol', 'veteran') && get(db, 'aoe3-tad', 'veteran'));
    again(db);
});
test('a revoked medal stays revoked, unless another mod still holds it', () => {
    const db = db0();
    row(db, 'wol', 'host', '2026-12-01 00:00:00', { revoked: '2026-12-05 00:00:00' });
    row(db, 'wol', 'diplomat', '2026-12-01 00:00:00', { revoked: '2026-12-05 00:00:00' });
    row(db, 'x', 'diplomat', '2026-12-03 00:00:00');
    again(db);
    assert.ok(get(db, '*', 'host')!.revoked_at);
    assert.equal(get(db, '*', 'diplomat')!.revoked_at, null);
});
test('a room that names its mod "*" cannot reach the general list', async () => {
    const db = db0();
    play(db, '*', 1);
    const i = await loadEvalInput(db, 'me', Date.now());
    assert.deepEqual(modsOf(i), []);
    assert.equal((await evaluateAndAward(ctx(db), 'me')).awarded.length, 0);
});
test('an installed launcher sees what it saw, and a new general medal once', async () => {
    const db = db0();
    play(db, 'wol', 60);
    play(db, 'aoe3-tad', 40);
    row(db, 'wol', 'baptism_of_fire', '2026-11-01 00:00:00');
    row(db, 'aoe3-tad', 'first_blood', '2026-11-02 00:00:00');
    again(db);
    const { progress } = await evaluateAndAward(ctx(db), 'me');
    const earned = await listEarned(db, 'me');
    const mods = modsOf(await loadEvalInput(db, 'me', Date.now()));
    const L = (modKey: string) => buildLegacyPayload({ modKey, mods, progress, earned, self: true, ratingPrivate: false });
    const w = L('wol'),
        t = L('aoe3-tad');
    assert.deepEqual([w.total, t.total], [101, 61]);
    const won = (p: typeof w) => p.groups!.flatMap((g) => g.items.filter((i) => i.earned_at).map((i) => i.id));
    assert.ok(won(w).includes('veteran') && !won(t).includes('veteran'));
    assert.ok(!won(w).includes('first_blood'));
    assert.ok(won(t).includes('first_blood'));
    const n = buildPayload({
        modKey: '*',
        mods: ['*', ...mods],
        progress: progress.get('*'),
        earned,
        self: true,
        ratingPrivate: false,
    });
    assert.equal(
        n.mods!.reduce((a, m) => a + m.earned, 0),
        n.mods!.length && earned.filter((r) => allOf(r.mod_key).some((d) => d.id === r.achievement_id)).length,
    );
});
