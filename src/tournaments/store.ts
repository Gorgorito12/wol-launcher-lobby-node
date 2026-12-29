/**
 * Every SQL statement the tournament feature runs, in one file.
 *
 * The routes, the advancement hook and `scripts/admin.ts` all read and write the same
 * five tables. Left to themselves each would grow its own copy of "load the bracket" and
 * "stamp the activity", and the copies would drift — which is the same argument that put
 * `isBanned` in one place and `sqliteTimestampToMs` in another after two callers appeared.
 *
 * Two rules this file exists to hold:
 *
 *  - **Capacity is CLAIMED, never checked.** `claimSeat` is a conditional UPDATE whose
 *    `changes` count is the answer. A read-then-write cannot work here: every handler
 *    awaits between the two, and an await is where two registrations interleave. The seat
 *    cap on lobbies has exactly that bug — it reads `current_players`, awaits three times,
 *    then inserts — and two players can take the last seat of a room.
 *  - **Activity is stamped by every write that means somebody still cares.** Miss one and
 *    a busy tournament is archived out from under its players.
 */
import type { Db } from '../db';
import { effectiveRatings } from '../elo/ladder';
import type { BracketMatch, BracketUpdate, Slot } from './bracket';
import type { EntrantStatus, TournamentFormat, TeamSource } from './entrants';
import {
    aliveWhereClause, CAPPED_STATUSES, DELETABLE_STATUSES, dueForDeletionWhereClause,
    listedWhereClause, memberOfSql, playedSql, publicWhereClause, UNPLAYED_KEEP_DAYS,
    type TournamentStatus, type TournamentVisibility,
} from './lifecycle';

// ---------------------------------------------------------------- row shapes

export interface TournamentRow {
    id: string;
    name: string;
    mod_id: string;
    owner_user_id: string;
    format: TournamentFormat;
    team_source: TeamSource;
    entry_mode: 'open' | 'approval';
    status: TournamentStatus;
    best_of: number;
    capacity: number;
    confirmed_count: number;
    bracket_size: number | null;
    winner_entrant_id: string | null;
    featured: number;
    created_at: string;
    last_activity_at: string;
    registration_opened_at: string | null;
    started_at: string | null;
    finished_at: string | null;
    cancelled_at: string | null;
    abandoned_at: string | null;
    /** 'public' unless made private (migration 0032). */
    visibility: TournamentVisibility;
    /** Set only on a private tournament. Never put in a payload a stranger can read. */
    invite_code: string | null;
    /** When it is due to start, UTC, and what its organiser wrote (migration 0040). */
    starts_at: string | null;
    note: string | null;
    /** When the players' last badges were written down: on finishing. See finish.ts. */
    final_ratings_at: string | null;
}

export interface EntrantRow {
    id: string;
    tournament_id: string;
    kind: 'solo' | 'team';
    team_id: string | null;
    display_name: string;
    captain_user_id: string;
    seed: number | null;
    status: EntrantStatus;
    registered_at: string;
}

export interface TournamentMatchRow {
    id: string;
    tournament_id: string;
    round: number;
    position: number;
    entrant1_id: string | null;
    entrant2_id: string | null;
    winner_entrant_id: string | null;
    status: BracketMatch['status'];
    outcome: BracketMatch['outcome'];
    match_id: string | null;
    decided_by: string | null;
    decided_at: string | null;
    next_match_id: string | null;
    next_slot: Slot | null;
}

// ---------------------------------------------------------------- reads

export async function getTournament(db: Db, id: string): Promise<TournamentRow | undefined> {
    return db.prepare(`SELECT * FROM tournaments WHERE id = ?`).bind(id).first<TournamentRow>();
}

/**
 * How many live tournaments this user owns, ignoring stale ones.
 *
 * The stale exclusion is the point: a tournament somebody set up and forgot must not lock
 * them out of making another one, and it must stop counting the moment it goes quiet
 * rather than when a sweep happens to notice.
 */
export async function countOwnedLive(db: Db, userId: string): Promise<number> {
    const statuses = CAPPED_STATUSES.map((s) => `'${s}'`).join(',');
    const row = await db.prepare(
        `SELECT COUNT(*) AS n FROM tournaments t
          WHERE t.owner_user_id = ?
            AND t.status IN (${statuses})
            AND ${aliveWhereClause('t')}`,
    ).bind(userId).first<{ n: number }>();
    return row?.n ?? 0;
}

/** The same count across the whole server, for the global cap. */
export async function countAllLive(db: Db): Promise<number> {
    const statuses = CAPPED_STATUSES.map((s) => `'${s}'`).join(',');
    const row = await db.prepare(
        `SELECT COUNT(*) AS n FROM tournaments t
          WHERE t.status IN (${statuses}) AND ${aliveWhereClause('t')}`,
    ).bind().first<{ n: number }>();
    return row?.n ?? 0;
}

export async function listEntrants(db: Db, tournamentId: string): Promise<EntrantRow[]> {
    const r = await db.prepare(
        `SELECT * FROM tournament_entrants
          WHERE tournament_id = ?
          ORDER BY COALESCE(seed, 9999), registered_at`,
    ).bind(tournamentId).all<EntrantRow>();
    return r.results ?? [];
}

/**
 * How a person's name is chosen, once, for every query that needs one.
 *
 * `display_name` first, the Discord handle when it is blank, and a placeholder when even
 * that is missing. Written as SQL rather than repeated in TypeScript because two copies of
 * this rule would be free to disagree, and the symptom would be the same player named one
 * way in a bracket and another in a room.
 *
 * `NULLIF` is what makes it match the JavaScript it replaced: `||` treats an empty string
 * as absent, and plain `COALESCE` would not.
 */
