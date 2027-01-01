/**
 * The achievements' I/O: load a player's history for evaluate.ts, write what it found, read back
 * what he has.
 *
 * <p><b>Writes only ever INSERT OR IGNORE.</b> A medal is never deleted or rewritten by code; the
 * only UPDATEs touch `seen_at` (the launcher showed it) and `revoked_at` (an operator took it
 * back). A revoked row keeps its primary key, which is what stops the next evaluation from
 * handing it straight back.</p>
 */
import type { Db } from '../db';
import type { AppContext } from '../context';
import { sqliteTimestampToMs, toSqliteText } from '../lib/time';
import { GENERAL_KEY, isGeneral, modKeyOf, PROMOTION_TIERS, type Ladder } from './catalog';
import {
    evaluate, type EvalInput, type MatchRow, type DatedEvent, type ModProgress, type LadderPosition, type TournamentRun,
} from './evaluate';
import { HIGHLIGHT_SETTLE_MS, MEDAL_MIN_DURATION_SECONDS, TOURNAMENT_MIN_PLAYED } from './rules';
import { placementRequired } from '../elo/placement';
import type { MedalMatch } from './payload';

/**
 * The migration whose day decides what is news: what was won with matches before it is born seen. The
 * latest one that brought medals (design 169), so its deploy celebrates nobody's history.
 */
export const ACHIEVEMENTS_MIGRATION = '0042_general_achievements.sql';

export interface EarnedRow {
    mod_key: string;
    achievement_id: string;
    tier: number;
    earned_at: string;
    match_id: string | null;
    tournament_id: string | null;
    seen_at: string | null;
}

export interface Awarded {
    modKey: string;
    id: string;
    tier: number;
    earnedAt: string;
    seen: boolean;
}

/** The roster frozen at Start, or null when the room has none (older rooms). */
function parseRoster(json: string | null): Set<string> | null {
    if (!json) return null;
    try {
        const arr = JSON.parse(json);
        return Array.isArray(arr) ? new Set(arr.filter((v): v is string => typeof v === 'string')) : null;
    } catch {
        return null;
    }
}

const msOf = (ts: string | null | undefined): number => sqliteTimestampToMs(ts ?? null) ?? 0;

/**
 * Everything evaluate.ts needs about one player, in ten indexed queries. `position` is asked only
 * when the caller wants the age and the podium judged now (never for a backfill of old rows), and
 * `named` ({@link loadHighlightMonths}) only when it is going to write what it finds.
 */
