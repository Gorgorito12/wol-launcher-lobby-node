/**
 * GET /lobbies/:id/live — a room as somebody OUTSIDE it may see it (the launcher's "See match"
 * window, design 99). A read model, never a join: none of the four doors that keep a stranger out
 * of a room (in-game joins, bracket-only rooms, zero spectator seats, the member-only socket)
 * opens for it.
 *
 * <p>What it carries: the room's facts, who is in it (from the DATABASE, so it survives a
 * restart) with their ratings through the same redactor every public payload uses, and, once the
 * match is stored, the result — winner side, each player's civilization, duration. What it never
 * carries: chat, a password hash, a Radmin address, an in-game name. A closed room answers from
 * its stored match for 24 hours, then 404.</p>
 *
 * <p>While a match is under way it also says what the launcher's Friends window draws (design
 * 168): the chance each side had when it started, how often the two have beaten each other, how
 * long such a match usually lasts and who has closed his game. Each is left out when it is not
 * known, and none depends on who is asking.</p>
 *
 * <p><b>A private tournament's room answers exactly like a missing id</b> to anybody who may not
 * see the tournament. The gate runs BEFORE the memo, and the memo holds only what every permitted
 * viewer sees alike.</p>
 */
import type { Db } from '../db';
import { DURATION_UNTRUSTED_DECIDERS } from '../achievements/rules';
import { effectiveRatings } from '../elo/ladder';
import { isInPlacement } from '../elo/placement';
import { publicRatingsFor } from '../elo/placementPrivacy';
import { LOSS_AT, WIN_AT } from '../elo/ratability';
import { getTournament, maySee } from '../tournaments/store';
import { roomOdds, type OddsPlayer, type RoomOdds } from './roomTeams';

/** How long a closed room can still be watched (its result). */
export const CLOSED_VISIBLE_MS = 24 * 60 * 60 * 1000;

/** How long one answer is reused for everybody asking about the same room. */
export const LIVE_MEMO_MS = 3000;

/** A match shorter than this says nothing about how long one lasts. */
export const USUAL_MIN_SECONDS = 5 * 60;
/** Fewer matches than this and the usual length would be made up. */
export const USUAL_MIN_MATCHES = 20;
export const USUAL_WINDOW_DAYS = 90;
/** How long the usual length of one mod and size is kept before it is worked out again. */
export const USUAL_MEMO_MS = 60 * 60 * 1000;

export type LivePhase = 'waiting' | 'playing' | 'ended';

export interface LiveMember {
    id: string;
    display_name: string;
    discord_username: string;
    avatar_url: string | null;
    role: 'player' | 'spectator';
    team: 1 | 2 | null;
    ready: boolean;
    rating?: number;
    games_played: number;
    rating_team?: number;
    games_played_team: number;
}

export interface LiveResultPlayer {
    id: string;
    display_name: string;
    avatar_url: string | null;
    team: number;
    civ: string | null;
    result: number;
}

export interface LiveResult {
    match_id: string;
    ended_at: string;
    duration_seconds: number;
    rated: boolean | null;
    decided_by: string | null;
    players: LiveResultPlayer[];
}

/** What the room keeps in memory about its running match (LobbyRoom.liveFacts). */
export interface LiveRoomFacts {
    playingSeats: number;
    /** Who started it, with the figures the room was showing. */
    players: readonly OddsPlayer[];
    /** Who has closed his game since. */
    left: readonly string[];
}

/** Rated 1v1s between the two players of a 1v1 room. */
export interface LiveHeadToHead {
    a: string;
    b: string;
    a_wins: number;
    b_wins: number;
}

export interface LiveBody {
    id: string;
    title: string;
    mod_id: string;
    competitive: boolean;
    max_players: number;
    spectator_slots: number;
    game_rules: number;
    /** A room for the host's friends (migration 0038). Additive. */
    friends_only: boolean;
    status: string;
    phase: LivePhase;
    started_at: string | null;
    tournament_id: string | null;
    tournament_match_id: string | null;
    members: LiveMember[];
    result: LiveResult | null;
    /** The chance each side had when it started; `hidden_reason` says why there is none. */
    odds?: RoomOdds;
    head_to_head?: LiveHeadToHead;
    /** The usual length of a match of this mod with this many players. */
    usual_seconds?: number;
    /** The players who have closed their game. Absent when the server cannot know. */
    left?: string[];
}

