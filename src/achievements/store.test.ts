/**
 * Achievements against SQLite in memory, built from the migrations. Run: `npm test`.
 *
 * What is pinned here is what the code promises about the TABLE: a medal is written once, never
 * removed by an evaluation (a voided match keeps it), never handed back once revoked, born seen
 * when it predates the feature, and never shown to another player when the rating is private.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db';
import type { AppContext } from '../context';
import {
    awardNew, evaluateAndAward, listEarned, loadEvalInput, markSeen, revoke, resetAchievementsEpochForTests,
} from './store';
import { GENERAL_KEY } from './catalog';
import { evaluate, modsOf } from './evaluate';
import { buildPayload } from './payload';
import { AchievementsBatcher, framesFor } from './hooks';
import { KvStore } from '../kv';
import { monthBounds, monthOf, previousMonth } from '../stats/highlights';
import { GlobalChatRoom } from '../global/GlobalChatRoom';

function freshDb(): Db {
    resetAchievementsEpochForTests();
    const db = new Db(':memory:');
    db.migrate('migrations');
    for (const id of ['me', 'rival', 'third']) {
        db.raw().prepare(
            `INSERT INTO users (id, discord_id, discord_username, display_name) VALUES (?, ?, ?, ?)`,
        ).run(id, `dc-${id}`, id, id);
    }
    return db;
}

let seq = 0;
/** A casual 1v1 of `mod` the player won, `daysAgo` days ago. */
function addMatch(db: Db, p: { mod?: string; result?: number; daysAgo?: number; rival?: string; unrated?: string } = {}): string {
    seq += 1;
    const id = `m${seq}`;
    const lobby = `l${seq}`;
    const raw = db.raw();
    raw.prepare(
        `INSERT INTO lobbies (id, host_user_id, created_by, title, mod_id, mod_combined_hash, max_players, status, roster_at_start)
         VALUES (?, 'me', 'me', 'Room', ?, 'h', 2, 'closed', ?)`,
    ).run(lobby, p.mod ?? 'wol', JSON.stringify(['me', p.rival ?? 'rival']));
    raw.prepare(
        `INSERT INTO matches (id, lobby_id, host_user_id, mod_id, mod_combined_hash, started_at, ended_at,
                              duration_seconds, rated, unrated_reason, created_at, map_name)
         VALUES (?, ?, 'me', ?, 'h', datetime('now'), datetime('now'), 1500, 0, ?,
                 datetime('now', ?), 'amazonia')`,
    ).run(id, lobby, p.mod ?? 'wol', p.unrated ?? 'not_competitive', `-${p.daysAgo ?? 0} days`);
    const result = p.result ?? 1;
    raw.prepare(
        `INSERT INTO match_participants (match_id, user_id, team, civ, result) VALUES (?, 'me', 0, 'British', ?), (?, ?, 0, 'Danes', ?)`,
    ).run(id, result, id, p.rival ?? 'rival', 1 - result);
    return id;
}

const ctxOf = (db: Db): AppContext => ({ db } as unknown as AppContext);

test('a won match writes its medals once; a second evaluation writes nothing', async () => {
    const db = freshDb();
    addMatch(db);
    const first = await evaluateAndAward(ctxOf(db), 'me');
    const ids = first.awarded.map((a) => a.id).sort();
    assert.deepEqual(ids, ['baptism_of_fire', 'first_blood', 'mod_first']);
    assert.ok(first.awarded.every((a) => !a.seen), 'a medal earned after the deploy waits to be shown');
    const second = await evaluateAndAward(ctxOf(db), 'me');
    assert.equal(second.awarded.length, 0);
});

test('THE_ONE_THAT_MATTERS: a medal survives the match being voided', async () => {
    const db = freshDb();
    const id = addMatch(db);
    await evaluateAndAward(ctxOf(db), 'me');
    db.raw().prepare(`UPDATE matches SET unrated_reason = 'voided_by_operator' WHERE id = ?`).run(id);
    db.raw().prepare(`UPDATE match_participants SET result = 0.5 WHERE match_id = ?`).run(id);
    await evaluateAndAward(ctxOf(db), 'me');
    const left = (await listEarned(db, 'me')).map((r) => r.achievement_id).sort();
    assert.deepEqual(left, ['baptism_of_fire', 'first_blood', 'mod_first']);
});