export async function loadEvalInput(
    db: Db,
    userId: string,
    nowMs: number,
    position?: Partial<Record<Ladder, LadderPosition>>,
    named?: ReadonlyArray<NamedMonth>,
): Promise<EvalInput> {
    const own = await db.prepare(
        `SELECT m.id AS match_id, m.created_at, m.lobby_id,
                COALESCE(l.mod_id, m.mod_id) AS mod_id,
                m.map_name, m.duration_seconds, m.rated, m.unrated_reason, m.decided_by,
                COALESCE(m.rating_mode, 'default') AS rating_mode, m.elo_factor,
                l.game_rules, l.roster_at_start, l.matchmaking_match_id,
                p.team, p.civ, p.result, p.rating_before, p.rating_after
           FROM match_participants p
           JOIN matches m ON m.id = p.match_id
           LEFT JOIN lobbies l ON l.id = m.lobby_id
          WHERE p.user_id = ?
          ORDER BY m.created_at ASC, m.id ASC`,
    ).bind(userId).all<{
        match_id: string; created_at: string; lobby_id: string | null; mod_id: string | null;
        map_name: string | null; duration_seconds: number | null; rated: number | null;
        unrated_reason: string | null; decided_by: string | null; rating_mode: string;
        elo_factor: number | null; game_rules: number | null; roster_at_start: string | null;
        matchmaking_match_id: string | null;
        team: number | null; civ: string | null; result: number;
        rating_before: number | null; rating_after: number | null;
    }>();

    const others = await db.prepare(
        `SELECT b.match_id, b.user_id, b.team, b.civ, b.result, b.rating_before
           FROM match_participants a
           JOIN match_participants b ON b.match_id = a.match_id AND b.user_id <> a.user_id
          WHERE a.user_id = ?`,
    ).bind(userId).all<{
        match_id: string; user_id: string; team: number | null; civ: string | null;
        result: number; rating_before: number | null;
    }>();
    const placing = await placementMatchesOfRivals(db, userId);
    const othersOf = new Map<string, MatchRow['others']>();
    for (const o of others.results ?? []) {
        const list = othersOf.get(o.match_id) ?? [];
        list.push({
            userId: o.user_id, team: o.team, civ: o.civ, result: o.result, ratingBefore: o.rating_before,
            inPlacement: placing.has(`${o.match_id}|${o.user_id}`),
        });
        othersOf.set(o.match_id, list);
    }

    const matches: MatchRow[] = (own.results ?? []).map((r) => {
        const roster = parseRoster(r.roster_at_start);
        const list = othersOf.get(r.match_id) ?? [];
        const rosterOk = roster === null || (roster.has(userId) && list.every((o) => roster.has(o.userId)));
        return {
            matchId: r.match_id,
            atMs: msOf(r.created_at),
            modKey: modKeyOf(r.mod_id),
            mapName: r.map_name,
            durationSeconds: r.duration_seconds,
            rated: r.rated,
            unratedReason: r.unrated_reason,
            decidedBy: r.decided_by,
            ratingMode: r.rating_mode === 'team' ? 'team' : 'default',
            eloFactor: r.elo_factor,
            lobbyId: r.lobby_id,
            gameRules: r.game_rules,
            rosterOk,
            team: r.team,
            civ: r.civ,
            result: r.result,
            ratingBefore: r.rating_before,
            ratingAfter: r.rating_after,
            others: list,
            quickMatch: !!r.matchmaking_match_id,
        };
    });

    // "Host": rooms he opened that were played to a real length, one per room.
    const hosted = await db.prepare(
        `SELECT l.id AS lobby_id, l.mod_id, MIN(m.created_at) AS played_at
           FROM lobbies l
           JOIN matches m ON m.lobby_id = l.id
          WHERE (l.created_by = ? OR (l.created_by IS NULL AND l.host_user_id = ?))
            AND m.duration_seconds >= ?
            AND (m.rated = 1 OR m.unrated_reason IN
                 ('not_competitive', 'mod_not_ranked', 'not_1v1', 'no_decided_result', 'teams_mismatch'))
          GROUP BY l.id
          ORDER BY played_at ASC`,
    ).bind(userId, userId, MEDAL_MIN_DURATION_SECONDS).all<{ lobby_id: string; mod_id: string | null; played_at: string }>();
    const hostedRooms: DatedEvent[] = (hosted.results ?? []).map((r) => ({
        modKey: modKeyOf(r.mod_id), atMs: msOf(r.played_at), lobbyId: r.lobby_id,
    }));

    const tournamentEvents = async (sql: string): Promise<DatedEvent[]> => {
        const rows = await db.prepare(sql).bind(userId, TOURNAMENT_MIN_PLAYED)
            .all<{ id: string; mod_id: string | null; finished_at: string | null }>();
        return (rows.results ?? []).map((r) => ({
            modKey: modKeyOf(r.mod_id), atMs: msOf(r.finished_at), tournamentId: r.id,
        }));
    };
    const playedGames = `(SELECT COUNT(*) FROM tournament_matches tm
                           WHERE tm.tournament_id = t.id AND tm.outcome = 'played')`;
    const championOf = await tournamentEvents(
        `SELECT t.id, t.mod_id, t.finished_at
           FROM tournament_entrant_members em
           JOIN tournament_entrants e ON e.id = em.entrant_id
           JOIN tournaments t ON t.id = e.tournament_id AND t.winner_entrant_id = e.id
          WHERE em.user_id = ? AND t.status = 'finished' AND ${playedGames} >= ?
          ORDER BY t.finished_at ASC`);
    const organiserOf = await tournamentEvents(
        `SELECT t.id, t.mod_id, t.finished_at FROM tournaments t
          WHERE t.owner_user_id = ? AND t.status = 'finished' AND ${playedGames} >= ?
          ORDER BY t.finished_at ASC`);
    // "In the Bracket": a game he actually played (not a bye, a walkover or a disqualification),
    // dated by the first one. "Finalist": the last round of a finished tournament, played.
    const playedTm = `JOIN tournament_matches tm ON tm.outcome = 'played'
                       AND (tm.entrant1_id = em.entrant_id OR tm.entrant2_id = em.entrant_id)
                     JOIN tournaments t ON t.id = tm.tournament_id`;
    const played = await db.prepare(
        `SELECT t.id, t.mod_id, MIN(tm.decided_at) AS first_game,
                CASE WHEN t.status = 'finished' THEN t.finished_at END AS finished_at,
                MAX(t.winner_entrant_id = em.entrant_id) AS won,
                (SELECT COUNT(DISTINCT pm.user_id) FROM tournament_entrants pe
                   JOIN tournament_entrant_members pm ON pm.entrant_id = pe.id
                  WHERE pe.tournament_id = t.id
                    AND EXISTS (SELECT 1 FROM tournament_matches x
                                 WHERE x.tournament_id = t.id AND (x.entrant1_id = pe.id OR x.entrant2_id = pe.id))) AS players,
                (SELECT COUNT(*) FROM tournament_matches x
                  WHERE x.tournament_id = t.id AND (x.entrant1_id = em.entrant_id OR x.entrant2_id = em.entrant_id)
                    AND x.outcome IS NOT 'played') AS not_played
           FROM tournament_entrant_members em
           ${playedTm}
          WHERE em.user_id = ? AND t.status IN ('running', 'finished') AND ${playedGames} >= ?
          GROUP BY t.id
          ORDER BY first_game ASC`,
    ).bind(userId, TOURNAMENT_MIN_PLAYED).all<{
        id: string; mod_id: string | null; first_game: string | null; finished_at: string | null;
        won: number | null; players: number; not_played: number;
    }>();
    const tournamentsPlayed: TournamentRun[] = (played.results ?? []).map((r) => ({
        modKey: modKeyOf(r.mod_id), atMs: msOf(r.first_game), tournamentId: r.id, players: r.players,
        ...(r.finished_at ? { finishedAtMs: msOf(r.finished_at) } : {}),
        won: r.won === 1,
        everyRoundPlayed: r.not_played === 0,
    }));
    const finalistOf = await tournamentEvents(
        `SELECT t.id, t.mod_id, t.finished_at
           FROM tournament_entrant_members em
           ${playedTm}
          WHERE em.user_id = ? AND t.status = 'finished' AND ${playedGames} >= ?
            AND tm.round = (SELECT MAX(x.round) FROM tournament_matches x WHERE x.tournament_id = t.id)
          GROUP BY t.id
          ORDER BY t.finished_at ASC`);

    const ratings = await db.prepare(
        `SELECT mode, games_played FROM player_ratings WHERE user_id = ?`,
    ).bind(userId).all<{ mode: string; games_played: number }>();
    const gamesPlayed: Record<Ladder, number> = { default: 0, team: 0 };
    for (const r of ratings.results ?? []) if (r.mode === 'default' || r.mode === 'team') gamesPlayed[r.mode] = r.games_played;

    const held: Record<string, string[]> = {};
    for (const r of await listEarned(db, userId)) (held[r.mod_key] ??= []).push(`${r.achievement_id}|${r.tier}`);

    return {
        userId, nowMs, matches, hostedRooms, championOf, organiserOf, tournamentsPlayed, finalistOf,
        highlightOf: highlightEvents(userId, matches, named ?? []),
        gamesPlayed, held, position,
    };
}