export const USER_DISPLAY_NAME_SQL =
    `COALESCE(NULLIF(u.display_name, ''), NULLIF(u.discord_username, ''), 'Unknown')`;

/** One player of a frozen roster, with the name to draw for them. */
export interface RosterMember {
    user_id: string;
    display_name: string;
    /** The Discord picture, a ready URL, or null. Additive: an older launcher draws the initial. */
    avatar_url: string | null;
}

/**
 * Frozen rosters for a whole tournament, entrant id to its players AND their names.
 *
 * <p>The names are here because a bracket slot in a 3v3 holds a whole team, and a team name
 * alone does not tell somebody whether they are in it. Ids cannot be drawn.</p>
 *
 * <p>Frozen: this reads `tournament_entrant_members`, the copy taken at registration, never
 * `team_members`. A saved team can change the day after it entered, and the people who
 * registered are the people who play.</p>
 */
export async function loadRosterMembers(
    db: Db,
    tournamentId: string,
): Promise<Map<string, RosterMember[]>> {
    const r = await db.prepare(
        `SELECT m.entrant_id, m.user_id, ${USER_DISPLAY_NAME_SQL} AS display_name,
                u.avatar_url AS avatar_url
           FROM tournament_entrant_members m
           JOIN tournament_entrants e ON e.id = m.entrant_id
           LEFT JOIN users u ON u.id = m.user_id
          WHERE e.tournament_id = ?`,
    ).bind(tournamentId).all<{ entrant_id: string; user_id: string; display_name: string; avatar_url: string | null }>();

    const out = new Map<string, RosterMember[]>();
    for (const row of r.results ?? []) {
        const member = { user_id: row.user_id, display_name: row.display_name, avatar_url: row.avatar_url ?? null };
        const list = out.get(row.entrant_id);
        if (list) list.push(member);
        else out.set(row.entrant_id, [member]);
    }
    return out;
}

/**
 * The same rosters as ids alone, for the callers that only need to know WHO.
 *
 * Derived from the query above rather than asking again: two queries over one table are
 * free to drift apart, and then the roster used to seed would stop being the roster shown.
 * The extra cost is a primary-key join the id-only callers do not use, which is nothing.
 */
export async function loadRosters(
    db: Db,
    tournamentId: string,
): Promise<Map<string, string[]>> {
    const full = await loadRosterMembers(db, tournamentId);
    const out = new Map<string, string[]>();
    for (const [entrantId, members] of full) {
        out.set(entrantId, members.map((m) => m.user_id));
    }
    return out;
}

/** One co-organiser, with the name to draw for them. */
export interface ManagerRow {
    user_id: string;
    display_name: string;
    avatar_url: string | null;
}

/**
 * Whether this person may help run this tournament.
 *
 * <p>The guard in `auth.ts` does NOT call this: middleware there reads its own rows with a
 * raw statement and imports nothing from a feature store, which is what keeps it free of
 * the import cycle every other guard would start. This is for the routes and the CLI.</p>
 */
export async function isManager(
    db: Db,
    tournamentId: string,
    userId: string,
): Promise<boolean> {
    const row = await db.prepare(
        `SELECT 1 AS ok FROM tournament_managers WHERE tournament_id = ? AND user_id = ?`,
    ).bind(tournamentId, userId).first<{ ok: number }>();
    return !!row;
}

/**
 * The co-organisers of one tournament, ids AND names.
 *
 * <p>Names for the same reason `loadRosterMembers` carries them: a list of people has to be
 * drawable, and an id cannot be drawn. Ordered by when they were appointed, so the list does
 * not reshuffle itself between reads.</p>
 */
export async function listManagers(db: Db, tournamentId: string): Promise<ManagerRow[]> {
    const r = await db.prepare(
        `SELECT m.user_id, ${USER_DISPLAY_NAME_SQL} AS display_name, u.avatar_url AS avatar_url
           FROM tournament_managers m
           LEFT JOIN users u ON u.id = m.user_id
          WHERE m.tournament_id = ?
          ORDER BY m.added_at, m.user_id`,
    ).bind(tournamentId).all<ManagerRow>();
    return r.results ?? [];
}

/**
 * Everyone already spoken for in this tournament.
 *
 * Only entrants that still occupy a place count: a withdrawn or rejected one frees its
 * players, which is what makes re-registering after a mistake possible.
 */
export async function playersAlreadyEntered(
    db: Db,
    tournamentId: string,
): Promise<Set<string>> {
    const r = await db.prepare(
        `SELECT m.user_id
           FROM tournament_entrant_members m
           JOIN tournament_entrants e ON e.id = m.entrant_id
          WHERE e.tournament_id = ?
            AND e.status IN ('pending','confirmed','waitlist')`,
    ).bind(tournamentId).all<{ user_id: string }>();
    return new Set((r.results ?? []).map((x) => x.user_id));
}

export async function loadBracket(db: Db, tournamentId: string): Promise<BracketMatch[]> {
    const r = await db.prepare(
        `SELECT * FROM tournament_matches WHERE tournament_id = ? ORDER BY round, position`,
    ).bind(tournamentId).all<TournamentMatchRow>();
    return (r.results ?? []).map(toBracketMatch);
}

/** The stored match behind each slot of a bracket that has one: slot id → match id. */
export async function matchIdsOf(db: Db, tournamentId: string): Promise<Map<string, string>> {
    const r = await db.prepare(
        `SELECT id, match_id FROM tournament_matches WHERE tournament_id = ? AND match_id IS NOT NULL`,
    ).bind(tournamentId).all<{ id: string; match_id: string }>();
    return new Map((r.results ?? []).map((x) => [x.id, x.match_id]));
}