test('a revoked medal is not given back', async () => {
    const db = freshDb();
    addMatch(db);
    await evaluateAndAward(ctxOf(db), 'me');
    assert.equal(await revoke(db, 'me', GENERAL_KEY, 'first_blood', 0), 1);
    const again = await evaluateAndAward(ctxOf(db), 'me');
    assert.equal(again.awarded.length, 0);
    assert.ok(!(await listEarned(db, 'me')).some((r) => r.achievement_id === 'first_blood'));
});

test('medals for matches before the feature are born seen', async () => {
    const db = freshDb();
    addMatch(db, { daysAgo: 30 });
    const r = await evaluateAndAward(ctxOf(db), 'me');
    assert.ok(r.awarded.length > 0 && r.awarded.every((a) => a.seen));
});

test('the backfill writes everything as seen', async () => {
    const db = freshDb();
    addMatch(db);
    const input = await loadEvalInput(db, 'me', Date.now());
    const written = await awardNew(db, 'me', evaluate(input), { bornSeen: true });
    assert.ok(written.length > 0 && written.every((a) => a.seen));
});

test('marking seen touches only the caller, and only what he names', async () => {
    const db = freshDb();
    addMatch(db);
    addMatch(db, { rival: 'third' });
    await evaluateAndAward(ctxOf(db), 'me');
    await markSeen(db, 'rival');
    assert.ok((await listEarned(db, 'me')).every((r) => r.seen_at === null));
    await markSeen(db, 'me', [{ mod: 'WoL', id: 'first_blood', tier: 0 }]);
    const rows = await listEarned(db, 'me');
    assert.ok(rows.find((r) => r.achievement_id === 'first_blood')!.seen_at !== null);
    assert.ok(rows.find((r) => r.achievement_id === 'baptism_of_fire')!.seen_at === null);
});

test("a game's wins never count for another game", async () => {
    const db = freshDb();
    addMatch(db, { mod: 'wol' });
    await evaluateAndAward(ctxOf(db), 'me');
    assert.deepEqual([...new Set((await listEarned(db, 'me')).map((r) => r.mod_key))].sort(), [GENERAL_KEY, 'wol']);
});

test('a report naming another mod than its room is credited to the room', async () => {
    const db = freshDb();
    const id = addMatch(db, { mod: 'aoe3-tad' });
    db.raw().prepare(`UPDATE matches SET mod_id = 'WOL' WHERE id = ?`).run(id);
    await evaluateAndAward(ctxOf(db), 'me');
    assert.deepEqual([...new Set((await listEarned(db, 'me')).map((r) => r.mod_key))].sort(), [GENERAL_KEY, 'aoe3-tad']);
});

test('deleting a match a medal points at does not throw', async () => {
    const db = freshDb();
    const id = addMatch(db);
    await evaluateAndAward(ctxOf(db), 'me');
    db.raw().prepare(`DELETE FROM match_participants WHERE match_id = ?`).run(id);
    db.raw().prepare(`DELETE FROM matches WHERE id = ?`).run(id);
    assert.equal((await listEarned(db, 'me')).length, 3);
});

test('a private rating hides every medal from others, and nothing from him', async () => {
    const db = freshDb();
    addMatch(db);
    await evaluateAndAward(ctxOf(db), 'me');
    const input = await loadEvalInput(db, 'me', Date.now());
    const progress = evaluate(input);
    const earned = await listEarned(db, 'me');
    for (const modKey of [GENERAL_KEY, 'wol']) {
        const of = { modKey, mods: modsOf(input), progress: progress.get(modKey), earned, ratingPrivate: true };
        assert.deepEqual(Object.keys(buildPayload({ ...of, self: false })).sort(), ['hidden', 'mod', 'total']);
        const own = buildPayload({ ...of, self: true });
        assert.deepEqual([own.earned, own.total], modKey === GENERAL_KEY ? [2, 67] : [1, 39]);
        assert.equal(own.unseen!.length, 3, 'the notice is about every list');
    }
});

