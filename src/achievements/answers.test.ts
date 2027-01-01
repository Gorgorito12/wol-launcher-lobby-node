/**
 * What each launcher is told about the medals since the general list (design 169): the answer of the
 * route, the notice of a new medal and what is marked as shown. Run: `npm test`.
 *
 * <p>Two launchers read the same rows. The one that knows the general list says so, in the address and in
 * its hello; an installed one says nothing new, and what is pinned here is that it goes on being sent
 * what it understands.</p>
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, copyFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { Db } from '../db';
import { KvStore } from '../kv';
import type { AppContext } from '../context';
import { cmdAchievementsRevoke, cmdMigrationsTry } from '../../scripts/adminAchievements';
import { GENERAL_KEY } from './catalog';
import { evaluateAndPush, type AchievementUnlockedFrame } from './hooks';
import { buildPayload, type AchievementsPayload } from './payload';
import { registerAchievementsRest } from './rest';
import { ACHIEVEMENTS_MIGRATION, evaluateAndAward, listEarned, markSeen, medalMatches, resetAchievementsEpochForTests } from './store';

function freshDb(migrations = 'migrations'): Db {
    resetAchievementsEpochForTests();
    const db = new Db(':memory:');
    db.migrate(migrations);
    for (const id of ['me', 'rival']) {
        db.raw().prepare('INSERT INTO users (id, discord_id, discord_username, display_name) VALUES (?, ?, ?, ?)').run(id, `dc-${id}`, id, id);
    }
    return db;
}

let seq = 0;
/** `n` casual matches of `mod` that ended without a winner, each a minute after the last: what they earn is news. */
function play(db: Db, mod: string, n = 1): void {
    for (let i = 0; i < n; i++) {
        seq += 1;
        const raw = db.raw();
        raw.prepare(
            `INSERT INTO lobbies (id, host_user_id, created_by, title, mod_id, mod_combined_hash, max_players, status, roster_at_start)
             VALUES (?, 'rival', 'rival', 'Room', ?, 'h', 2, 'closed', '["me","rival"]')`,
        ).run(`l${seq}`, mod);
        raw.prepare(
            `INSERT INTO matches (id, lobby_id, host_user_id, mod_id, mod_combined_hash, started_at, ended_at, duration_seconds,
                                  rated, unrated_reason, created_at)
             VALUES (?, ?, 'rival', ?, 'h', datetime('now'), datetime('now'), 1500, 0, 'not_competitive', datetime('now', ?))`,
        ).run(`m${seq}`, `l${seq}`, mod, `+${seq} minutes`);
        raw.prepare(`INSERT INTO match_participants (match_id, user_id, team, result) VALUES (?, 'me', 0, 0.5), (?, 'rival', 0, 0.5)`)
            .run(`m${seq}`, `m${seq}`);
    }
}

function store(db: Db, mod: string, id: string, at: string, seen = false): void {
    db.raw().prepare(
        `INSERT INTO player_achievements (user_id, mod_key, achievement_id, tier, earned_at, seen_at) VALUES ('me', ?, ?, 0, ?, ?)`,
    ).run(mod, id, at, seen ? at : null);
}

const rowsOf = (db: Db) => db.raw().prepare('SELECT * FROM player_achievements ORDER BY mod_key, achievement_id').all();

/** The route, read by `viewer`. */
function reader(db: Db, viewer = 'me') {
    const kv = new KvStore(db);
    kv.init();
    const app = Fastify();
    app.addHook('preHandler', async (req) => { req.authenticated = true; req.userId = viewer; });
    registerAchievementsRest(app, { db, kv, config: { devAuthBypass: false } } as unknown as AppContext);
    return async (query: string): Promise<AchievementsPayload> => {
        const r = await app.inject({ method: 'GET', url: `/users/me/achievements${query}` });
        assert.equal(r.statusCode, 200);
        return r.json() as AchievementsPayload;
    };
}