export function toBracketMatch(row: TournamentMatchRow): BracketMatch {
    return {
        id: row.id,
        round: row.round,
        position: row.position,
        entrant1Id: row.entrant1_id,
        entrant2Id: row.entrant2_id,
        winnerEntrantId: row.winner_entrant_id,
        status: row.status,
        outcome: row.outcome,
        nextMatchId: row.next_match_id,
        nextSlot: row.next_slot,
    };
}

/**
 * The bracket slot a finished game belongs to, read off the ROOM.
 *
 * Never from the report body. Same rule as `lobbies.competitive`: the server decided this
 * before the game, so the client cannot claim that whatever it just played was a
 * tournament match.
 */
export async function findTournamentMatchForLobby(
    db: Db,
    matchId: string,
): Promise<{ tournamentMatchId: string; tournamentId: string } | null> {
    const row = await db.prepare(
        `SELECT tm.id AS tournament_match_id, tm.tournament_id
           FROM matches m
           JOIN lobbies l  ON l.id = m.lobby_id
           JOIN tournament_matches tm ON tm.id = l.tournament_match_id
          WHERE m.id = ?`,
    ).bind(matchId).first<{ tournament_match_id: string; tournament_id: string }>();
    return row ? { tournamentMatchId: row.tournament_match_id, tournamentId: row.tournament_id } : null;
}

/** The room currently bound to a bracket slot, if one is still open. */
export async function activeLobbyForMatch(
    db: Db,
    tournamentMatchId: string,
): Promise<{ id: string; host_user_id: string; status: string; title: string } | undefined> {
    return db.prepare(
        `SELECT id, host_user_id, status, title FROM lobbies
          WHERE tournament_match_id = ? AND status IN ('open','locked','in_game')
          ORDER BY rowid DESC LIMIT 1`,
    ).bind(tournamentMatchId).first();
}

/**
 * Whether this user is on either side of a bracket slot, by the FROZEN roster.
 *
 * Frozen and not live: a saved team can drop a player the day after entering, and the
 * person who was registered is the person who plays. Reading `team_members` here instead
 * would let a roster change mid-tournament lock somebody out of their own match.
 *
 * Used by the join guard, so it must not care what the entrant's STATUS is: somebody
 * disqualified mid-match still belongs in the room they are already sitting in, and
 * whether the match counts is the bracket's decision, not the door's.
 */
export async function isEntrantMember(
    db: Db,
    tournamentMatchId: string,
    userId: string,
): Promise<boolean> {
    const row = await db.prepare(
        `SELECT 1 AS ok
           FROM tournament_matches tm
           JOIN tournament_entrant_members m
             ON m.entrant_id = tm.entrant1_id OR m.entrant_id = tm.entrant2_id
          WHERE tm.id = ? AND m.user_id = ?
          LIMIT 1`,
    ).bind(tournamentMatchId, userId).first<{ ok: number }>();
    return !!row;
}

/**
 * Which side of a tournament room every entrant member plays on: entrant 1 is Team 1, entrant 2
 * is Team 2. The same join as {@link isEntrantMember}, over the FROZEN rosters, so the side a
 * player is seated on and the door that let him in can never disagree.
 */
export const TOURNAMENT_SIDES_SQL =
    `SELECT m.user_id,
            CASE WHEN m.entrant_id = tm.entrant1_id THEN 1 ELSE 2 END AS side
       FROM tournament_matches tm
       JOIN tournament_entrant_members m
         ON m.entrant_id = tm.entrant1_id OR m.entrant_id = tm.entrant2_id
      WHERE tm.id = ?`;

export async function entrantSidesForMatch(
    db: Db,
    tournamentMatchId: string,
): Promise<Record<string, 1 | 2>> {
    const r = await db.prepare(TOURNAMENT_SIDES_SQL)
        .bind(tournamentMatchId).all<{ user_id: string; side: number }>();
    const out: Record<string, 1 | 2> = {};
    for (const row of r.results ?? []) out[row.user_id] = row.side === 1 ? 1 : 2;
    return out;
}

/**
 * The latest match reported from a room of this bracket slot — what the tournament detail
 * reads to say why a played slot has not moved yet (`pending_report`).
 */
export async function latestReportForSlot(
    db: Db,
    tournamentMatchId: string,
): Promise<string | null> {
    const row = await db.prepare(
        `SELECT m.id
           FROM matches m
           JOIN lobbies l ON l.id = m.lobby_id
          WHERE l.tournament_match_id = ?
          ORDER BY m.created_at DESC, m.rowid DESC
          LIMIT 1`,
    ).bind(tournamentMatchId).first<{ id: string }>();
    return row?.id ?? null;
}

/** Every open room bound to any slot of this tournament — what cancelling has to close. */
export async function openLobbiesForTournament(db: Db, tournamentId: string): Promise<string[]> {
    const r = await db.prepare(
        `SELECT l.id FROM lobbies l
           JOIN tournament_matches tm ON tm.id = l.tournament_match_id
          WHERE tm.tournament_id = ? AND l.status IN ('open','locked','in_game')`,
    ).bind(tournamentId).all<{ id: string }>();
    return (r.results ?? []).map((x) => x.id);
}

/**
 * The public list's condition. It embeds `aliveWhereClause` - the rule both creation caps
 * share - verbatim, so the list cannot hide what the cap still counts (the symptom would be
 * somebody told they own two tournaments while seeing one).
 *
 * Drafts are excluded on purpose: a draft is invisible until its owner opens registration.
 * The owner's OWN drafts come back through `listOwnDrafts`. An ended tournament stays only
 * for its window (`publicWhereClause`): a cancelled one with no game played is the owner's
 * alone (`listMine`), a finished one leaves after a month and stays with who took part.
 */
export const TOURNAMENT_LIST_WHERE = `WHERE ${publicWhereClause('t')}`;