/**
 * The rated matches in which a rival of his was still in placement, as "match|rival": one of that
 * rival's first ten (five in teams) rated matches on its ladder.
 */
async function placementMatchesOfRivals(db: Db, userId: string): Promise<Set<string>> {
    const rows = await db.prepare(
        `WITH rivals AS (
             SELECT DISTINCT b.user_id
               FROM match_participants a
               JOIN match_participants b ON b.match_id = a.match_id AND b.user_id <> a.user_id
              WHERE a.user_id = ?),
         rated AS (
             SELECT p.user_id, m.id AS match_id, COALESCE(m.rating_mode, 'default') AS mode,
                    ROW_NUMBER() OVER (PARTITION BY p.user_id, COALESCE(m.rating_mode, 'default')
                                       ORDER BY m.created_at, m.id) AS n
               FROM rivals r
               JOIN match_participants p ON p.user_id = r.user_id
               JOIN matches m ON m.id = p.match_id
              WHERE m.rated = 1)
         SELECT user_id, match_id, mode, n FROM rated
          WHERE n <= ?
            AND EXISTS (SELECT 1 FROM match_participants me WHERE me.match_id = rated.match_id AND me.user_id = ?)`,
    ).bind(userId, Math.max(placementRequired('default'), placementRequired('team')), userId)
        .all<{ user_id: string; match_id: string; mode: string; n: number }>();
    return new Set((rows.results ?? [])
        .filter((r) => r.n <= placementRequired(r.mode === 'team' ? 'team' : 'default'))
        .map((r) => `${r.match_id}|${r.user_id}`));
}