const wonIn = (p: AchievementsPayload) => p.groups!.flatMap((g) => g.items.filter((i) => i.earned_at).map((i) => i.id));

test('with general=1: the general list by default, and a mod is only its own', async () => {
    const db = freshDb();
    play(db, 'aoe3-tad');
    play(db, 'wol', 2);
    const read = reader(db);

    const general = await read('?general=1');
    assert.equal(general.mod, GENERAL_KEY);
    assert.deepEqual([general.earned, general.total], [1, 67]);
    assert.deepEqual(wonIn(general), ['baptism_of_fire']);
    assert.deepEqual(general.mods!.map((m) => `${m.mod} ${m.earned}/${m.total}`), ['* 1/67', 'wol 1/39', 'aoe3-tad 1/21']);
    assert.deepEqual(general.unseen!.map((u) => `${u.mod} ${u.id}`).sort(), ['* baptism_of_fire', 'aoe3-tad mod_first', 'wol mod_first']);

    const tad = await read('?general=1&mod=aoe3-tad');
    assert.deepEqual([tad.mod, tad.earned, tad.total], ['aoe3-tad', 1, 21]);
    assert.equal(tad.groups![0]!.id, 'this_mod');
    assert.deepEqual(wonIn(tad), ['mod_first']);
    assert.equal(tad.groups![0]!.items[1]!.value, 1, 'House Regular, 1 of 25');
});

test('each list says when its last medal was won, and one without any says nothing', async () => {
    const db = freshDb();
    play(db, 'wol');
    db.raw().prepare(`DELETE FROM player_achievements`).run();
    store(db, GENERAL_KEY, 'veteran', '2026-11-02 10:00:00', true);
    store(db, GENERAL_KEY, 'baptism_of_fire', '2026-11-01 10:00:00', true);
    // Won in the mod before the general list, and no medal of this one: it must not date it.
    store(db, 'wol', 'veteran', '2026-12-20 10:00:00', true);
    const p = await reader(db, 'rival')('?general=1');
    assert.deepEqual(p.mods, [
        { mod: GENERAL_KEY, earned: 2, total: 67, latest_at: '2026-11-02T10:00:00Z' },
        { mod: 'wol', earned: 0, total: 39 },
    ]);
    assert.equal(p.unseen, undefined, 'to somebody else');
});

test('without general: the mod he plays most, its list of always, and nothing of the new ones', async () => {
    const db = freshDb();
    play(db, 'wol', 2);
    play(db, 'aoe3-tad');
    const p = await reader(db)('');
    assert.deepEqual([p.mod, p.earned, p.total], ['wol', 1, 101]);
    assert.deepEqual(wonIn(p), ['baptism_of_fire']);
    assert.deepEqual(p.mods!, [{ mod: 'wol', earned: 1, total: 101 }, { mod: 'aoe3-tad', earned: 0, total: 61 }]);
    assert.deepEqual(p.unseen!.map((u) => `${u.mod} ${u.id}`), ['wol baptism_of_fire']);
    assert.deepEqual(p.latest!.map((l) => l.id), ['baptism_of_fire']);
    // A general medal's progress is the general one: the three matches, not the two of this mod.
    const veteran = p.groups!.flatMap((g) => g.items).find((i) => i.id === 'veteran')!;
    assert.deepEqual([veteran.value, veteran.goal], [3, 100]);
});

test('a general medal no list of his mods had is not shown to an older launcher, and waits unseen', async () => {
    const db = freshDb();
    play(db, 'aoe3-tad'); // TAD never had Baptism of Fire.
    const p = await reader(db)('');
    assert.deepEqual([p.earned, p.unseen!.length], [0, 0]);
    assert.ok((await listEarned(db, 'me')).every((r) => r.seen_at === null));
});