export interface TournamentListRow {
    id: string;
    name: string;
    mod_id: string;
    owner_user_id: string;
    owner_name?: string | null;
    format: TournamentFormat;
    team_source: TeamSource;
    entry_mode: 'open' | 'approval';
    status: TournamentStatus;
    capacity: number;
    confirmed_count: number;
    entrant_count: number;
    pending_count: number;
    /** 1 when a game of it was played - what keeps it from ever being deleted. */
    has_games: number;
    visibility: TournamentVisibility;
    created_at: string;
    last_activity_at: string;
    starts_at: string | null;
    finished_at: string | null;
    /** Who won it, by the name the bracket shows. Null while it is played. */
    winner_name: string | null;
}

export const LIST_COLUMNS = `
    t.id, t.name, t.mod_id, t.owner_user_id, t.format, t.team_source, t.entry_mode,
    t.status, t.capacity, t.confirmed_count, t.created_at, t.last_activity_at, t.visibility,
    t.starts_at, t.finished_at,
    (SELECT ${USER_DISPLAY_NAME_SQL} FROM users u WHERE u.id = t.owner_user_id) AS owner_name,
    (SELECT e.display_name FROM tournament_entrants e WHERE e.id = t.winner_entrant_id) AS winner_name,
    (SELECT COUNT(*) FROM tournament_entrants e
      WHERE e.tournament_id = t.id
        AND e.status IN ('pending','confirmed','waitlist')) AS entrant_count,
    -- Applications waiting on the owner. Counted here so the launcher's list can say "2
    -- requests" on the row instead of making somebody open every tournament to find out;
    -- it is a property of the tournament and not of the viewer, so the shared anonymous
    -- memo over this list stays anonymous.
    (SELECT COUNT(*) FROM tournament_entrants e
      WHERE e.tournament_id = t.id
        AND e.status = 'pending') AS pending_count,
    -- A property of the tournament, not of the viewer: the launcher offers Delete only on one
    -- with no game, and the server refuses the rest anyway.
    CASE WHEN ${playedSql('t')} THEN 1 ELSE 0 END AS has_games`;

/**
 * The ORDER of every list: live tournaments first, then ended ones, newest activity first within
 * each. Finished tournaments stay listed for good (2026-11-13), so without the first key a busy
 * history would push a tournament taking registrations off the 50-row page.
 */
export const LIST_ORDER =
    `ORDER BY CASE WHEN t.status IN ('finished','cancelled','abandoned') THEN 1 ELSE 0 END,
              t.last_activity_at DESC`;

/** The public list: live first, drafts and private ones excluded, stale ones already gone. */
export async function listTournaments(db: Db, limit: number): Promise<TournamentListRow[]> {
    const r = await db.prepare(
        `SELECT ${LIST_COLUMNS}
           FROM tournaments t
           ${TOURNAMENT_LIST_WHERE}
          ${LIST_ORDER}
          LIMIT ?`,
    ).bind(limit).all<TournamentListRow>();
    return r.results ?? [];
}

/**
 * The caller's own drafts, which the public list deliberately hides.
 *
 * Without this the create-then-open flow is broken: a tournament is born `draft`, the
 * list drops drafts, and the person who just made one cannot find it to open it. Kept as
 * a separate cheap query rather than folded into the list so the list's memo can stay
 * anonymous — the same split `/stats/community` uses for its per-user flag.
 */
export async function listOwnDrafts(db: Db, userId: string): Promise<TournamentListRow[]> {
    const r = await db.prepare(
        `SELECT ${LIST_COLUMNS}
           FROM tournaments t
          WHERE t.owner_user_id = ? AND t.status = 'draft' AND ${aliveWhereClause('t')}
          ORDER BY t.created_at DESC
          LIMIT 20`,
    ).bind(userId).all<TournamentListRow>();
    return r.results ?? [];
}

/**
 * The tournaments only the caller sees, outside the anonymous memo for the reason
 * `listOwnDrafts` is:
 *
 * - their own cancelled or abandoned ones with no game played, for the week before the sweep
 *   deletes them (2026-11-11);
 * - every PRIVATE tournament they own, help run or are entered in (2026-11-13), under the same
 *   windows the public list applies (`listedWhereClause`) - so a finished private one stays with
 *   them for good, exactly as a finished public one stays with everybody.
 *
 * A finished PUBLIC tournament is no longer here: it never leaves the public list now.
 *
 * Binds: the user id four times.
 */
export const MINE_SQL =
    `SELECT ${LIST_COLUMNS}
       FROM tournaments t
      WHERE (t.owner_user_id = ?
             AND t.status IN ('cancelled','abandoned')
             AND NOT ${playedSql('t')}
             AND julianday('now') - julianday(COALESCE(t.cancelled_at, t.abandoned_at, t.last_activity_at))
                 <= ${UNPLAYED_KEEP_DAYS})
         OR (t.visibility = 'private'
             AND ${listedWhereClause('t')}
             AND ${memberOfSql('t')})
      ${LIST_ORDER}
      LIMIT 50`;

export async function listMine(db: Db, userId: string): Promise<TournamentListRow[]> {
    const r = await db.prepare(MINE_SQL).bind(userId, userId, userId, userId).all<TournamentListRow>();
    return r.results ?? [];
}

/**
 * What the list needs to know about one player: the tournaments they are still in, and whether a
 * match of theirs is waiting. The list itself is one anonymous payload shared by everybody, which
 * is why this is a query of its own and never part of the memo.
 *
 * `alert` is 'play' when both sides are known and no room exists, or the room is the player's own,
 * and 'join' when the rival opened it. A room is the open lobby bound to that bracket slot, the
 * same test the tournament detail draws. `round` is the round of that match, so the list can say
 * which one is waiting.
 */