/** A closed month and everybody its highlights name. */
export interface NamedMonth {
    startMs: number;
    endMs: number;
    users: readonly string[];
}

/** The months that name him, each in the game he played the most rated matches of that month. */
function highlightEvents(userId: string, matches: readonly MatchRow[], named: ReadonlyArray<NamedMonth>): DatedEvent[] {
    const out: DatedEvent[] = [];
    for (const month of named) {
        if (!month.users.includes(userId)) continue;
        const per = new Map<string, number>();
        for (const m of matches) {
            if (m.rated === 1 && m.atMs >= month.startMs && m.atMs < month.endMs) per.set(m.modKey, (per.get(m.modKey) ?? 0) + 1);
        }
        const mod = [...per.entries()].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1))[0]?.[0];
        if (mod) out.push({ modKey: mod, atMs: month.endMs });
    }
    return out;
}

/** Months already read from the store by this process: a closed month never changes again. */
const namedMonths = new Map<string, readonly string[]>();

/**
 * Who each closed month's highlights name, for "Player of the Month": the first of every category,
 * the ones the Rooms page and Discord show, not the five of the full lists.
 *
 * <p>A month is worked out ONCE, a day after it ends (a late confirmation can still rate one of its
 * matches), and kept in kv: it reads the whole history, and a medal must not depend on a later
 * recount of an old month. Lazily imported for the reason {@link loadPosition} gives.</p>
 */
export async function loadHighlightMonths(ctx: AppContext, nowMs: number): Promise<NamedMonth[]> {
    const out: NamedMonth[] = [];
    try {
        const { highlightsFor, monthBounds, monthOf, previousMonth, namedIn } = await import('../stats/highlights');
        const first = await ctx.db.prepare(`SELECT MIN(created_at) AS at FROM matches WHERE rated = 1`)
            .bind().first<{ at: string | null }>();
        const firstMs = sqliteTimestampToMs(first?.at ?? null);
        if (firstMs === null) return out;
        const oldest = monthOf(firstMs);
        for (let month = previousMonth(monthOf(nowMs - HIGHLIGHT_SETTLE_MS)); month >= oldest; month = previousMonth(month)) {
            const { startMs, endMs } = monthBounds(month);
            let users = namedMonths.get(month);
            if (!users) {
                const key = `highlights:named:${month}`;
                const stored = await ctx.kv.get(key);
                users = stored !== null ? JSON.parse(stored) as string[] : namedIn(await highlightsFor(ctx, month, nowMs));
                if (stored === null) await ctx.kv.put(key, JSON.stringify(users));
                namedMonths.set(month, users);
            }
            out.push({ startMs, endMs, users });
        }
    } catch { /* no highlights known: no medal for them this time */ }
    return out.reverse();
}

/**
 * His place on both ladders right now, for Promotion and On Top. Imported lazily: stats/rest
 * imports half the server and src/users/badgeMode.ts documents the cycle a top-level import makes.
 */