test('to others: no unseen, and no rating number on the ELO medals', () => {
    const progress = new Map([['contender', {
        def: { id: 'contender', icon: 'climb', metal: 'b' as const, name: 'Contender', condition: '', rule: { kind: 'elo' as const, ladder: 'default' as const, goal: 1600 } },
        earned: [], value: 1584, goal: 1600,
    }]]);
    const other = buildPayload({ modKey: GENERAL_KEY, mods: ['wol'], progress, earned: [], self: false, ratingPrivate: false });
    const item = other.groups!.flatMap((g) => g.items).find((i) => i.id === 'contender')!;
    assert.equal(item.value, undefined);
    assert.equal(item.goal, 1600);
    assert.equal(other.unseen, undefined);
    const own = buildPayload({ modKey: GENERAL_KEY, mods: ['wol'], progress, earned: [], self: true, ratingPrivate: false });
    assert.equal(own.groups!.flatMap((g) => g.items).find((i) => i.id === 'contender')!.value, 1584);
});

test('only unseen medals become a frame, one per list', () => {
    const frames = framesFor([
        { modKey: GENERAL_KEY, id: 'first_blood', tier: 0, earnedAt: '2026-11-21 10:00:00', seen: false },
        { modKey: GENERAL_KEY, id: 'veteran', tier: 0, earnedAt: '2026-11-21 10:00:00', seen: true },
        { modKey: 'aoe3-tad', id: 'mirror', tier: 0, earnedAt: '2026-11-21 10:00:00', seen: false },
    ], new Map([[GENERAL_KEY, 7]]));
    assert.equal(frames.length, 2);
    const general = frames.find((f) => f.mod === GENERAL_KEY)!;
    assert.deepEqual(general.items.map((i) => i.id), ['first_blood']);
    assert.equal(general.earned, 7);
    assert.equal(general.total, 67);
    assert.equal(general.items[0]!.earned_at, '2026-11-21T10:00:00Z');
});

test('a burst of notes is one evaluation', async () => {
    const runs: string[][] = [];
    const scheduled: Array<() => void> = [];
    const b = new AchievementsBatcher(async (ids) => { runs.push(ids); }, 1000, (fn) => { scheduled.push(fn); });
    b.add(['me', 'rival']);
    b.add(['me', 'third']);
    assert.equal(scheduled.length, 1);
    scheduled[0]!();
    await b.flush();
    assert.equal(runs.length, 1);
    assert.deepEqual(runs[0]!.sort(), ['me', 'rival', 'third']);
});

test('an older launcher (no "achievements" in its hello) never receives the frame', () => {
    const room = new GlobalChatRoom();
    const sent: string[] = [];
    const sock = (features: string[]) => ({ readyState: 1, send: (p: string) => sent.push(p), features });
    const attached = (room as unknown as { attached: Map<unknown, unknown> }).attached;
    attached.set(sock([]), { userId: 'old', features: new Set<string>() });
    attached.set(sock(['achievements']), { userId: 'new', features: new Set(['achievements']) });
    assert.equal(room.sendToFeature('old', 'achievements', { type: 'achievement_unlocked' }), false);
    assert.equal(room.sendToFeature('new', 'achievements', { type: 'achievement_unlocked' }), true);
    assert.equal(sent.length, 1);
});

test('a room the quick-match queue opened is read as a quick match', async () => {
    const db = freshDb();
    const id = addMatch(db);
    db.raw().prepare(`UPDATE lobbies SET matchmaking_match_id = 'q1' WHERE id = (SELECT lobby_id FROM matches WHERE id = ?)`).run(id);
    addMatch(db);
    const input = await loadEvalInput(db, 'me', Date.now());
    assert.deepEqual(input.matches.map((m) => m.quickMatch), [true, false]);
    const r = await evaluateAndAward(ctxOf(db), 'me');
    assert.ok(r.awarded.some((a) => a.id === 'ready_for_battle'));
});