export const MY_ENTRIES_SQL =
    `SELECT e.tournament_id, t.bracket_size,
            (SELECT MIN(tm.round) FROM tournament_matches tm
              WHERE tm.tournament_id = e.tournament_id AND tm.status = 'pending'
                AND (tm.entrant1_id = e.id OR tm.entrant2_id = e.id)
                AND tm.entrant1_id IS NOT NULL AND tm.entrant2_id IS NOT NULL) AS round,
            (SELECT CASE WHEN l.id IS NOT NULL AND l.host_user_id <> ? THEN 'join' ELSE 'play' END
               FROM tournament_matches tm
               LEFT JOIN lobbies l ON l.tournament_match_id = tm.id AND l.status <> 'closed'
              WHERE tm.tournament_id = e.tournament_id AND tm.status = 'pending'
                AND (tm.entrant1_id = e.id OR tm.entrant2_id = e.id)
                AND tm.entrant1_id IS NOT NULL AND tm.entrant2_id IS NOT NULL
              ORDER BY tm.round
              LIMIT 1) AS alert
       FROM tournament_entrant_members m
       JOIN tournament_entrants e ON e.id = m.entrant_id
       JOIN tournaments t ON t.id = e.tournament_id
      WHERE m.user_id = ?
        AND e.status IN ('confirmed','pending','waitlist')
        AND t.status IN ('registration','ready','running')
        AND ${aliveWhereClause('t')}`;

export interface MyEntryRow {
    tournament_id: string;
    alert: 'play' | 'join' | null;
    /** The round of the match that waits, and how many the bracket has; null when none waits. */
    round: number | null;
    rounds_total: number | null;
}

export async function listMyEntries(db: Db, userId: string): Promise<MyEntryRow[]> {
    const r = await db.prepare(MY_ENTRIES_SQL).bind(userId, userId)
        .all<Omit<MyEntryRow, 'rounds_total'> & { bracket_size: number | null }>();
    return (r.results ?? []).map((e) => ({
        tournament_id: e.tournament_id,
        alert: e.alert,
        round: e.round,
        rounds_total: e.round !== null && e.bracket_size ? Math.log2(e.bracket_size) : null,
    }));
}

/**
 * Ratings for seeding, for exactly the users asked about, through the same helper every rating
 * reader uses. A player with no rated match at all is left out, and seeding reads that as the
 * default.
 */
export async function ratingsFor(
    db: Db,
    userIds: readonly string[],
    mode: 'default' | 'team',
): Promise<Map<string, { rating: number; rd: number }>> {
    const out = new Map<string, { rating: number; rd: number }>();
    if (userIds.length === 0) return out;
    const eff = await effectiveRatings(db, userIds, mode);
    for (const [id, r] of eff) {
        if (r.source === 'default') continue;
        out.set(id, { rating: r.rating, rd: r.rd });
    }
    return out;
}


// ---------------------------------------------------------------- writes

/**
 * Stamp that somebody still cares about this tournament.
 *
 * Cheap, idempotent, and safe to call more often than strictly needed — the failure mode
 * is one-sided. Forgetting it archives a live tournament; calling it twice costs a write.
 */
export async function touch(db: Db, tournamentId: string): Promise<void> {
    await db.prepare(
        `UPDATE tournaments SET last_activity_at = datetime('now') WHERE id = ?`,
    ).bind(tournamentId).run();
}

/**
 * Take one seat, or find out there was not one.
 *
 * `changes === 0` means full, closed, or gone — the caller does not need to know which,
 * because in every case the answer to the registration is the waitlist. This is the
 * project's own race-safe idiom (see the claims in `matches/rest.ts`) and the reason
 * `confirmed_count` is denormalised at all.
 */
export async function claimSeat(db: Db, tournamentId: string): Promise<boolean> {
    const r = await db.prepare(
        `UPDATE tournaments
            SET confirmed_count = confirmed_count + 1,
                last_activity_at = datetime('now')
          WHERE id = ?
            AND status = 'registration'
            AND confirmed_count < capacity`,
    ).bind(tournamentId).run();
    return r.changes > 0;
}

/**
 * Give a seat back.
 *
 * Floored at zero in SQL rather than trusted to stay positive: the count is denormalised,
 * and a denormalised counter that can go negative turns one lost update into a tournament
 * that can never fill again.
 */
export async function releaseSeat(db: Db, tournamentId: string): Promise<void> {
    await db.prepare(
        `UPDATE tournaments
            SET confirmed_count = MAX(0, confirmed_count - 1),
                last_activity_at = datetime('now')
          WHERE id = ?`,
    ).bind(tournamentId).run();
}