export async function loadPosition(ctx: AppContext, userId: string): Promise<Partial<Record<Ladder, LadderPosition>>> {
    const { ladderRanks, ladderSize } = await import('../stats/rest');
    const out: Partial<Record<Ladder, LadderPosition>> = {};
    for (const mode of ['default', 'team'] as const) {
        try {
            const ranks = await ladderRanks(ctx, [userId], mode);
            const rank = ranks.get(userId);
            if (rank === undefined) continue;
            const r = await ctx.db.prepare(`SELECT rating FROM player_ratings WHERE user_id = ? AND mode = ?`)
                .bind(userId, mode).first<{ rating: number }>();
            if (!r) continue;
            out[mode] = { rank, size: await ladderSize(ctx, mode), rating: r.rating };
        } catch { /* no place known: no position medal this time */ }
    }
    return out;
}

/** When {@link ACHIEVEMENTS_MIGRATION} was applied: medals for matches before it are born seen. */
let epochMs: number | null | undefined;
export async function achievementsEpochMs(db: Db): Promise<number> {
    if (epochMs === undefined) {
        try {
            const row = await db.prepare(`SELECT applied_at FROM _migrations WHERE filename = ?`)
                .bind(ACHIEVEMENTS_MIGRATION).first<{ applied_at: string }>();
            epochMs = sqliteTimestampToMs(row?.applied_at ?? null);
        } catch {
            epochMs = null;
        }
    }
    return epochMs ?? 0;
}

/** For tests: forget the cached epoch and the months read. */
export function resetAchievementsEpochForTests(): void {
    epochMs = undefined;
    namedMonths.clear();
}

/**
 * Write every satisfied medal that is not already there. Returns only the rows this call
 * inserted. `bornSeen` writes them as already shown (the backfill); otherwise a medal earned
 * before the migration epoch is born seen too, so the deploy does not celebrate history.
 */