export interface LiveLobbyRow {
    id: string;
    title: string;
    mod_id: string;
    competitive: number;
    max_players: number;
    spectator_slots: number;
    game_rules: number | null;
    friends_only: number | null;
    status: string;
    started_at: string | null;
    closed_at: string | null;
    tournament_match_id: string | null;
    tournament_id: string | null;
}

/** The lobby row with the tournament it belongs to, or undefined. */
export async function loadLiveLobby(db: Db, lobbyId: string): Promise<LiveLobbyRow | undefined> {
    return db.prepare(
        `SELECT l.id, l.title, l.mod_id, l.competitive, l.max_players, l.spectator_slots, l.game_rules,
                l.friends_only, l.status, l.started_at, l.closed_at, l.tournament_match_id,
                (SELECT tm.tournament_id FROM tournament_matches tm WHERE tm.id = l.tournament_match_id) AS tournament_id
           FROM lobbies l WHERE l.id = ?`,
    ).bind(lobbyId).first<LiveLobbyRow>();
}

/** SQLite's "YYYY-MM-DD HH:MM:SS" (UTC) or ISO, as milliseconds; NaN when unreadable. */
function utcMs(text: string | null): number {
    if (!text) return NaN;
    const iso = text.includes('T') ? text : text.replace(' ', 'T') + 'Z';
    return Date.parse(iso);
}

/** Whether a closed room is still within its 24 hours. A room never closed always is. */
export function stillVisible(row: Pick<LiveLobbyRow, 'status' | 'closed_at'>, nowMs: number): boolean {
    if (row.status !== 'closed') return true;
    const closed = utcMs(row.closed_at);
    return Number.isFinite(closed) && nowMs - closed <= CLOSED_VISIBLE_MS;
}

/**
 * Whether this caller may watch this room: it exists, a closed one is within its 24 hours, and a
 * private tournament's room only for whoever may see that tournament (owner, co-organiser,
 * entrant, or the code). Every refusal is the same answer as a missing id.
 */
export async function mayWatch(
    db: Db, row: LiveLobbyRow | undefined, userId: string | undefined, code: string | undefined, nowMs: number,
): Promise<{ ok: boolean; private: boolean }> {
    if (!row || !stillVisible(row, nowMs)) return { ok: false, private: false };
    if (!row.tournament_id) return { ok: true, private: false };
    const t = await getTournament(db, row.tournament_id);
    if (!t) return { ok: true, private: false };
    const allowed = await maySee(db, t, userId, code);
    return { ok: allowed, private: t.visibility === 'private' };
}

/**
 * The players of the running match when the room's memory is gone (the server restarted): whoever
 * is still in it, as long as nobody is missing. With a player gone the chance would be another
 * one, so it is not worked out at all.
 */
async function playersFromMembers(
    db: Db, playingSeats: number, members: readonly { user_id: string; role: string; team: number | null }[], nowMs: number,
): Promise<OddsPlayer[] | null> {
    const playing = members.filter((m) => m.role !== 'spectator');
    if (playing.length !== playingSeats) return null;
    const ids = playing.map((m) => m.user_id);
    const [solo, team] = await Promise.all([
        effectiveRatings(db, ids, 'default', nowMs), effectiveRatings(db, ids, 'team', nowMs),
    ]);
    return playing.map((m) => {
        const s = solo.get(m.user_id)!, t = team.get(m.user_id)!;
        return {
            id: m.user_id, team: m.team === 1 || m.team === 2 ? m.team : null,
            rating: s.rating, rd: s.rd, ratingTeam: t.rating, rdTeam: t.rd,
            inPlacement: isInPlacement(s.games_played, 'default'),
            inPlacementTeam: isInPlacement(t.games_played, 'team'),
        };
    });
}

/** Rated 1v1s between two players, counted as the profile counts them (src/stats/standing.ts). */
async function headToHead(db: Db, a: string, b: string): Promise<LiveHeadToHead | null> {
    const r = await db.prepare(
        `SELECT SUM(CASE WHEN x.result >= ? THEN 1 ELSE 0 END) AS a_wins,
                SUM(CASE WHEN x.result <= ? THEN 1 ELSE 0 END) AS b_wins
           FROM match_participants x
           JOIN matches m ON m.id = x.match_id
           JOIN match_participants y ON y.match_id = m.id AND y.user_id = ?
          WHERE x.user_id = ? AND m.rated = 1 AND COALESCE(m.rating_mode, 'default') = 'default'`,
    ).bind(WIN_AT, LOSS_AT, b, a).first<{ a_wins: number | null; b_wins: number | null }>();
    const aWins = r?.a_wins ?? 0, bWins = r?.b_wins ?? 0;
    return aWins + bWins > 0 ? { a, b, a_wins: aWins, b_wins: bWins } : null;
}