/** Write a generated bracket. One transaction: a half-inserted bracket is unplayable. */
export async function insertBracket(
    db: Db,
    tournamentId: string,
    matches: readonly BracketMatch[],
): Promise<void> {
    // Parents before children would violate the self-referencing FK on next_match_id, so
    // insert the links empty and fill them in a second pass inside the same transaction.
    const inserts = matches.map((m) => db.prepare(
        `INSERT INTO tournament_matches
             (id, tournament_id, round, position, entrant1_id, entrant2_id,
              winner_entrant_id, status, outcome, decided_by, decided_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
        m.id, tournamentId, m.round, m.position, m.entrant1Id, m.entrant2Id,
        m.winnerEntrantId, m.status, m.outcome,
        m.status === 'bye' ? 'bye' : null,
        m.status === 'bye' ? new Date().toISOString().replace('T', ' ').slice(0, 19) : null,
    ));

    const links = matches
        .filter((m) => m.nextMatchId !== null)
        .map((m) => db.prepare(
            `UPDATE tournament_matches SET next_match_id = ?, next_slot = ? WHERE id = ?`,
        ).bind(m.nextMatchId, m.nextSlot, m.id));

    await db.batch([...inserts, ...links]);
}

/**
 * Apply structural updates from the pure bracket module.
 *
 * Only ever sets the columns the bracket owns. `decided_by`, `decided_at` and `match_id`
 * are the caller's, because they are facts about who reported and when — which is why
 * `BracketUpdate` does not carry them.
 */
export async function applyMatchUpdates(
    db: Db,
    updates: readonly BracketUpdate[],
): Promise<void> {
    if (updates.length === 0) return;
    await db.batch(updates.map((u) => db.prepare(
        `UPDATE tournament_matches
            SET entrant1_id = ?, entrant2_id = ?, winner_entrant_id = ?,
                status = ?, outcome = ?
          WHERE id = ?`,
    ).bind(
        u.entrant1Id ?? null, u.entrant2Id ?? null, u.winnerEntrantId ?? null,
        u.status ?? 'pending', u.outcome ?? null, u.id,
    )));
}

/**
 * Claim a bracket slot for a decided game, the way `matches/rest.ts` claims a match row.
 *
 * `false` means somebody got there first — a resent report, or a late reading arriving
 * beside the original. The caller stops rather than advancing twice, which in a bracket
 * would seat the same winner in two rounds.
 */
export async function claimMatchResult(
    db: Db,
    tournamentMatchId: string,
    winnerEntrantId: string,
    outcome: 'played' | 'walkover' | 'dq',
    decidedBy: string,
    matchId: string | null,
): Promise<boolean> {
    const r = await db.prepare(
        `UPDATE tournament_matches
            SET status = 'done', outcome = ?, winner_entrant_id = ?,
                match_id = ?, decided_by = ?, decided_at = datetime('now')
          WHERE id = ? AND status = 'pending'`,
    ).bind(outcome, winnerEntrantId, matchId, decidedBy, tournamentMatchId).run();
    return r.changes > 0;
}

export async function recordMatchGame(
    db: Db,
    tournamentMatchId: string,
    matchId: string,
    winnerEntrantId: string,
    gameNo = 1,
): Promise<void> {
    await db.prepare(
        `INSERT OR IGNORE INTO tournament_match_games
             (tournament_match_id, match_id, game_no, winner_entrant_id)
         VALUES (?, ?, ?, ?)`,
    ).bind(tournamentMatchId, matchId, gameNo, winnerEntrantId).run();
}

/**
 * Mark a running tournament finished. Whether it was THIS call that did it: the final can be
 * reported twice, and what happens once on finishing hangs from the answer. Only
 * `closeTournament` (finish.ts) calls it.
 */
export async function finishTournament(
    db: Db,
    tournamentId: string,
    championEntrantId: string | null,
): Promise<boolean> {
    const r = await db.prepare(
        `UPDATE tournaments
            SET status = 'finished', finished_at = datetime('now'),
                last_activity_at = datetime('now'), winner_entrant_id = ?
          WHERE id = ? AND status = 'running'`,
    ).bind(championEntrantId, tournamentId).run();
    return r.changes > 0;
}

/** Write down the badges of a finished tournament, over any left by a final since voided. */
export async function saveFinalRatings(
    db: Db,
    tournamentId: string,
    final: ReadonlyMap<string, { rank: number; rating: number }>,
): Promise<void> {
    const mine = `entrant_id IN (SELECT id FROM tournament_entrants WHERE tournament_id = ?)`;
    await db.batch([
        db.prepare(
            `UPDATE tournament_entrant_members SET final_rating = NULL, final_rank = NULL WHERE ${mine}`,
        ).bind(tournamentId),
        ...[...final].map(([userId, f]) => db.prepare(
            `UPDATE tournament_entrant_members SET final_rating = ?, final_rank = ?
              WHERE user_id = ? AND ${mine}`,
        ).bind(f.rating, f.rank, userId, tournamentId)),
        db.prepare(`UPDATE tournaments SET final_ratings_at = datetime('now') WHERE id = ?`)
            .bind(tournamentId),
    ]);
}

/** The badges written down for one tournament, by player. `finalRatingsOf` is the way to read them. */
export async function loadFinalRatings(
    db: Db,
    tournamentId: string,
): Promise<Map<string, { rank: number; rating: number }>> {
    const r = await db.prepare(
        `SELECT m.user_id, m.final_rank, m.final_rating
           FROM tournament_entrant_members m
           JOIN tournament_entrants e ON e.id = m.entrant_id
          WHERE e.tournament_id = ? AND m.final_rank > 0 AND m.final_rating IS NOT NULL`,
    ).bind(tournamentId).all<{ user_id: string; final_rank: number; final_rating: number }>();
    return new Map((r.results ?? []).map((x) => [x.user_id, { rank: x.final_rank, rating: x.final_rating }]));
}

export interface NewTournament {
    id: string;
    name: string;
    modId: string;
    ownerUserId: string;
    format: TournamentFormat;
    teamSource: TeamSource;
    entryMode: 'open' | 'approval';
    capacity: number;
    /** Absent = public. */
    visibility?: TournamentVisibility;
    /** Required for a private tournament, ignored for a public one. */
    inviteCode?: string | null;
    /** As `readStartsAt` and `readNote` (schedule.ts) give them. */
    startsAt?: string | null;
    note?: string | null;
}

export async function insertTournament(db: Db, t: NewTournament): Promise<void> {
    await db.prepare(
        `INSERT INTO tournaments (id, name, mod_id, owner_user_id, format, team_source,
                                  entry_mode, capacity, status, visibility, invite_code,
                                  starts_at, note)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)`,
    ).bind(
        t.id, t.name, t.modId, t.ownerUserId, t.format, t.teamSource, t.entryMode, t.capacity,
        t.visibility === 'private' ? 'private' : 'public',
        t.visibility === 'private' ? (t.inviteCode ?? null) : null,
        t.startsAt ?? null, t.note ?? null,
    ).run();
}

/** Whether the user is the tournament's owner, a co-organiser or one of its entrants. */
export async function isMemberOf(db: Db, tournamentId: string, userId: string): Promise<boolean> {
    const row = await db.prepare(
        `SELECT 1 AS ok FROM tournaments t WHERE t.id = ? AND ${memberOfSql('t')}`,
    ).bind(tournamentId, userId, userId, userId).first<{ ok: number }>();
    return !!row;
}

/** The private tournament an invite code opens, or undefined. Codes compare exactly. */
export async function getByInviteCode(db: Db, code: string): Promise<TournamentRow | undefined> {
    return db.prepare(
        `SELECT * FROM tournaments WHERE invite_code = ? AND visibility = 'private'`,
    ).bind(code).first<TournamentRow>();
}

/**
 * Whether one tournament may be shown to this caller: a public one to anybody, a private one to
 * its members and to whoever brings its invite code.
 */
export async function maySee(
    db: Db,
    t: Pick<TournamentRow, 'id' | 'visibility' | 'invite_code'>,
    userId: string | undefined,
    code: string | undefined,
): Promise<boolean> {
    if (t.visibility !== 'private') return true;
    if (code && t.invite_code && code === t.invite_code) return true;
    return !!userId && await isMemberOf(db, t.id, userId);
}

export interface NewEntrant {
    id: string;
    tournamentId: string;
    kind: 'solo' | 'team';
    teamId: string | null;
    displayName: string;
    captainUserId: string;
    status: EntrantStatus;
}

/**
 * Register an entrant and freeze its roster, in one transaction.
 *
 * The two writes are inseparable: an entrant with no roster rows is a bracket slot nobody
 * can be matched into, and it would pass every later check because the roster is only ever
 * read by joining. Half of this write is worse than none of it.
 */
export async function insertEntrant(
    db: Db,
    e: NewEntrant,
    memberIds: readonly string[],
): Promise<void> {
    await db.batch([
        db.prepare(
            `INSERT INTO tournament_entrants
                 (id, tournament_id, kind, team_id, display_name, captain_user_id, status)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).bind(e.id, e.tournamentId, e.kind, e.teamId, e.displayName, e.captainUserId, e.status),
        ...memberIds.map((uid) => db.prepare(
            `INSERT INTO tournament_entrant_members (entrant_id, user_id) VALUES (?, ?)`,
        ).bind(e.id, uid)),
        db.prepare(
            `UPDATE tournaments SET last_activity_at = datetime('now') WHERE id = ?`,
        ).bind(e.tournamentId),
    ]);
}