export async function awardNew(
    db: Db,
    userId: string,
    progress: Map<string, ModProgress>,
    opts: { bornSeen?: boolean; epochMs?: number } = {},
): Promise<Awarded[]> {
    const awarded: Awarded[] = [];
    const insert = db.prepare(
        `INSERT OR IGNORE INTO player_achievements
             (user_id, mod_key, achievement_id, tier, earned_at, match_id, tournament_id, seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const epoch = opts.epochMs ?? 0;
    for (const [modKey, items] of progress) {
        if (!modKey) continue;
        for (const item of items.values()) {
            for (const e of item.earned) {
                const earnedAt = toSqliteText(e.atMs || Date.now());
                const seen = !!opts.bornSeen || (epoch > 0 && e.atMs < epoch);
                const res = await insert.bind(
                    userId, modKey, item.def.id, e.tier, earnedAt,
                    e.matchId ?? null, e.tournamentId ?? null, seen ? earnedAt : null,
                ).run();
                if (res.changes === 1) awarded.push({ modKey, id: item.def.id, tier: e.tier, earnedAt, seen });
            }
        }
    }
    return awarded;
}

/** Evaluate one player and write what is new. Never throws to its caller's caller: see hooks.ts. */
export async function evaluateAndAward(
    ctx: AppContext,
    userId: string,
    opts: { bornSeen?: boolean; withPosition?: boolean; nowMs?: number } = {},
): Promise<{ awarded: Awarded[]; progress: Map<string, ModProgress> }> {
    const nowMs = opts.nowMs ?? Date.now();
    const position = opts.withPosition === false ? undefined : await loadPosition(ctx, userId);
    const input = await loadEvalInput(ctx.db, userId, nowMs, position, await loadHighlightMonths(ctx, nowMs));
    const progress = evaluate(input);
    const awarded = await awardNew(ctx.db, userId, progress, {
        bornSeen: opts.bornSeen, epochMs: await achievementsEpochMs(ctx.db),
    });
    return { awarded, progress };
}

/** What he has, every list, revoked ones left out. The general medals won before design 169 are here twice:
 * under {@link GENERAL_KEY}, and in the mod they were won in, for the launchers that only know that one. */
export async function listEarned(db: Db, userId: string): Promise<EarnedRow[]> {
    const rows = await db.prepare(
        `SELECT mod_key, achievement_id, tier, earned_at, match_id, tournament_id, seen_at
           FROM player_achievements
          WHERE user_id = ? AND revoked_at IS NULL
          ORDER BY earned_at ASC, achievement_id ASC, tier ASC`,
    ).bind(userId).all<EarnedRow>();
    return rows.results ?? [];
}

/**
 * The matches these medals were won in, by id: the map and who was there, all of it in his public
 * history already. One query for the whole list. A match that is gone, or that he is not in, is not here.
 */
export async function medalMatches(db: Db, userId: string, earned: readonly EarnedRow[]): Promise<Map<string, MedalMatch>> {
    const ids = [...new Set(earned.flatMap((r) => (r.match_id ? [r.match_id] : [])))];
    const out = new Map<string, MedalMatch>();
    if (ids.length === 0) return out;
    const { results } = await db.prepare(
        `SELECT m.id, m.map_name, me.team AS my_team, p.team, u.display_name AS name
           FROM json_each(?) j
           JOIN matches m ON m.id = j.value
           JOIN match_participants me ON me.match_id = m.id AND me.user_id = ?
           LEFT JOIN match_participants p ON p.match_id = m.id AND p.user_id <> me.user_id
           LEFT JOIN users u ON u.id = p.user_id
          ORDER BY m.id, p.team, u.display_name COLLATE NOCASE`,
    ).bind(JSON.stringify(ids), userId)
        .all<{ id: string; map_name: string | null; my_team: number | null; team: number | null; name: string | null }>();
    const rowsOf = new Map<string, typeof results>();
    for (const r of results) rowsOf.set(r.id, [...(rowsOf.get(r.id) ?? []), r]);
    for (const [id, rows] of rowsOf) {
        const match: MedalMatch = { id };
        const map = rows[0]!.map_name?.trim();
        if (map) match.map = map;
        const others = rows.filter((r) => r.name);
        // A 1v1 stores no side. With more than two, a side nobody stored is not guessed.
        if (rows.length === 1) { if (others.length) match.against = [others[0]!.name!]; }
        else if (new Set(rows.map((r) => r.team).concat(rows[0]!.my_team)).size === 2 && rows.every((r) => r.team !== null && r.my_team !== null)) {
            match.with = others.filter((r) => r.team === r.my_team).map((r) => r.name!);
            match.against = others.filter((r) => r.team !== r.my_team).map((r) => r.name!);
        }
        out.set(id, match);
    }
    return out;
}

/**
 * Mark some (or, with none named, all) of his unseen medals as shown. Only ever his own rows. A general
 * medal is one wherever it is stored: an older launcher marks it in a mod, and the general list, which
 * is what the player reads after updating, must not say it again.
 */
export async function markSeen(
    db: Db,
    userId: string,
    items?: ReadonlyArray<{ mod: string; id: string; tier: number }>,
): Promise<number> {
    if (!items || items.length === 0) {
        const r = await db.prepare(
            `UPDATE player_achievements SET seen_at = datetime('now')
              WHERE user_id = ? AND seen_at IS NULL`,
        ).bind(userId).run();
        return r.changes;
    }
    let n = 0;
    const stmt = db.prepare(
        `UPDATE player_achievements SET seen_at = datetime('now')
          WHERE user_id = ? AND mod_key = ? AND achievement_id = ? AND tier = ? AND seen_at IS NULL`,
    );
    const everywhere = db.prepare(
        `UPDATE player_achievements SET seen_at = datetime('now')
          WHERE user_id = ? AND achievement_id = ? AND tier = ? AND seen_at IS NULL`,
    );
    for (const i of items.slice(0, 50)) {
        const done = isGeneral(i.id)
            ? await everywhere.bind(userId, i.id, i.tier).run()
            : await stmt.bind(userId, modKeyOf(i.mod), i.id, i.tier).run();
        n += done.changes;
    }
    return n;
}

/** Operator: take a medal back. Keeps the row so it is not awarded again. A general one goes from the
 * mods it was won in too, or an older launcher would go on showing it. */
export async function revoke(db: Db, userId: string, modKey: string, id: string, tier: number): Promise<number> {
    const key = modKeyOf(modKey);
    const r = await db.prepare(
        `UPDATE player_achievements SET revoked_at = datetime('now')
          WHERE user_id = ? AND (mod_key = ? OR ?) AND achievement_id = ? AND tier = ? AND revoked_at IS NULL`,
    ).bind(userId, key, key === GENERAL_KEY ? 1 : 0, id, tier).run();
    return r.changes;
}

export { PROMOTION_TIERS };