/** A finished 1v1 tournament of four: me beats third, rival beats x, then the final, me against rival. */
function addTournament(db: Db, played = 3): void {
    const raw = db.raw();
    raw.prepare(`INSERT INTO users (id, discord_id, discord_username, display_name) VALUES ('x', 'dc-x', 'x', 'x')`).run();
    raw.prepare(
        `INSERT INTO tournaments (id, name, mod_id, owner_user_id, status, finished_at, winner_entrant_id)
         VALUES ('t1', 'Cup', 'wol', 'third', 'finished', datetime('now'), 'e-rival')`,
    ).run();
    for (const u of ['me', 'rival', 'third', 'x']) {
        raw.prepare(
            `INSERT INTO tournament_entrants (id, tournament_id, kind, display_name, captain_user_id, status)
             VALUES (?, 't1', 'solo', ?, ?, 'confirmed')`,
        ).run(`e-${u}`, u, u);
        raw.prepare(`INSERT INTO tournament_entrant_members (entrant_id, user_id) VALUES (?, ?)`).run(`e-${u}`, u);
    }
    const games: Array<[string, number, number, string, string]> = [
        ['tm1', 1, 0, 'e-me', 'e-third'], ['tm2', 1, 1, 'e-rival', 'e-x'], ['tm3', 2, 0, 'e-me', 'e-rival'],
    ];
    games.forEach(([id, round, pos, a, b], i) => {
        raw.prepare(
            `INSERT INTO tournament_matches (id, tournament_id, round, position, entrant1_id, entrant2_id, status, outcome, decided_at)
             VALUES (?, 't1', ?, ?, ?, ?, 'done', ?, datetime('now'))`,
        ).run(id, round, pos, a, b, i < played ? 'played' : 'walkover');
    });
}

test('both finalists earn Finalist; the semi-finalist only In the Bracket', async () => {
    const db = freshDb();
    addTournament(db);
    for (const u of ['me', 'rival', 'third']) await evaluateAndAward(ctxOf(db), u);
    const has = async (u: string, id: string) => (await listEarned(db, u)).some((r) => r.achievement_id === id);
    assert.ok(await has('me', 'finalist'));
    assert.ok(await has('rival', 'finalist'));
    assert.ok(await has('third', 'in_the_bracket'));
    assert.ok(!(await has('third', 'finalist')));
    assert.ok(await has('rival', 'champion'));
    assert.ok(!(await has('me', 'champion')));
});

test('a tournament with fewer than three games played gives no tournament medal', async () => {
    const db = freshDb();
    addTournament(db, 2);
    await evaluateAndAward(ctxOf(db), 'me');
    const ids = (await listEarned(db, 'me')).map((r) => r.achievement_id);
    assert.ok(!ids.includes('in_the_bracket'));
    assert.ok(!ids.includes('finalist'));
});

test('Flawless is every round played and won; a walkover on the way is only Champion', async () => {
    const has = async (db: Db, u: string, id: string) => (await listEarned(db, u)).some((r) => r.achievement_id === id);
    const db = freshDb();
    addTournament(db);
    for (const u of ['me', 'rival', 'third']) await evaluateAndAward(ctxOf(db), u);
    assert.ok(await has(db, 'rival', 'flawless'));
    assert.ok(!(await has(db, 'me', 'flawless')), 'the finalist who lost');
    assert.ok(!(await has(db, 'rival', 'big_stage')), 'four players are not a big stage');

    const walked = freshDb();
    addTournament(walked);
    // The champion's first round was given to him; a fourth game keeps the tournament qualifying.
    walked.raw().prepare(`UPDATE tournament_matches SET outcome = 'walkover' WHERE id = 'tm2'`).run();
    walked.raw().prepare(
        `INSERT INTO tournament_matches (id, tournament_id, round, position, entrant1_id, entrant2_id, status, outcome, decided_at)
         VALUES ('tm4', 't1', 1, 2, 'e-third', 'e-x', 'done', 'played', datetime('now'))`).run();
    await evaluateAndAward(ctxOf(walked), 'rival');
    assert.ok(await has(walked, 'rival', 'champion'));
    assert.ok(!(await has(walked, 'rival', 'flawless')));
});

test('a tournament counts its people, not its slots, and only those in the bracket', async () => {
    const db = freshDb();
    addTournament(db);
    const raw = db.raw();
    for (let i = 0; i < 12; i++) {
        const u = `mate${i}`;
        raw.prepare(`INSERT INTO users (id, discord_id, discord_username, display_name) VALUES (?, ?, ?, ?)`).run(u, `dc-${u}`, u, u);
        // Three teammates to each of the four entrants: sixteen people in four slots.
        raw.prepare(`INSERT INTO tournament_entrant_members (entrant_id, user_id) VALUES (?, ?)`).run(`e-${['me', 'rival', 'third', 'x'][i % 4]}`, u);
    }
    assert.equal((await loadEvalInput(db, 'me', Date.now())).tournamentsPlayed![0]!.players, 16);
    raw.prepare(`INSERT INTO users (id, discord_id, discord_username, display_name) VALUES ('w', 'dc-w', 'w', 'w')`).run();
    raw.prepare(
        `INSERT INTO tournament_entrants (id, tournament_id, kind, display_name, captain_user_id, status)
         VALUES ('e-w', 't1', 'solo', 'w', 'w', 'waitlist')`).run();
    raw.prepare(`INSERT INTO tournament_entrant_members (entrant_id, user_id) VALUES ('e-w', 'w')`).run();
    assert.equal((await loadEvalInput(db, 'me', Date.now())).tournamentsPlayed![0]!.players, 16);
});