/** The usual length by mod and size, null where there are too few matches to say. */
const usual = new Map<string, { at: number; seconds: number | null }>();

/** Tests only: another database is another history. */
export function forgetUsualSecondsForTests(): void {
    usual.clear();
}

/** The median of what such matches lasted, or null. Read at most once an hour per mod and size. */
export async function usualSeconds(db: Db, modId: string, players: number, nowMs: number): Promise<number | null> {
    if (players < 2) return null;
    const key = `${modId}|${players}`;
    const kept = usual.get(key);
    if (kept && nowMs - kept.at < USUAL_MEMO_MS) return kept.seconds;
    const untrusted = [...DURATION_UNTRUSTED_DECIDERS];
    const rows = (await db.prepare(
        // A match somebody won, by itself: a forfeit or an operator's verdict carries the time it
        // was decided at, not the time a match takes.
        `SELECT m.duration_seconds AS s
           FROM matches m
          WHERE m.mod_id = ? AND m.created_at >= datetime(?, 'unixepoch', '-${USUAL_WINDOW_DAYS} days')
            AND m.duration_seconds > ?
            AND COALESCE(m.decided_by, '') NOT IN (${untrusted.map(() => '?').join(', ')})
            AND (SELECT COUNT(*) FROM match_participants p WHERE p.match_id = m.id) = ?
            AND EXISTS (SELECT 1 FROM match_participants w WHERE w.match_id = m.id AND w.result >= ?)
          ORDER BY m.duration_seconds`,
    ).bind(modId, Math.floor(nowMs / 1000), USUAL_MIN_SECONDS, ...untrusted, players, WIN_AT).all<{ s: number }>()).results ?? [];
    const half = Math.floor(rows.length / 2);
    const seconds = rows.length < USUAL_MIN_MATCHES ? null
        : Math.round(rows.length % 2 === 1 ? rows[half]!.s : (rows[half - 1]!.s + rows[half]!.s) / 2);
    usual.set(key, { at: nowMs, seconds });
    return seconds;
}

/**
 * The four facts of a match under way. Never throws: any of them that cannot be read is left out,
 * and the room is still shown. No forecast for a casual room, whose match moves nobody's rating.
 */
async function underWay(
    db: Db, row: LiveLobbyRow, members: readonly { user_id: string; role: string; team: number | null }[],
    facts: LiveRoomFacts | null, nowMs: number,
): Promise<Pick<LiveBody, 'odds' | 'head_to_head' | 'usual_seconds' | 'left'>> {
    const out: Pick<LiveBody, 'odds' | 'head_to_head' | 'usual_seconds' | 'left'> = {};
    if (facts) out.left = [...facts.left];
    const playing = facts?.players.length ?? members.filter((m) => m.role !== 'spectator').length;
    try {
        const seconds = await usualSeconds(db, row.mod_id, playing, nowMs);
        if (seconds !== null) out.usual_seconds = seconds;
    } catch { /* not known */ }
    if (row.competitive !== 1) return out;
    const playingSeats = facts?.playingSeats ?? Math.max(0, row.max_players - (row.spectator_slots ?? 0));
    try {
        const players = facts?.players ?? await playersFromMembers(db, playingSeats, members, nowMs);
        if (!players) return out;
        // Through the room's own function, now: somebody who hid his rating since Start is hidden.
        const odds = roomOdds(playingSeats, players);
        if (odds.players || odds.teams || odds.hidden_reason) out.odds = odds;
        if (playingSeats === 2 && players.length === 2) {
            const between = await headToHead(db, players[0]!.id, players[1]!.id);
            if (between) out.head_to_head = between;
        }
    } catch { /* not known */ }
    return out;
}