/** Every migration before the general medals, in a folder of its own. */
function before(t: { after: (fn: () => void) => void }): string {
    const dir = mkdtempSync(join(tmpdir(), 'wol-medals-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(dir, { recursive: true });
    for (const f of readdirSync('migrations')) if (f < ACHIEVEMENTS_MIGRATION) copyFileSync(join('migrations', f), join(dir, f));
    return dir;
}

test('THE_ONE_THAT_MATTERS: an installed launcher sees the same medals, dates and totals after the migration', async (t) => {
    const db = freshDb(before(t));
    store(db, 'wol', 'baptism_of_fire', '2026-11-20 10:00:00', true);
    store(db, 'wol', 'veteran', '2026-12-10 10:00:00', true);
    store(db, 'wol', 'war_pacific', '2026-12-11 10:00:00', true);
    store(db, 'wol', 'conqueror', '2026-12-12 10:00:00', true);
    store(db, 'aoe3-tad', 'conqueror', '2026-12-01 10:00:00', true);
    store(db, 'aoe3-tad', 'mirror', '2026-12-02 10:00:00', true);
    const was = rowsOf(db);
    db.migrate('migrations');
    for (const row of was) assert.ok(rowsOf(db).some((r) => JSON.stringify(r) === JSON.stringify(row)));

    const read = reader(db, 'rival');
    const dates = (p: AchievementsPayload) => Object.fromEntries(p.groups!.flatMap((g) => g.items.filter((i) => i.earned_at).map((i) => [i.id, i.earned_at])));
    const wol = await read('?mod=wol');
    assert.deepEqual(dates(wol), {
        baptism_of_fire: '2026-11-20T10:00:00Z', veteran: '2026-12-10T10:00:00Z', war_pacific: '2026-12-11T10:00:00Z',
        conqueror: '2026-12-12T10:00:00Z',
    });
    assert.deepEqual([wol.earned, wol.total], [4, 101]);
    const tad = await read('?mod=aoe3-tad');
    assert.deepEqual(dates(tad), { conqueror: '2026-12-01T10:00:00Z', mirror: '2026-12-02T10:00:00Z' });
    assert.deepEqual([tad.earned, tad.total], [2, 61]);
    assert.ok(!wol.mods!.some((m) => m.mod === GENERAL_KEY));

    // The new launcher: once, with the oldest date.
    const general = await read('?general=1');
    assert.deepEqual(dates(general), {
        baptism_of_fire: '2026-11-20T10:00:00Z', veteran: '2026-12-10T10:00:00Z', conqueror: '2026-12-01T10:00:00Z',
    });
});

/** Runs the evaluation of a new match for a player whose launcher said it speaks these. */
async function told(db: Db, features: string[]): Promise<AchievementUnlockedFrame[]> {
    const sent: AchievementUnlockedFrame[] = [];
    const globalChat = {
        sendToFeature: (user: string, feature: string, frame: AchievementUnlockedFrame) => {
            if (user !== 'me' || !features.includes(feature)) return false;
            sent.push(frame);
            return true;
        },
    };
    await evaluateAndPush({ db, globalChat } as unknown as AppContext, ['me']);
    return sent;
}
const said = (frames: AchievementUnlockedFrame[]) => frames.map((f) => `${f.mod} ${f.earned}/${f.total}: ${f.items.map((i) => i.id).join(',')}`);

test('the notice of a new medal names the general list to a launcher that knows it', async () => {
    const db = freshDb();
    play(db, 'aoe3-tad');
    assert.deepEqual(said(await told(db, ['achievements', 'achievements_general'])), ['* 1/67: baptism_of_fire', 'aoe3-tad 1/21: mod_first']);
});

test('an older launcher is told in the mod he plays most, without the new ones and with its own totals', async () => {
    const db = freshDb();
    play(db, 'wol', 2);
    play(db, 'aoe3-tad');
    assert.deepEqual(said(await told(db, ['achievements'])), ['wol 1/101: baptism_of_fire']);
    // Nothing it knows: nothing is sent, rather than a notice of no medal.
    const roma = freshDb();
    play(roma, 'aoe3-tad');
    assert.deepEqual(await told(roma, ['achievements']), []);
});

test('an older launcher marks a general medal with the id of a mod, and it is seen everywhere', async () => {
    const db = freshDb();
    play(db, 'wol');
    await evaluateAndAward({ db } as unknown as AppContext, 'me');
    store(db, 'improvement-mod', 'baptism_of_fire', '2026-11-20 10:00:00');
    assert.equal(await markSeen(db, 'me', [{ mod: 'wol', id: 'baptism_of_fire', tier: 0 }]), 2);
    const unseen = (await listEarned(db, 'me')).filter((r) => r.seen_at === null).map((r) => `${r.mod_key} ${r.achievement_id}`);
    assert.deepEqual(unseen, ['wol mod_first'], 'the one of a mod waits for its own');
});

/** Runs an operator's command and gives back what it printed. */
async function printed(run: () => Promise<void>): Promise<string> {
    const lines: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => { lines.push(a.join(' ')); };
    try { await run(); } finally { console.log = log; }
    return lines.join('\n');
}

test('taking a general medal back takes it from the mods too, and says when it is asked in the wrong list', async () => {
    const db = freshDb();
    store(db, GENERAL_KEY, 'host', '2026-12-01 10:00:00');
    store(db, 'wol', 'host', '2026-12-01 10:00:00');
    store(db, 'aoe3-tad', 'host', '2026-12-02 10:00:00');
    store(db, 'wol', 'mirror', '2026-12-02 10:00:00');
    store(db, 'aoe3-tad', 'mirror', '2026-12-02 10:00:00');
    const revoke = (apply: boolean, ...positionals: string[]) => printed(() => cmdAchievementsRevoke(
        db, { apply, positionals, flag: () => null, pad: (s) => String(s) }, async (n) => n));

    assert.match(await revoke(true, 'me', 'wol', 'host'), /is not an achievement of 'wol'.*general/);
    assert.match(await revoke(false, 'me', 'general', 'host'), /Would revoke/);
    assert.equal((await listEarned(db, 'me')).length, 5, 'a dry run writes nothing');
    assert.match(await revoke(true, 'me', 'general', 'host'), /Done/);
    assert.match(await revoke(true, 'me', 'WoL', 'mirror'), /Done/);
    assert.deepEqual((await listEarned(db, 'me')).map((r) => `${r.mod_key} ${r.achievement_id}`), ['aoe3-tad mirror']);
});

test('migrations:try says how many medals become general, and that none of before changed', async (t) => {
    const db = freshDb(before(t));
    store(db, 'wol', 'veteran', '2026-12-10 10:00:00');
    store(db, 'aoe3-tad', 'veteran', '2026-12-01 10:00:00');
    store(db, 'wol', 'war_pacific', '2026-12-11 10:00:00');
    const attempt = () => printed(() => cmdMigrationsTry(db, 'migrations', (s) => String(s)));
    const said = await attempt();
    assert.match(said, new RegExp(ACHIEVEMENTS_MIGRATION));
    assert.match(said, /player_achievements 3 -> 4 rows/);
    assert.match(said, /General medals: 1, of 1 players/);
    assert.match(said, /Won in more than one mod, now one: 1, of 1 players/);
    assert.match(said, /changed or are missing: 0\n/);
    assert.match(await attempt(), /Nothing to apply/);
});

// ---------------------------------------------------------------- the match a medal was won in (design 169 C)

const medal = (p: AchievementsPayload, id: string) => p.groups!.flatMap((g) => g.items).find((i) => i.id === id)!;

test('a medal says the match it was won in: the map, and against whom', async () => {
    const db = freshDb();
    play(db, 'wol');
    const id = `m${seq}`;
    db.raw().prepare(`UPDATE matches SET map_name = 'ESOC Arizona' WHERE id = ?`).run(id);
    for (const viewer of ['me', 'rival']) {
        const p = await reader(db, viewer)('?general=1');
        assert.deepEqual(medal(p, 'baptism_of_fire').match, { id, map: 'ESOC Arizona', against: ['rival'] });
        assert.equal('match' in medal(p, 'veteran'), false, 'one not won says nothing');
    }
    db.raw().prepare(`UPDATE matches SET map_name = NULL WHERE id = ?`).run(id);
    assert.deepEqual(medal(await reader(db)('?general=1'), 'baptism_of_fire').match, { id, against: ['rival'] });
    // An installed launcher asks for the list it knows, and gets exactly what it did.
    assert.equal(JSON.stringify(await reader(db)('')).includes('"match"'), false);
});

test('without its match, or with it gone, a medal says only when', async () => {
    const db = freshDb();
    play(db, 'wol');
    await reader(db)('?general=1');
    const read = reader(db, 'rival');
    db.raw().prepare('UPDATE player_achievements SET match_id = NULL').run();
    assert.equal('match' in medal(await read('?general=1'), 'baptism_of_fire'), false);
    db.raw().pragma('foreign_keys = OFF');
    db.raw().prepare(`UPDATE player_achievements SET match_id = 'gone'`).run();
    const item = medal(await read('?general=1'), 'baptism_of_fire');
    assert.ok(item.earned_at);
    assert.equal('match' in item, false);
});

test('each rank of a medal by ranks says its own match, and a team match who was on each side', async () => {
    const db = freshDb();
    play(db, 'wol', 2);
    const [one, two] = [`m${seq - 1}`, `m${seq}`];
    const raw = db.raw();
    for (const id of ['val', 'kai', 'tor']) {
        raw.prepare('INSERT INTO users (id, discord_id, discord_username, display_name) VALUES (?, ?, ?, ?)').run(id, `dc-${id}`, id, id);
    }
    raw.prepare(`DELETE FROM match_participants WHERE match_id = ? AND user_id = 'rival'`).run(two);
    const add = raw.prepare('INSERT INTO match_participants (match_id, user_id, team, result) VALUES (?, ?, ?, 0)');
    add.run(two, 'val', 0); add.run(two, 'tor', 1); add.run(two, 'kai', 1);
    const tier = raw.prepare(`INSERT INTO player_achievements (user_id, mod_key, achievement_id, tier, earned_at, match_id) VALUES ('me', ?, 'promotion', ?, '2026-12-01 10:00:00', ?)`);
    tier.run(GENERAL_KEY, 1, one); tier.run(GENERAL_KEY, 2, two);
    const read = reader(db, 'rival');
    const tiers = medal(await read('?general=1'), 'promotion').tiers!;
    assert.deepEqual(tiers[0]!.match, { id: one, against: ['rival'] });
    assert.deepEqual(tiers[1]!.match, { id: two, with: ['val'], against: ['kai', 'tor'] });
    assert.equal('match' in tiers[2]!, false);
    // Sides nobody stored are not guessed.
    raw.prepare('UPDATE match_participants SET team = 0 WHERE match_id = ?').run(two);
    assert.deepEqual(medal(await read('?general=1'), 'promotion').tiers![1]!.match, { id: two });
});

test('a private rating hides the matches with the medals', async () => {
    const db = freshDb();
    play(db, 'wol');
    await evaluateAndAward({ db, kv: new KvStore(db) } as unknown as AppContext, 'me').catch(() => undefined);
    const hidden = buildPayload({
        modKey: GENERAL_KEY, mods: [], progress: undefined, earned: await listEarned(db, 'me'), self: false, ratingPrivate: true,
        matches: await medalMatches(db, 'me', await listEarned(db, 'me')),
    });
    assert.deepEqual(Object.keys(hidden).sort(), ['hidden', 'mod', 'total']);
});