export async function getEntrant(db: Db, entrantId: string): Promise<EntrantRow | undefined> {
    return db.prepare(
        `SELECT * FROM tournament_entrants WHERE id = ?`,
    ).bind(entrantId).first<EntrantRow>();
}

/**
 * Move an entrant between statuses, but only from the status the caller believed it was in.
 *
 * The `expected` guard is the same conditional-claim idiom as `claimSeat` and
 * `claimMatchResult`: accepting a withdrawal twice would release two seats for one
 * entrant, and a denormalised counter that drifts down is how a tournament becomes
 * impossible to fill.
 */
export async function setEntrantStatus(
    db: Db,
    entrantId: string,
    next: EntrantStatus,
    expected: readonly EntrantStatus[],
): Promise<boolean> {
    const marks = expected.map(() => '?').join(',');
    const r = await db.prepare(
        `UPDATE tournament_entrants SET status = ?
          WHERE id = ? AND status IN (${marks})`,
    ).bind(next, entrantId, ...expected).run();
    return r.changes > 0;
}

/** Write a whole seeding at once. Partial seeding is what makes `generateBracket` throw. */
export async function setSeeds(
    db: Db,
    tournamentId: string,
    seeds: readonly { entrantId: string; seed: number }[],
): Promise<void> {
    await db.batch([
        ...seeds.map((s) => db.prepare(
            `UPDATE tournament_entrants SET seed = ? WHERE id = ? AND tournament_id = ?`,
        ).bind(s.seed, s.entrantId, tournamentId)),
        db.prepare(
            `UPDATE tournaments SET last_activity_at = datetime('now') WHERE id = ?`,
        ).bind(tournamentId),
    ]);
}

/**
 * Move a tournament between statuses, from an expected one, stamping the right timestamp.
 *
 * `expected` again, for the same reason: two clicks on Start must not generate the bracket
 * twice, and `insertBracket` would happily write a second one.
 */
export async function setTournamentStatus(
    db: Db,
    tournamentId: string,
    next: TournamentStatus,
    expected: readonly TournamentStatus[],
    stampColumn?: 'registration_opened_at' | 'started_at' | 'cancelled_at',
): Promise<boolean> {
    const marks = expected.map(() => '?').join(',');
    const stamp = stampColumn ? `, ${stampColumn} = datetime('now')` : '';
    const r = await db.prepare(
        `UPDATE tournaments
            SET status = ?, last_activity_at = datetime('now')${stamp}
          WHERE id = ? AND status IN (${marks})`,
    ).bind(next, tournamentId, ...expected).run();
    return r.changes > 0;
}

/** Record the bracket size once the bracket exists, for readers that render rounds. */
export async function setBracketSize(db: Db, tournamentId: string, size: number): Promise<void> {
    await db.prepare(
        `UPDATE tournaments SET bracket_size = ? WHERE id = ?`,
    ).bind(size, tournamentId).run();
}

/** Rename / retune before the bracket exists. Capacity is clamped by the route, not here. */
/**
 * Appoint a co-organiser. Idempotent: appointing somebody twice is not an error, it is a
 * second click, and `INSERT OR IGNORE` says so without a read first.
 *
 * <p>Batched with the activity stamp, the way `insertEntrant` is: somebody arranging who
 * runs their tournament is somebody who still cares about it, and a tournament that goes
 * stale while being organised would be archived out from under them.</p>
 */