/** The body for a room the caller may see. `facts` is the room's own memory of its match. */
export async function buildLive(
    db: Db, row: LiveLobbyRow, facts: LiveRoomFacts | null = null, nowMs: number = Date.now(),
): Promise<LiveBody> {
    const members = row.status === 'closed' ? [] : (await db.prepare(
        `SELECT lm.user_id, lm.is_ready, lm.role, lm.team,
                u.discord_username, u.display_name, u.avatar_url,
                (SELECT rating FROM player_ratings WHERE user_id = lm.user_id AND mode = 'default') AS rating,
                (SELECT games_played FROM player_ratings WHERE user_id = lm.user_id AND mode = 'default') AS games_played,
                (SELECT rating FROM player_ratings WHERE user_id = lm.user_id AND mode = 'team') AS rating_team,
                (SELECT games_played FROM player_ratings WHERE user_id = lm.user_id AND mode = 'team') AS games_played_team
           FROM lobby_members lm JOIN users u ON u.id = lm.user_id
          WHERE lm.lobby_id = ?
          ORDER BY lm.joined_at ASC`,
    ).bind(row.id).all<{
        user_id: string; is_ready: number; role: 'player' | 'spectator'; team: number | null;
        discord_username: string; display_name: string; avatar_url: string | null;
        rating: number | null; games_played: number | null; rating_team: number | null; games_played_team: number | null;
    }>()).results ?? [];

    // Through the one redactor every public payload uses: a player being placed, or one who
    // keeps his rating private, has no number here.
    const shown: LiveMember[] = members.map((m) => publicRatingsFor(m.user_id, {
        id: m.user_id,
        display_name: m.display_name,
        discord_username: m.discord_username,
        avatar_url: m.avatar_url,
        role: m.role,
        team: m.team === 1 || m.team === 2 ? m.team : null,
        ready: m.is_ready === 1,
        ...(m.rating != null ? { rating: Math.round(m.rating) } : {}),
        games_played: m.games_played ?? 0,
        ...(m.rating_team != null ? { rating_team: Math.round(m.rating_team) } : {}),
        games_played_team: m.games_played_team ?? 0,
    }));

    const match = await db.prepare(
        `SELECT id, ended_at, duration_seconds, rated, decided_by
           FROM matches WHERE lobby_id = ? ORDER BY created_at DESC LIMIT 1`,
    ).bind(row.id).first<{ id: string; ended_at: string; duration_seconds: number; rated: number | null; decided_by: string | null }>();

    let result: LiveResult | null = null;
    if (match) {
        const players = (await db.prepare(
            `SELECT p.user_id, p.team, p.civ, p.result, u.display_name, u.avatar_url
               FROM match_participants p JOIN users u ON u.id = p.user_id
              WHERE p.match_id = ? ORDER BY p.team, u.display_name`,
        ).bind(match.id).all<{
            user_id: string; team: number; civ: string | null; result: number; display_name: string; avatar_url: string | null;
        }>()).results ?? [];
        result = {
            match_id: match.id,
            ended_at: match.ended_at,
            duration_seconds: match.duration_seconds,
            rated: match.rated == null ? null : match.rated === 1,
            decided_by: match.decided_by,
            // No rating before/after: a result is about who won, and the numbers have their own
            // privacy rules.
            players: players.map((p) => ({
                id: p.user_id, display_name: p.display_name, avatar_url: p.avatar_url,
                team: p.team, civ: p.civ, result: p.result,
            })),
        };
    }

    const phase: LivePhase = match || row.status === 'closed' ? 'ended'
        : row.status === 'in_game' ? 'playing'
        : 'waiting';

    return {
        id: row.id,
        title: row.title,
        mod_id: row.mod_id,
        competitive: row.competitive === 1,
        max_players: row.max_players,
        spectator_slots: row.spectator_slots ?? 0,
        game_rules: row.game_rules ?? 0,
        friends_only: row.friends_only === 1,
        status: row.status,
        phase,
        started_at: row.status === 'in_game' || match ? row.started_at : null,
        tournament_id: row.tournament_id,
        tournament_match_id: row.tournament_match_id,
        members: shown,
        result,
        ...(phase === 'playing' ? await underWay(db, row, members, facts, nowMs) : {}),
    };
}

/** One answer per room for {@link LIVE_MEMO_MS}; dropped whenever rooms or matches change. */
const memo = new Map<string, { at: number; body: LiveBody }>();
const MEMO_MAX = 64;

export function memoGet(lobbyId: string, nowMs: number): LiveBody | undefined {
    const hit = memo.get(lobbyId);
    if (!hit) return undefined;
    if (nowMs - hit.at > LIVE_MEMO_MS) {
        memo.delete(lobbyId);
        return undefined;
    }
    return hit.body;
}

export function memoPut(lobbyId: string, body: LiveBody, nowMs: number): void {
    if (memo.size >= MEMO_MAX) {
        const first = memo.keys().next().value;
        if (first !== undefined) memo.delete(first);
    }
    memo.set(lobbyId, { at: nowMs, body });
}

export function clearLiveMemo(): void {
    memo.clear();
}