/** `n` rated 1v1 matches of `user` against `rival`, one a day, the first `daysAgo` days ago. */
function addRated(db: Db, user: string, rival: string, n: number, daysAgo: number, result = 1): string[] {
    return Array.from({ length: n }, (_, i) => {
        const id = addMatch(db, { daysAgo: daysAgo - i, rival, result });
        db.raw().prepare(`UPDATE matches SET rated = 1, unrated_reason = NULL, rating_mode = 'default' WHERE id = ?`).run(id);
        db.raw().prepare(`UPDATE match_participants SET rating_before = 1500, rating_after = 1510 WHERE match_id = ?`).run(id);
        if (user !== 'me') db.raw().prepare(`UPDATE match_participants SET user_id = ? WHERE match_id = ? AND user_id = 'me'`).run(user, id);
        return id;
    });
}

test("a rival is in placement for his own first ten rated matches, whoever they were against", async () => {
    const db = freshDb();
    addRated(db, 'third', 'rival', 9, 30);
    const [tenth, eleventh] = addRated(db, 'me', 'rival', 2, 10);
    const input = await loadEvalInput(db, 'me', Date.now());
    const placing = (id: string) => input.matches.find((m) => m.matchId === id)!.others[0]!.inPlacement;
    assert.equal(placing(tenth!), true, "the rival's tenth");
    assert.equal(placing(eleventh!), false, "the rival's eleventh");
});

test('Player of the Month: named in a closed month, written once, and never for the month still running', async () => {
    const db = freshDb();
    const kv = new KvStore(db);
    kv.init();
    const ctx = { db, kv } as unknown as AppContext;
    // Noon of the 10th of the last closed month and of the running one.
    const now = Date.now();
    const closed = previousMonth(monthOf(now - 24 * 60 * 60 * 1000));
    const at = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
    const mine = addRated(db, 'me', 'rival', 3, 5);
    mine.forEach((id, i) => db.raw().prepare(`UPDATE matches SET created_at = ? WHERE id = ?`)
        .run(at(monthBounds(closed).startMs + (9 + i) * 24 * 60 * 60 * 1000), id));
    await evaluateAndAward(ctx, 'me', { withPosition: false });
    const row = (await listEarned(db, 'me')).find((r) => r.achievement_id === 'player_of_the_month');
    assert.ok(row);
    assert.equal(row.earned_at, at(monthBounds(closed).endMs));
    assert.ok((await kv.get(`highlights:named:${closed}`))!.includes('me'));
    // The rival was only beaten: he shares "most matches" with nobody, and by name he is second.
    await evaluateAndAward(ctx, 'rival', { withPosition: false });
    assert.ok(!(await listEarned(db, 'rival')).some((r) => r.achievement_id === 'player_of_the_month'));

    const fresh = freshDb();
    const kv2 = new KvStore(fresh);
    kv2.init();
    const running = addRated(fresh, 'me', 'rival', 3, 3);
    running.forEach((id) => fresh.raw().prepare(`UPDATE matches SET created_at = datetime('now') WHERE id = ?`).run(id));
    await evaluateAndAward({ db: fresh, kv: kv2 } as unknown as AppContext, 'me', { withPosition: false });
    assert.ok(!(await listEarned(fresh, 'me')).some((r) => r.achievement_id === 'player_of_the_month'));
});

test('the stored medals reach the evaluation, revoked ones left out', async () => {
    const db = freshDb();
    addMatch(db);
    await evaluateAndAward(ctxOf(db), 'me');
    await revoke(db, 'me', GENERAL_KEY, 'first_blood', 0);
    const input = await loadEvalInput(db, 'me', Date.now());
    assert.deepEqual(input.held, { [GENERAL_KEY]: ['baptism_of_fire|0'], wol: ['mod_first|0'] });
});