export async function insertManager(
    db: Db,
    tournamentId: string,
    userId: string,
    addedBy: string,
): Promise<void> {
    await db.batch([
        db.prepare(
            `INSERT OR IGNORE INTO tournament_managers (tournament_id, user_id, added_by)
             VALUES (?, ?, ?)`,
        ).bind(tournamentId, userId, addedBy),
        db.prepare(
            `UPDATE tournaments SET last_activity_at = datetime('now') WHERE id = ?`,
        ).bind(tournamentId),
    ]);
}

/**
 * Take it away again. Returns whether there was anything to take, so a route can answer
 * honestly rather than reporting success for somebody who was never appointed.
 */
export async function deleteManager(
    db: Db,
    tournamentId: string,
    userId: string,
): Promise<boolean> {
    const r = await db.prepare(
        `DELETE FROM tournament_managers WHERE tournament_id = ? AND user_id = ?`,
    ).bind(tournamentId, userId).run();
    return r.changes > 0;
}

export async function updateTournamentSettings(
    db: Db,
    tournamentId: string,
    fields: {
        name?: string; capacity?: number; entryMode?: 'open' | 'approval';
        startsAt?: string | null; note?: string | null;
    },
): Promise<void> {
    const sets: string[] = [];
    const binds: unknown[] = [];
    if (fields.name !== undefined) { sets.push('name = ?'); binds.push(fields.name); }
    if (fields.capacity !== undefined) { sets.push('capacity = ?'); binds.push(fields.capacity); }
    if (fields.entryMode !== undefined) { sets.push('entry_mode = ?'); binds.push(fields.entryMode); }
    if (fields.startsAt !== undefined) { sets.push('starts_at = ?'); binds.push(fields.startsAt); }
    if (fields.note !== undefined) { sets.push('note = ?'); binds.push(fields.note); }
    if (sets.length === 0) return;
    await db.prepare(
        `UPDATE tournaments SET ${sets.join(', ')}, last_activity_at = datetime('now') WHERE id = ?`,
    ).bind(...binds, tournamentId).run();
}

/**
 * Delete a tournament its owner asked to delete - only a draft, cancelled or abandoned one with
 * no game played. ONE conditional statement, so the rule is checked where the row dies: the
 * route reads first to answer with the right reason, and this is what holds if something
 * changed in between. The children go by `ON DELETE CASCADE` (entrants and their rosters,
 * bracket slots, co-organisers). Returns whether it was deleted.
 *
 * Rooms keep a `tournament_match_id` with no foreign key; a closed room pointing at a slot
 * that no longer exists is cleared afterwards, which is cosmetic.
 */
export async function deleteTournament(db: Db, tournamentId: string): Promise<boolean> {
    const slots = await db.prepare(
        `SELECT id FROM tournament_matches WHERE tournament_id = ?`,
    ).bind(tournamentId).all<{ id: string }>();
    const statuses = DELETABLE_STATUSES.map((s) => `'${s}'`).join(',');
    const r = await db.prepare(
        `DELETE FROM tournaments
          WHERE id = ? AND status IN (${statuses}) AND NOT ${playedSql('tournaments')}`,
    ).bind(tournamentId).run();
    if (r.changes === 0) return false;
    await unlinkRooms(db, (slots.results ?? []).map((s) => s.id));
    return true;
}

/** Clear the slot a room pointed at, after its tournament is gone. */
export async function unlinkRooms(db: Db, slotIds: readonly string[]): Promise<void> {
    if (slotIds.length === 0) return;
    await db.prepare(
        `UPDATE lobbies SET tournament_match_id = NULL
          WHERE tournament_match_id IN (${slotIds.map(() => '?').join(',')})`,
    ).bind(...slotIds).run();
}

/** Whether a game of this tournament was played (see `playedSql`). */
export async function hasGames(db: Db, tournamentId: string): Promise<boolean> {
    const row = await db.prepare(
        `SELECT CASE WHEN ${playedSql('t')} THEN 1 ELSE 0 END AS played FROM tournaments t WHERE t.id = ?`,
    ).bind(tournamentId).first<{ played: number }>();
    return (row?.played ?? 0) === 1;
}

/** The startup sweep's deletion: every tournament `dueForDeletionWhereClause` names. */
export async function deleteDue(db: Db): Promise<string[]> {
    const due = await db.prepare(
        `SELECT t.id FROM tournaments t WHERE ${dueForDeletionWhereClause('t')}`,
    ).bind().all<{ id: string }>();
    const deleted: string[] = [];
    for (const { id } of due.results ?? []) {
        if (await deleteTournament(db, id)) deleted.push(id);
    }
    return deleted;
}

/**
 * Archive every tournament that has gone quiet.
 *
 * Called once at startup. Deliberately NOT on a timer: staleness is already honoured by
 * the list query and both caps, so this only makes the stored status agree with what
 * players have been seeing. See `lifecycle.ts`.
 *
 * Returns the ids it archived so the caller can close their bound rooms and log them.
 */
export async function archiveStale(db: Db, staleClause: string): Promise<string[]> {
    const doomed = await db.prepare(
        `SELECT t.id FROM tournaments t WHERE ${staleClause}`,
    ).bind().all<{ id: string }>();
    const ids = (doomed.results ?? []).map((r) => r.id);
    if (ids.length === 0) return [];

    await db.batch(ids.map((id) => db.prepare(
        `UPDATE tournaments
            SET status = 'abandoned', abandoned_at = datetime('now')
          WHERE id = ? AND status NOT IN ('finished','cancelled','abandoned')`,
    ).bind(id)));
    return ids;
}
