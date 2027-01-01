import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { Errors } from '../lib/errors';
import { uuid } from '../lib/ids';
import { requireAuth } from '../middleware/auth';
import { ipRateLimit, Limits } from '../middleware/rateLimit';
import { type ParticipantOutcome, type RatingMode } from '../elo/glicko2';
import { effectiveRatings, rateStoredMatch, type PlayerChange, type RatedMatch } from '../elo/ladder';
import { placementRequired } from '../elo/placement';
import {
    historyRowFor, participantsFor, resultParticipantsFor, standingShownTo, type CurrentGames,
} from '../elo/placementPrivacy';
import { isNewAccountShort } from '../elo/newAccount';
import { checkPairAlerts } from '../elo/alerts';
import { ratabilityReason, isRankedMod, compareReadings, canUpgradeFromConfirmation, WIN_AT, LOSS_AT,
         matchShape, teamEvidenceMet, isDecided, MIN_DURATION_SECONDS, MAX_AGE_MS,
         type UnratedReason } from '../elo/ratability';
import { decideByAbandon, PAIR_COOLDOWN_MS, type AbandonRecord } from '../elo/abandon';
import { decideFounding } from '../elo/founding';
import { decideCrashVoid } from '../elo/crashVoid';
import { recomputeLadder, withLadderLock } from '../elo/replay';
import { attachFoundingHook } from './foundingHook';
import { sqliteTimestampToMs, normaliseSqliteTimestamp } from '../lib/time';
import { finalizeRoom } from '../lobbies/discordAnnounce';
import { advanceTournamentFromMatch } from '../tournaments/advance';
import { getTournament, loadBracket } from '../tournaments/store';
import { announceTurns } from '../tournaments/turns';
import { invalidateMatchStatsCaches, ladderRanks, ladderSize, ratedRecordFor } from '../stats/rest';
import { refundsFor, standingFor } from '../stats/standing';
import { maybePostMonthlyHighlights } from '../stats/highlightsAnnounce';
import { parseRoomTeams, sidesFromParticipants, sidesFromRoomTeams, teamsMismatch } from './teamsMismatch';
import { recordIpHash, requestIpHash } from '../lib/ipHash';
import { normalizeBadgeMode } from '../users/badgeMode';
import { coverFields, profileCover } from '../users/profileCover';
import { isRatingPrivate } from '../elo/ratingPrivacy';
import { clearLiveMemo } from '../lobbies/live';
import { replayView } from '../replays/rules';
import { TOURNAMENT_REF_COLUMNS, TOURNAMENT_REF_JOIN, withTournamentRef } from '../tournaments/matchRef';
import { PLAYED_COMPETITIVE_SQL } from './playedAs';
import { teamEvidenceForMatch, type GameFingerprint } from './teamEvidence';
import type { AppContext } from '../context';
import { noteMatchChanged } from '../achievements/hooks';

interface ReportMatchBody {
    lobby_id?: string;
    mod_id: string;
    mod_combined_hash: string;
    map_name?: string;
    /** The map POOL the map was drawn from ("ESOC Maps"), not the map itself. */
    map_pool?: string;
    started_at: string;
    ended_at: string;
    duration_seconds: number;
    participants: Array<{
        user_id: string;
        team: number;
        civ?: string;
        /** The home CITY this player brought ("Beijing"), from the recording. The city and
         *  never the deck: see migration 0012 for why that is as far as it goes. */
        home_city?: string;
        score: number;
        result: 0 | 0.5 | 1;
    }>;
    /** SHA-256 of the .age3Yrec this result was read from, when there was one.
     *  Optional: most matches are played without a recording. */
    replay_sha256?: string;
    /** The match's own fingerprint from inside the recording — see migration 0005.
     *  Null, never 0, when the file did not carry them. */
    game_seed?: number | null;
    game_host_time?: number | null;
}

/**
 * Accept a recording hash only if it looks like one. A malformed value is dropped
 * rather than stored: a junk string in a UNIQUE column would happily collide with
 * the next junk string and report an honest match as a duplicate.
 */
/** The roster frozen at Start, or null when the room predates the column (or the
 *  value is unreadable, which is the same thing as far as trusting it goes). */
function parseRoster(json: string | null): Set<string> | null {
    if (!json) return null;
    try {
        const arr = JSON.parse(json);
        if (!Array.isArray(arr)) return null;
        return new Set(arr.filter((v): v is string => typeof v === 'string'));
    } catch {
        return null;
    }
}

/** Each player's change from one rating. Empty when nothing rated. */
type RatingDiff = Map<string, PlayerChange>;

/**
 * The latest IP hash a player reached a room from, as a scalar subquery for an INSERT into
 * match_participants. Binds: lobby id, user id. NULL when none was recorded.
 */
const LATEST_IP_HASH_SQL =
    `(SELECT ip_hash FROM lobby_member_ips WHERE lobby_id = ? AND user_id = ?
       ORDER BY seen_at DESC LIMIT 1)`;

/**
 * The new-account rule (src/elo/newAccount.ts), asked of a STORED match: every input is a stored
 * row — the match's own `created_at` and duration, each player's account age, and every IP hash
 * the room recorded for them — so the answer never depends on the clock at the moment it is
 * asked. Never throws: a lookup that fails answers false, and the match rates as it always did.
 */
async function isNewAccountShortMatch(ctx: AppContext, matchId: string): Promise<boolean> {
    try {
        const m = await ctx.db.prepare(
            `SELECT created_at, duration_seconds, lobby_id, rating_mode FROM matches WHERE id = ?`,
        ).bind(matchId).first<{
            created_at: string; duration_seconds: number | null; lobby_id: string | null; rating_mode: string | null;
        }>();
        if (!m) return false;
        const parts = await ctx.db.prepare(
            `SELECT p.user_id, p.team, p.ip_hash, u.created_at AS account_created
               FROM match_participants p JOIN users u ON u.id = p.user_id
              WHERE p.match_id = ? ORDER BY p.user_id`,
        ).bind(matchId).all<{ user_id: string; team: number; ip_hash: string | null; account_created: string | null }>();
        const rows = parts.results ?? [];
        const ips = new Map<string, Set<string>>();
        const add = (id: string, h: string | null) => {
            if (!h) return;
            const set = ips.get(id) ?? new Set<string>();
            set.add(h);
            ips.set(id, set);
        };
        for (const r of rows) add(r.user_id, r.ip_hash);
        if (m.lobby_id) {
            const seen = await ctx.db.prepare(
                `SELECT user_id, ip_hash FROM lobby_member_ips WHERE lobby_id = ?`,
            ).bind(m.lobby_id).all<{ user_id: string; ip_hash: string }>();
            for (const r of seen.results ?? []) add(r.user_id, r.ip_hash);
        }
        const isTeam = m.rating_mode === 'team';
        return isNewAccountShort({
            participants: rows.map((r, i) => ({
                userId: r.user_id,
                // In a 1v1 both players report team 0; each is his own side.
                side: isTeam ? (r.team | 0) : i,
                accountCreatedMs: sqliteTimestampToMs(r.account_created),
                ipHashes: ips.get(r.user_id) ?? new Set<string>(),
            })),
            durationSeconds: m.duration_seconds ?? 0,
            matchAtMs: sqliteTimestampToMs(m.created_at) ?? Date.now(),
            shortSeconds: ctx.config.newAccountShortMatchSeconds,
        });
    } catch {
        return false;
    }
}

/**
 * The fields a rating adds to the result payloads (`POST /matches`, the room's `match_reported`)
 * and to the `match_rated` frame: the anti-farm factor and streak, the ladder, whether it was a
 * tournament game, and per player the deviation, the placement progress and — for whoever just
 * finished placement — the rank he enters the table at.
 */
async function ratingExtras(
    ctx: AppContext,
    matchId: string,
    mode: RatingMode,
    rated: RatedMatch | null,
): Promise<{ top: Record<string, unknown>; perUser: Map<string, Record<string, unknown>> }> {
    const t = await ctx.db.prepare(`SELECT tournament_match_id FROM matches WHERE id = ?`)
        .bind(matchId).first<{ tournament_match_id: string | null }>();
    const top: Record<string, unknown> = { rating_mode: mode, tournament: !!t?.tournament_match_id };
    const perUser = new Map<string, Record<string, unknown>>();
    if (!rated) return { top, perUser };
    top.elo_factor = rated.eloFactor;
    top.farm_streak = rated.farmStreak;
    const required = placementRequired(mode);
    const completed = [...rated.perPlayer].filter(([, c]) => c.gamesAfter === required).map(([id]) => id);
    const ranks = completed.length ? await ladderRanks(ctx, completed, mode) : new Map<string, number>();
    // A percentage gives the other side's rating back (it is computed from both), so it goes to
    // its owner only and never while another participant is hidden from him after this match —
    // being placed, or a private rating — exactly when resultParticipantsFor hides that rating.
    const hiddenAfter = (id: string, c: { gamesAfter: number }) =>
        isRatingPrivate(id) || (c.gamesAfter > 0 && c.gamesAfter < required);
    for (const [id, c] of rated.perPlayer) {
        const done = c.gamesAfter === required;
        const otherHidden = [...rated.perPlayer].some(([o, oc]) => o !== id && hiddenAfter(o, oc));
        perUser.set(id, {
            rd_before: c.rdBefore,
            rd_after: c.rdAfter,
            placement_played: Math.min(c.gamesAfter, required),
            placement_required: required,
            placement_completed: done,
            entered_rank: done ? (ranks.get(id) ?? null) : null,
            ...(c.winExpected !== null && !otherHidden ? { win_expected: c.winExpected } : {}),
        });
    }
    return { top, perUser };
}

interface ConfirmationRow {
    user_id: string;
    result: number;
    replay_sha256: string | null;
    game_seed: number | null;
    game_host_time: number | null;
}

/** A confirmation's reading of who played what: user id → civilization / home city. */
type NameMap = Record<string, string>;

/**
 * The longest civilization or home city name a confirmation may carry. A display name is a
 * word or two ("Ethiopians", "Ahí Ba La Bala"); this is a cap against a client sending a
 * paragraph into a column that every stats query groups on, not a format.
 */
export const NAME_MAP_MAX_LEN = 64;

/**
 * Keep only what a confirmation is allowed to say: a string per user WHO WAS IN THE ROOM,
 * trimmed, non-empty, capped. Everything else is dropped silently — a name for somebody
 * outside the roster is not an error worth refusing the whole reading over, it is a claim
 * about a player this match never had.
 *
 * <p>Exported for the tests: there is no database harness here, so the decision is pinned
 * where it is made.</p>
 */
export function sanitiseNameMap(raw: unknown, roster: ReadonlySet<string>): NameMap {
    const out: NameMap = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [userId, value] of Object.entries(raw as Record<string, unknown>)) {
        if (!roster.has(userId) || typeof value !== 'string') continue;
        const name = value.trim().slice(0, NAME_MAP_MAX_LEN);
        if (name) out[userId] = name;
    }
    return out;
}

/**
 * Two readings' maps as one: every key of `base`, then the keys only `extra` names. The FIRST
 * wins, the same rule the fill-only SQL applies to stored rows, so a later reading never
 * replaces what an earlier one said about a player. Exported for the tests.
 */
export function mergeNameMaps(base: NameMap, extra: NameMap): NameMap {
    const out: NameMap = { ...base };
    for (const [userId, name] of Object.entries(extra)) {
        if (!(userId in out)) out[userId] = name;
    }
    return out;
}

/**
 * Every stored reading's civilizations and home cities as one pair of maps, the founder's first
 * and the others in the order they arrived. A founded match used to take the founder's reading
 * alone — the conceding side, which usually named only itself — and the other readings already
 * stored were never applied. Exported for the tests.
 */
export function civsFromReadings(
    readings: ReadonlyArray<{ user_id: string; civs: string | null; home_cities: string | null; created_at: string }>,
    founderId: string | null,
): { civs: NameMap; homeCities: NameMap } {
    const ordered = [...readings].sort((a, b) => {
        if (a.user_id === founderId) return -1;
        if (b.user_id === founderId) return 1;
        return a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0;
    });
    let civs: NameMap = {};
    let homeCities: NameMap = {};
    for (const r of ordered) {
        civs = mergeNameMaps(civs, parseNameMap(r.civs));
        homeCities = mergeNameMaps(homeCities, parseNameMap(r.home_cities));
    }
    return { civs, homeCities };
}

/** One cell a backfill would fill: a blank civilization or home city a stored reading names. */
export interface CivFill { userId: string; field: 'civ' | 'home_city'; value: string }

/**
 * What `admin.ts match:backfill-civs` would write for one match: every blank cell that a
 * reading stored for its lobby names, oldest reading first. Pure; the writes go through the
 * fill-only SQL, so running it twice changes nothing the second time.
 */
export function planCivBackfill(
    participants: ReadonlyArray<{ user_id: string; civ: string | null; home_city: string | null }>,
    readings: ReadonlyArray<{ user_id: string; civs: string | null; home_cities: string | null; created_at: string }>,
): CivFill[] {
    const merged = civsFromReadings(readings, null);
    const fills: CivFill[] = [];
    for (const p of participants) {
        if (!p.civ?.trim() && merged.civs[p.user_id]) fills.push({ userId: p.user_id, field: 'civ', value: merged.civs[p.user_id]! });
        if (!p.home_city?.trim() && merged.homeCities[p.user_id]) fills.push({ userId: p.user_id, field: 'home_city', value: merged.homeCities[p.user_id]! });
    }
    return fills;
}

/** The stored JSON, or null when there is nothing to store — never "{}". */
function nameMapJson(map: NameMap): string | null {
    return Object.keys(map).length > 0 ? JSON.stringify(map) : null;
}

function parseNameMap(json: string | null | undefined): NameMap {
    if (!json) return {};
    try {
        const parsed = JSON.parse(json);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
        const out: NameMap = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof v === 'string' && v.trim()) out[k] = v.trim().slice(0, NAME_MAP_MAX_LEN);
        }
        return out;
    } catch {
        return {};
    }
}

/**
 * Fill gaps only. The predicate is the whole rule: a participant row that already names a
 * civilization keeps it, whoever says otherwise afterwards — the host's first-pass report
 * outranks every later reading, and two confirmations that disagree leave the first one
 * standing. Exported so the test can pin that the WHERE never loses its guard.
 */
export const FILL_CIV_SQL =
    `UPDATE match_participants SET civ = ?
      WHERE match_id = ? AND user_id = ? AND (civ IS NULL OR TRIM(civ) = '')`;
export const FILL_HOME_CITY_SQL =
    `UPDATE match_participants SET home_city = ?
      WHERE match_id = ? AND user_id = ? AND (home_city IS NULL OR TRIM(home_city) = '')`;

/**
 * Write a reading's civilizations and home cities into the match's participant rows,
 * where those rows have none. Returns how many cells were actually filled.
 *
 * <p>This is the fix for "the civilization table has one match in it": until this existed,
 * `match_participants.civ` was written by the host's report and by nothing else, and the
 * host's report goes out before the recording usually exists. See migration 0019.</p>
 */
async function fillMissingCivs(
    ctx: AppContext,
    matchId: string,
    civs: NameMap,
    homeCities: NameMap,
): Promise<number> {
    let filled = 0;
    for (const [userId, civ] of Object.entries(civs)) {
        const r = await ctx.db.prepare(FILL_CIV_SQL).bind(civ, matchId, userId).run();
        filled += r.changes;
    }
    for (const [userId, city] of Object.entries(homeCities)) {
        const r = await ctx.db.prepare(FILL_HOME_CITY_SQL).bind(city, matchId, userId).run();
        filled += r.changes;
    }
    // The civilization and matchup tables are memoised for a minute; a match that just
    // gained its civilizations should show up on the next request, not the next minute.
    if (filled > 0) void notifyMatchesChanged(ctx, matchId);
    return filled;
}

/**
 * A match was stored, or its result, rating or civilizations changed: forget the stats memos
 * built from the matches table and tell every open launcher, so the pages showing the
 * community's matches refresh now (the `matches_changed` frame, batched per second). Looks the
 * participants up itself so every call site is one line. Never awaited by a route and never
 * throws: an announcement must not slow down or fail a report.
 */
async function notifyMatchesChanged(ctx: AppContext, matchId: string): Promise<void> {
    try {
        invalidateMatchStatsCaches();
        // A watched room shows its result as soon as it is stored.
        clearLiveMemo();
        const rows = await ctx.db.prepare(
            `SELECT user_id FROM match_participants WHERE match_id = ?`,
        ).bind(matchId).all<{ user_id: string }>();
        ctx.globalChat.announceMatchesChanged(matchId, (rows.results ?? []).map((r) => r.user_id));
        // Its players' medals, a second later and outside this chain (src/achievements/hooks.ts).
        void noteMatchChanged(ctx, matchId);
    } catch { /* best-effort */ }
}

/**
 * Apply every confirmation already stored for this lobby to a match that has just been
 * reported. The order is not guaranteed — the player who lost usually leaves first, so a
 * guest's confirmation routinely lands before the host has reported — and this is the
 * half that covers that order; POST /matches/confirm covers the other.
 */
async function applyConfirmedCivs(
    ctx: AppContext,
    log: FastifyBaseLogger,
    lobbyId: string,
    matchId: string,
): Promise<void> {
    const rows = await ctx.db.prepare(
        `SELECT user_id, civs, home_cities FROM match_confirmations
          WHERE lobby_id = ? AND (civs IS NOT NULL OR home_cities IS NOT NULL)`,
    ).bind(lobbyId).all<{ user_id: string; civs: string | null; home_cities: string | null }>();

    for (const row of rows.results ?? []) {
        const filled = await fillMissingCivs(
            ctx, matchId, parseNameMap(row.civs), parseNameMap(row.home_cities));
        if (filled > 0) {
            log.info({ match_id: matchId, user_id: row.user_id, filled },
                'civilizations filled from an earlier confirmation');
        }
    }
}


/**
 * Tie a lobby's stored confirmations to a match and write down whether they agree.
 *
 * <p>The log line IS the product of this feature. Nothing here gates anything: the
 * match has already been inserted and already been rated or not by the time this
 * runs, and the whole call is wrapped by its caller so that a failure changes
 * nothing about the report.</p>
 *
 * <p>Called from both directions, because either side can arrive first: the host's
 * report ties whatever confirmations are already waiting, and a confirmation that
 * lands after the report ties itself.</p>
 */
async function tieConfirmations(
    ctx: AppContext,
    log: FastifyBaseLogger,
    lobbyId: string,
    matchId: string,
    reported: ReadonlyMap<string, number>,
    fingerprint: GameFingerprint,
): Promise<void> {
    const rows = await ctx.db.prepare(
        `SELECT user_id, result, replay_sha256, game_seed, game_host_time
         FROM match_confirmations WHERE lobby_id = ?`,
    ).bind(lobbyId).all<ConfirmationRow>();

    for (const row of rows.results ?? []) {
        const reportedResult = reported.get(row.user_id);
        const agreement = reportedResult === undefined
            // Confirmed by somebody the host did not list as a player at all. Not a
            // disagreement about the outcome — a disagreement about who was playing.
            ? 'not_reported'
            : compareReadings(reportedResult, row.result);

        // Were the two of them even reading the same GAME? (See the note below on why the
        // host clock is recorded but takes no part in the verdict.)
        const sameGameEarly = fingerprint.seed === null || row.game_seed === null
            ? 'unknown'
            : String(fingerprint.seed === row.game_seed);

        // Stored, not only logged. The log rotates and is gone, and this is the number that
        // decides whether agreement between the two players can ever be REQUIRED — which is
        // the entire reason match_confirmations exists (see migration 0004). Leaving it in a
        // log meant it was never accumulating anywhere it could be counted.
        await ctx.db.prepare(
            `UPDATE match_confirmations SET match_id = ?, agreement = ?, same_game = ?
             WHERE lobby_id = ? AND user_id = ?`,
        ).bind(matchId, agreement, sameGameEarly, lobbyId, row.user_id).run();

        // Were the two of them even reading the same GAME? Decided on the seed alone:
        // both machines must generate the same map, so they must share it. The host
        // clock is recorded beside it but deliberately does NOT take part in the
        // verdict — only one side of a match was ever available to measure, so whether
        // the guest's recording carries the same value is plausible and unproven. When
        // the two-machine test settles it, this is the line that promotes it.
        const sameGame = sameGameEarly;
        const hostTimeMatches = fingerprint.hostTime === null || row.game_host_time === null
            ? 'unknown'
            : fingerprint.hostTime === row.game_host_time;

        log.info(
            {
                match_id: matchId,
                lobby_id: lobbyId,
                user_id: row.user_id,
                reported: reportedResult ?? null,
                confirmed: row.result,
                agreement,
                same_game: sameGame,
                host_time_matches: hostTimeMatches,
                // Both reading the same file would mean one of them copied it; worth
                // seeing if it ever happens.
                same_recording: row.replay_sha256 !== null,
            },
            'match confirmation compared',
        );
    }
}

/**
 * Decide a match that was stored WITHOUT a result, from one player's late reading.
 *
 * <p><b>The failure this closes.</b> Only the host reports, and only the host's reading of
 * their own recording counted — so a match whose host could not read one stayed unrated
 * forever even when the other player's recording named the winner perfectly. Two halves of
 * one real incident had exactly that shape: in one the host's recording had no outcome
 * trailer, in the other the host found no recording at all, and in BOTH the answer was
 * sitting on the other player's disk, correctly read, and sent here — where it was filed as
 * evidence and thrown away.</p>
 *
 * <p><b>Reporting stays host-only.</b> This is not a second reporter: the row already exists
 * and this only corrects it. Who may correct it, and to what, is
 * {@link canUpgradeFromConfirmation} — the short version being that you may concede your own
 * defeat freely and claim your own victory only with a matching fingerprint, so a liar can
 * only ever give points away.</p>
 *
 * <p><b>Double-rating is the worst outcome here and the guard is the conditional UPDATE.</b>
 * Both call sites can fire for one match, and a client can resend. So the row is CLAIMED
 * first — UPDATE ... WHERE unrated_reason = 'no_decided_result' — and a claim that changes
 * zero rows means somebody else got there and this call must stop before touching Glicko. A
 * read-then-write would not do: applyMatch awaits, and an await is where two requests
 * interleave. If the rating itself then fails, the claim is rolled back rather than leaving a
 * match marked rated with no ratings behind it.</p>
 *
 * <p>Best-effort in every direction: the caller wraps it, and a failure changes nothing about
 * the report or the confirmation that triggered it.</p>
 */
/**
 * Advance the bracket this match belongs to, and tell the two sides.
 *
 * Called wherever a match can be decided: the host's report, the late 1v1 paths (a reading,
 * an abandonment), a team match released by the other side's reading, and the tail of
 * `POST /matches/confirm`. Every call is safe to repeat. What decides whether the slot
 * MOVES is src/tournaments/reportVerdict.ts: a team match moves only once the OTHER side has
 * corroborated it, never on the host's report alone and never when it was played with other
 * sides than the room's.
 *
 * Never throws. By the time it runs the match is stored and rated, so a bracket that
 * fails to move must not cost the report — the owner can award the match by hand, and the
 * maintainer's CLI can fix anything worse. Same placement philosophy as tieConfirmations.
 */
async function maybeAdvanceTournament(
    ctx: AppContext,
    log: FastifyBaseLogger,
    matchId: string,
): Promise<void> {
    try {
        const moved = await advanceTournamentFromMatch(ctx, log, matchId);
        if (!moved) return;

        const t = await getTournament(ctx.db, moved.tournamentId);
        if (!t) return;

        // Who won, from each recipient's own point of view. The bracket knows entrants;
        // the push has to speak to people.
        const bracket = await loadBracket(ctx.db, moved.tournamentId);
        const m = bracket.find((x) => x.id === moved.tournamentMatchId);
        const winners = new Set<string>();
        if (m) {
            const rosters = await ctx.db.prepare(
                `SELECT user_id FROM tournament_entrant_members WHERE entrant_id = ?`,
            ).bind(moved.winnerEntrantId).all<{ user_id: string }>();
            for (const r of rosters.results ?? []) winners.add(r.user_id);
        }

        ctx.globalChat.announceTournamentUpdate({
            kind: 'match_done',
            tournamentId: t.id,
            tournamentName: t.name,
            tournamentMatchId: moved.tournamentMatchId,
            round: m?.round ?? null,
            roundsTotal: t.bracket_size ? Math.log2(t.bracket_size) : null,
            perUser: new Map(moved.notify.map((u) => [u, { youWon: winners.has(u) }])),
        });
        await announceTurns(ctx, moved.tournamentId, moved.ready);
    } catch (err) {
        log.info({ match_id: matchId, err: String(err) }, 'bracket could not be advanced');
    }
}

/**
 * Decide a match by ABANDONMENT after the fact, once a later arrival has supplied what the
 * rule was missing at report time.
 *
 * <p><b>The gap this closes.</b> The verdict used to be computed in exactly one place —
 * inside `POST /matches`, at the instant the host reported — and two of its inputs routinely
 * are not there yet at that instant. The anti-farm brake needs a recording fingerprint, and
 * when the DODGER is the host his report has none; the one that exists is on the opponent's
 * confirmation, which lands afterwards. So the match went down a draw and nothing ever
 * looked again. This is the second look.</p>
 *
 * <p><b>Evidence before inference, in call order.</b> The caller runs
 * {@link maybeUpgradeFromConfirmation} first: a recording that names a winner always
 * outranks a walkout, and if it decided the match this finds nothing eligible and returns.</p>
 *
 * <p>Shaped deliberately like its sibling: same eligibility gate, same CLAIM-then-apply
 * against a concurrent decider, same rollback. Never throws.</p>
 */
async function maybeDecideByAbandonLater(
    ctx: AppContext,
    log: FastifyBaseLogger,
    lobbyId: string,
    matchId: string,
    nowMs: number = Date.now(),
): Promise<void> {
    try {
        const match = await ctx.db.prepare(
            `SELECT id, mod_id, map_name, unrated_reason, created_at FROM matches WHERE id = ?`,
        ).bind(matchId).first<{
            id: string; mod_id: string; map_name: string | null; unrated_reason: string | null;
            created_at: string;
        }>();
        if (!match || match.unrated_reason !== 'no_decided_result') return;

        // Competitive matches only — the same fence POST /matches puts around the first look — and
        // the reason above already says it was one: a casual match is `not_competitive` before
        // anybody asks who won. Never asked of the room: by now the host may have made it casual,
        // and that must not be how a player who walked out keeps his points.
        const room = await ctx.db.prepare(
            `SELECT started_at FROM lobbies WHERE id = ?`,
        ).bind(lobbyId).first<{ started_at: string | null }>();
        if (!room) return;

        const participants = await ctx.db.prepare(
            `SELECT user_id FROM match_participants WHERE match_id = ?`,
        ).bind(matchId).all<{ user_id: string }>();
        const players = (participants.results ?? []).map((r) => r.user_id);
        if (players.length !== 2) return;

        // false: the report's own fingerprint is already on the match row if it had one, and
        // abandonVerdict widens this to any stored confirmation anyway — which is the whole
        // reason this second look can succeed where the first one could not.
        const verdict = await abandonVerdict(
            ctx, lobbyId, players, sqliteTimestampToMs(room.started_at), false);
        if (!verdict.winnerId || !verdict.loserId) {
            log.info({ match_id: matchId, reason: verdict.reason },
                'late abandonment check did not decide the match');
            return;
        }

        // A match the new-account rule refuses is still decided — the bracket needs the result —
        // but rates nobody. See isNewAccountShortMatch.
        const closed = await isNewAccountShortMatch(ctx, matchId);

        // CLAIM the row, exactly as the late-reading path does: both can fire for one match
        // and a client can resend, and an await is where two requests interleave.
        const claim = await ctx.db.prepare(
            closed
                ? `UPDATE matches SET unrated_reason = 'new_account_short', rated = 0, decided_by = 'abandon'
                   WHERE id = ? AND unrated_reason = 'no_decided_result'`
                : `UPDATE matches SET unrated_reason = NULL, rated = 1, decided_by = 'abandon'
                   WHERE id = ? AND unrated_reason = 'no_decided_result'`,
        ).bind(matchId).run();
        if (!claim.changes) {
            log.info({ match_id: matchId }, 'late abandonment lost the race; already decided');
            return;
        }

        try {
            const outcomes: ParticipantOutcome[] = players.map((id) => ({
                userId: id,
                result: (id === verdict.winnerId ? 1 : 0) as 0 | 1,
            }));
            await ctx.db.batch(outcomes.map((o) => ctx.db.prepare(
                `UPDATE match_participants SET result = ? WHERE match_id = ? AND user_id = ?`,
            ).bind(o.result, matchId, o.userId)));

            const rated = closed ? null
                : await withLadderLock(() => rateStoredMatch(ctx.db, matchId, 'default'));
            const diff: RatingDiff = rated?.perPlayer ?? new Map();
            const extras = await ratingExtras(ctx, matchId, 'default', rated);

            log.info(
                { match_id: matchId, lobby_id: lobbyId, new_account_short: closed,
                  winner: verdict.winnerId, loser: verdict.loserId, reason: verdict.reason },
                closed
                    ? 'match decided by abandonment; new account and short, result kept, not rated'
                    : 'match decided by abandonment, after the report',
            );

            // The room closed minutes ago, so this is the only way either player learns it.
            void notifyMatchesChanged(ctx, matchId);
            ctx.globalChat.announceMatchRated({
                matchId,
                lobbyId,
                modId: match.mod_id,
                mapName: match.map_name,
                perUser: new Map(outcomes.map((o) => {
                    const d = diff.get(o.userId);
                    return [o.userId, {
                        result: o.result, before: d?.before ?? null, after: d?.after ?? null,
                        extra: extras.perUser.get(o.userId),
                    }];
                })),
                unratedReason: closed ? 'new_account_short' : null,
                extra: extras.top,
            });

            await maybeAdvanceTournament(ctx, log, matchId);
        } catch (err) {
            // Same rollback as the late-reading path, and for the same reason: a row marked
            // rated with no ratings behind it, or participant scores naming a winner the
            // match row calls undecided, are contradictions both players would then see.
            await ctx.db.prepare(
                `UPDATE matches SET unrated_reason = 'no_decided_result', rated = 0, decided_by = NULL
                 WHERE id = ?`,
            ).bind(matchId).run();
            await ctx.db.prepare(
                `UPDATE match_participants SET result = 0.5, rating_before = NULL, rating_after = NULL
                 WHERE match_id = ?`,
            ).bind(matchId).run();
            log.error({ match_id: matchId, err: String(err) },
                'late abandonment failed to apply; match left undecided');
        }
    } catch (err) {
        // A match must never fail to be confirmed because this could not be answered.
        log.info({ match_id: matchId, err: String(err) }, 'late abandonment check failed');
    }
}

async function maybeUpgradeFromConfirmation(
    ctx: AppContext,
    log: FastifyBaseLogger,
    lobbyId: string,
    matchId: string,
    nowMs: number = Date.now(),
): Promise<void> {
    const match = await ctx.db.prepare(
        `SELECT id, mod_id, map_name, unrated_reason, game_seed, game_host_time, created_at
         FROM matches WHERE id = ?`,
    ).bind(matchId).first<{
        id: string; mod_id: string; map_name: string | null;
        unrated_reason: string | null; game_seed: number | null; game_host_time: number | null;
        created_at: string;
    }>();
    if (!match || match.unrated_reason !== 'no_decided_result') return;

    // Decided either way; not rated when the new-account rule applies. See isNewAccountShortMatch.
    const closed = await isNewAccountShortMatch(ctx, matchId);

    const roster = await ctx.db.prepare(
        `SELECT roster_at_start FROM lobbies WHERE id = ?`,
    ).bind(lobbyId).first<{ roster_at_start: string | null }>();
    const frozen = parseRoster(roster?.roster_at_start ?? null);

    const participants = await ctx.db.prepare(
        `SELECT user_id FROM match_participants WHERE match_id = ?`,
    ).bind(matchId).all<{ user_id: string }>();
    const players = (participants.results ?? []).map((r) => r.user_id);
    // Rule 3 of the resolver, restated here because the correction writes BOTH scores:
    // "X lost" only names a winner when there are exactly two of them.
    if (players.length !== 2) return;

    const confirmations = await ctx.db.prepare(
        `SELECT user_id, result, replay_sha256, game_seed, game_host_time
         FROM match_confirmations WHERE lobby_id = ?`,
    ).bind(lobbyId).all<ConfirmationRow>();

    for (const row of confirmations.results ?? []) {
        if (!players.includes(row.user_id)) continue;

        // One game, one row: a recording that already decided some other match cannot decide
        // this one as well. Only asked when we would actually adopt the fingerprint.
        let fingerprintAlreadyUsed = false;
        if (match.game_seed === null && row.game_seed !== null && row.game_host_time !== null) {
            const clash = await ctx.db.prepare(
                `SELECT 1 FROM matches WHERE game_seed = ? AND game_host_time = ? AND id <> ? LIMIT 1`,
            ).bind(row.game_seed, row.game_host_time, matchId).first();
            fingerprintAlreadyUsed = !!clash;
        }

        const decision = canUpgradeFromConfirmation({
            storedReason: match.unrated_reason,
            storedSeed: match.game_seed,
            storedHostTime: match.game_host_time,
            confirmResult: row.result,
            confirmSeed: row.game_seed,
            confirmHostTime: row.game_host_time,
            confirmerInRoster: frozen !== null && frozen.has(row.user_id),
            fingerprintAlreadyUsed,
        });
        if (!decision.ok) {
            log.info({ match_id: matchId, user_id: row.user_id, reason: decision.reason },
                'late reading refused');
            continue;
        }

        // CLAIM the row. Zero changes means another path already decided this match.
        const claim = await ctx.db.prepare(
            closed
                ? `UPDATE matches SET unrated_reason = 'new_account_short', rated = 0, decided_by = ?
                   WHERE id = ? AND unrated_reason = 'no_decided_result'`
                : `UPDATE matches SET unrated_reason = NULL, rated = 1, decided_by = ?
                   WHERE id = ? AND unrated_reason = 'no_decided_result'`,
        ).bind(row.user_id, matchId).run();
        if (!claim.changes) {
            log.info({ match_id: matchId }, 'late reading lost the race; already decided');
            return;
        }

        try {
            // The confirmer's own score, and its mirror for the other player — the same
            // 1 - x the launcher's resolver uses, so the two can never disagree about a
            // match, and the pair still sums to N/2 as POST /matches validates.
            //
            // Narrowed to 0 | 1 rather than cast: `row.result` is a REAL straight out of
            // SQLite, and a cast would quietly let a 0.5 through if that CHECK constraint
            // were ever relaxed. canUpgradeFromConfirmation has already refused anything
            // undecided, so collapsing to the two legal values here is honest, not lossy.
            const ownResult: 0 | 1 = row.result >= WIN_AT ? 1 : 0;
            const outcomes: ParticipantOutcome[] = players.map((id) => ({
                userId: id,
                result: id === row.user_id ? ownResult : ((1 - ownResult) as 0 | 1),
            }));

            const resultWrites = outcomes.map((o) => ctx.db.prepare(
                `UPDATE match_participants SET result = ? WHERE match_id = ? AND user_id = ?`,
            ).bind(o.result, matchId, o.userId));

            if (decision.adoptFingerprint) {
                // Gives the match the anti-duplicate protection it never had: a report with
                // no recording sends these as null, which is precisely the case being fixed.
                // The UNIQUE index is partial and can still collide with a row written since
                // the check above, so adopting is a bonus, not a requirement — on a clash the
                // decision stands and only the fingerprint is dropped.
                try {
                    await ctx.db.batch([
                        ...resultWrites,
                        ctx.db.prepare(
                            `UPDATE matches SET game_seed = ?, game_host_time = ? WHERE id = ?`,
                        ).bind(row.game_seed, row.game_host_time, matchId),
                    ]);
                } catch (err) {
                    log.info({ match_id: matchId, err: String(err) },
                        'fingerprint could not be adopted; deciding the match anyway');
                    await ctx.db.batch(resultWrites);
                }
            } else {
                await ctx.db.batch(resultWrites);
            }

            const rated = closed ? null
                : await withLadderLock(() => rateStoredMatch(ctx.db, matchId, 'default'));
            const diff: RatingDiff = rated?.perPlayer ?? new Map();
            const extras = await ratingExtras(ctx, matchId, 'default', rated);

            log.info(
                { match_id: matchId, lobby_id: lobbyId, decided_by: row.user_id,
                  new_account_short: closed,
                  reason: decision.reason, adopted_fingerprint: decision.adoptFingerprint },
                closed
                    ? 'match decided by a late reading; new account and short, result kept, not rated'
                    : 'match decided by a late reading',
            );

            // The room closed minutes ago, so this is the only way either player learns it.
            void notifyMatchesChanged(ctx, matchId);
            ctx.globalChat.announceMatchRated({
                matchId,
                lobbyId,
                modId: match.mod_id,
                mapName: match.map_name,
                perUser: new Map(outcomes.map((o) => {
                    const d = diff.get(o.userId);
                    return [o.userId, {
                        result: o.result, before: d?.before ?? null, after: d?.after ?? null,
                        extra: extras.perUser.get(o.userId),
                    }];
                })),
                unratedReason: closed ? 'new_account_short' : null,
                extra: extras.top,
            });

            // A 1v1 settled minutes after the fact still has to move its bracket, with the
            // room long closed. Without this the round waits for a result that already exists.
            await maybeAdvanceTournament(ctx, log, matchId);
        } catch (err) {
            // Put the row back rather than leave it marked rated with no ratings behind it —
            // and the PARTICIPANT scores with it. The result writes land before applyMatch, so
            // restoring only the match row would leave it reading "undecided" while its two
            // participant rows carried a winner: a contradiction, and one that would then be
            // shown in both players' History as a decided game nobody rated.
            //
            // 0.5 is the exact pre-upgrade state: the row was eligible precisely because
            // 'no_decided_result' means no participant was decided.
            await ctx.db.prepare(
                `UPDATE matches SET unrated_reason = 'no_decided_result', rated = 0, decided_by = NULL
                 WHERE id = ?`,
            ).bind(matchId).run();
            await ctx.db.prepare(
                `UPDATE match_participants SET result = 0.5, rating_before = NULL, rating_after = NULL
                 WHERE match_id = ?`,
            ).bind(matchId).run();
            log.error({ match_id: matchId, err: String(err) },
                'late reading failed to apply; match left undecided');
        }
        return;
    }
}

// teamEvidenceForMatch — "has the other side corroborated this team match?" — lives in
// ./teamEvidence.ts, because the bracket asks the same question (tournaments/advance.ts).

/**
 * Rate a team match that was stored waiting for the opposing side's reading, now that
 * one may have arrived.
 *
 * <p>The team counterpart of {@link maybeUpgradeFromConfirmation}, and deliberately a
 * separate function rather than a branch inside it: that one exists to DECIDE a match
 * nobody could read, and every clause in it is about trusting a single late reading. This
 * one decides nothing — the winner was already read and stored by the report — it only
 * releases a result that was always there once the corroboration rule is satisfied.</p>
 *
 * <p>Same two safety properties as its sibling. The row is CLAIMED with a conditional
 * update, so two callers racing cannot rate one match twice; and a failure puts the row
 * back rather than leaving it marked rated with no ratings behind it. It does NOT touch
 * `match_participants.result`, because unlike the late-reading path it never changes who
 * won.</p>
 */
async function maybeRateAwaitingTeamMatch(
    ctx: AppContext,
    log: FastifyBaseLogger,
    lobbyId: string,
    matchId: string,
    nowMs: number = Date.now(),
): Promise<void> {
    const match = await ctx.db.prepare(
        `SELECT unrated_reason, rating_mode, game_seed, game_host_time,
                host_user_id, mod_id, map_name, created_at
         FROM matches WHERE id = ?`,
    ).bind(matchId).first<{
        unrated_reason: string | null;
        rating_mode: string | null;
        game_seed: number | null;
        game_host_time: number | null;
        host_user_id: string;
        mod_id: string;
        map_name: string | null;
        created_at: string;
    }>();
    if (!match || match.unrated_reason !== 'awaiting_confirmation') return;

    const rows = await ctx.db.prepare(
        `SELECT user_id, team, result FROM match_participants WHERE match_id = ?`,
    ).bind(matchId).all<{ user_id: string; team: number; result: number }>();
    const participants = rows.results ?? [];
    if (participants.length < 2) return;

    const met = await teamEvidenceForMatch(
        ctx, lobbyId, participants, match.host_user_id,
        { seed: match.game_seed, hostTime: match.game_host_time },
    );
    if (!met) return;

    // The new-account rule applies to a team match too: its result stands — the bracket
    // moves — and nobody is rated.
    const closed = await isNewAccountShortMatch(ctx, matchId);

    const claim = await ctx.db.prepare(
        closed
            ? `UPDATE matches SET unrated_reason = 'new_account_short', rated = 0
               WHERE id = ? AND unrated_reason = 'awaiting_confirmation'`
            : `UPDATE matches SET unrated_reason = NULL, rated = 1
               WHERE id = ? AND unrated_reason = 'awaiting_confirmation'`,
    ).bind(matchId).run();
    if (!claim.changes) {
        log.info({ match_id: matchId }, 'team match already rated by another path');
        return;
    }

    const mode: RatingMode = match.rating_mode === 'team' ? 'team' : 'default';

    try {
        const outcomes: ParticipantOutcome[] = participants.map((p) => ({
            userId: p.user_id,
            result: p.result as 0 | 0.5 | 1,
            team: p.team | 0,
        }));

        const rated = closed ? null
            : await withLadderLock(() => rateStoredMatch(ctx.db, matchId, mode));
        const diff: RatingDiff = rated?.perPlayer ?? new Map();
        const extras = await ratingExtras(ctx, matchId, mode, rated);

        log.info({ match_id: matchId, lobby_id: lobbyId, mode, new_account_short: closed },
            closed
                ? 'team match corroborated; new account and short, result kept, not rated'
                : 'team match rated once both sides had read it');

        // The room closed when the host reported, so this is the only way anybody learns
        // the match ended up counting.
        void notifyMatchesChanged(ctx, matchId);
        ctx.globalChat.announceMatchRated({
            matchId,
            lobbyId,
            modId: match.mod_id,
            mapName: match.map_name,
            perUser: new Map(outcomes.map((o) => {
                const d = diff.get(o.userId);
                return [o.userId, {
                    result: o.result, before: d?.before ?? null, after: d?.after ?? null,
                    extra: extras.perUser.get(o.userId),
                }];
            })),
            unratedReason: closed ? 'new_account_short' : null,
            extra: extras.top,
        });

        // Where most team brackets move. A team match is never rated — and its bracket never
        // advances — on the reporter's word: it sits `awaiting_confirmation` until the other
        // side agrees, and this is where that agreement lands (src/tournaments/reportVerdict.ts).
        await maybeAdvanceTournament(ctx, log, matchId);
    } catch (err) {
        // Back to waiting. The results are untouched by design, so only the rating state
        // has to be undone — and leaving it 'awaiting_confirmation' means a later
        // confirmation can try again, which is the right outcome for a transient failure.
        await ctx.db.prepare(
            `UPDATE matches SET unrated_reason = 'awaiting_confirmation', rated = 0 WHERE id = ?`,
        ).bind(matchId).run();
        await ctx.db.prepare(
            `UPDATE match_participants SET rating_before = NULL, rating_after = NULL
             WHERE match_id = ?`,
        ).bind(matchId).run();
        log.error({ match_id: matchId, err: String(err) },
            'team match failed to rate; left waiting');
    }
}

/**
 * Accept a fingerprint half only if it is a positive integer.
 *
 * <p>0 and absent mean the same thing — the recording did not carry it — and both
 * become null, because the unique index over the pair is partial. Storing zeroes
 * would make every recording that lacked a seed collide with every other one, and
 * honest matches would start reporting themselves as duplicates.</p>
 */
function normaliseFingerprint(value: number | null | undefined): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value > 0
        ? Math.floor(value)
        : null;
}

function normaliseSha256(value: string | undefined): string | null {
    const v = (value ?? '').trim().toLowerCase();
    return /^[0-9a-f]{64}$/.test(v) ? v : null;
}

/**
 * Every walkout still standing for a room, from both things the server can witness: the
 * socket that dropped (`lobby_abandons`) and the game that closed (`lobby_game_exits`).
 * Shared by the abandonment verdict and by founding, which must read the same evidence.
 */
async function loadWalkouts(
    ctx: AppContext,
    lobbyId: string,
    finished: ReadonlySet<string>,
): Promise<AbandonRecord[]> {
    const abandons: AbandonRecord[] = [];

    const rows = await ctx.db.prepare(
        `SELECT user_id, disconnected_at FROM lobby_abandons WHERE lobby_id = ?`,
    ).bind(lobbyId).all<{ user_id: string; disconnected_at: string }>();
    for (const r of rows.results ?? []) {
        const ms = sqliteTimestampToMs(r.disconnected_at);
        if (ms !== null) {
            abandons.push({
                userId: r.user_id, disconnectedAtMs: ms,
                source: 'socket', hasOutcome: finished.has(r.user_id),
            });
        }
    }

    const exits = await ctx.db.prepare(
        `SELECT user_id, exited_at FROM lobby_game_exits WHERE lobby_id = ?`,
    ).bind(lobbyId).all<{ user_id: string; exited_at: string }>();
    for (const r of exits.results ?? []) {
        const ms = sqliteTimestampToMs(r.exited_at);
        if (ms !== null) {
            abandons.push({
                userId: r.user_id, disconnectedAtMs: ms,
                source: 'game', hasOutcome: finished.has(r.user_id),
            });
        }
    }
    return abandons;
}

/**
 * The widest anti-farm brake: real disconnections are rare and scattered, farming is the
 * same two accounts over and over. Derived from the constant rather than written as
 * SQLite's '-1 day' so there is one number, not two that can drift.
 *
 * <p>Covers BOTH inferences — a match decided by abandonment and a match founded from a
 * reading — under one cooldown, because they are the same brake against the same recipe.</p>
 */
async function pairInferredRecently(ctx: AppContext, a: string, b: string): Promise<boolean> {
    const since = new Date(Date.now() - PAIR_COOLDOWN_MS)
        .toISOString().replace('T', ' ').slice(0, 19);
    const seen = await ctx.db.prepare(
        `SELECT 1 FROM matches m
           JOIN match_participants a ON a.match_id = m.id AND a.user_id = ?
           JOIN match_participants b ON b.match_id = m.id AND b.user_id = ?
          WHERE m.decided_by IN ('abandon', 'founded') AND m.created_at >= ?
          LIMIT 1`,
    ).bind(a, b, since).first();
    return !!seen;
}

/**
 * The I/O half of the abandonment rule; the decision itself is the pure
 * <c>decideByAbandon</c>. Never throws — a match must not fail to report because this
 * could not be answered.
 *
 * <p>Reads BOTH things the server can witness: the socket that dropped
 * (<c>lobby_abandons</c>) and the game that closed (<c>lobby_game_exits</c>). See
 * <c>AbandonRecord</c> for why they are different events and why only one of them needs
 * the reconnect grace.</p>
 */
async function abandonVerdict(
    ctx: AppContext,
    lobbyId: string,
    participantIds: string[],
    roomStartedAtMs: number | null,
    reportHasRecording: boolean,
): Promise<ReturnType<typeof decideByAbandon>> {
    // Who has a real ending on record. Derived HERE, from what is stored, and never from
    // anything a client asserted: a player who could claim it would turn his own dodge into
    // a draw. A reading only counts when it names a decided result AND carries the
    // fingerprint of a recording, which is the same bar the rest of this file uses.
    const finished = new Set<string>();
    const decidedRows = await ctx.db.prepare(
        `SELECT p.user_id AS user_id
           FROM match_participants p JOIN matches m ON m.id = p.match_id
          WHERE m.lobby_id = ? AND m.game_seed IS NOT NULL
            AND (p.result >= ? OR p.result <= ?)
          UNION
         SELECT c.user_id AS user_id
           FROM match_confirmations c
          WHERE c.lobby_id = ? AND c.game_seed IS NOT NULL
            AND (c.result >= ? OR c.result <= ?)`,
    ).bind(lobbyId, WIN_AT, LOSS_AT, lobbyId, WIN_AT, LOSS_AT)
        .all<{ user_id: string }>();
    for (const r of decidedRows.results ?? []) finished.add(r.user_id);

    const abandons = await loadWalkouts(ctx, lobbyId, finished);
    const pairDecidedRecently = participantIds.length === 2
        ? await pairInferredRecently(ctx, participantIds[0]!, participantIds[1]!)
        : false;

    // The anti-farm brake, widened from "the HOST's report" to "anybody's reading". When the
    // dodger IS the host, his report is precisely the one with no recording — he killed the
    // game before it wrote one — so asking only him fired the brake on his own behalf every
    // time. The opponent's confirmation carries a real fingerprint; this looks at it. What
    // the brake protects is unchanged: a recording still has to exist somewhere, and it
    // still lands under the unique (game_seed, game_host_time) index.
    let anyRecording = reportHasRecording;
    if (!anyRecording) {
        const confirmed = await ctx.db.prepare(
            `SELECT 1 FROM match_confirmations
              WHERE lobby_id = ? AND (game_seed IS NOT NULL OR replay_sha256 IS NOT NULL)
              LIMIT 1`,
        ).bind(lobbyId).first();
        anyRecording = !!confirmed;
    }

    return decideByAbandon({
        participantIds,
        abandons,
        startedAtMs: roomStartedAtMs,
        nowMs: Date.now(),
        abandonAfterSeconds: ctx.config.competitiveAbandonSeconds,
        reportHasRecording: anyRecording,
        pairDecidedRecently,
    });
}

/**
 * Fill in WHO played each of these matches, and what each of them scored.
 *
 * A history row is the caller's OWN <c>match_participants</c> row joined to the match,
 * so on its own it can say "2 players" and never a name — which is the one thing a
 * history of games against real people most needs. Both halves were always in the
 * database and simply never joined: the names live in <c>users</c>, the win/loss in
 * <c>match_participants.result</c>.
 *
 * ONE extra query for the whole page, never one per match: fifty ids go into a single
 * IN and the rows are grouped here.
 *
 * <p><b>`viewerId` decides whose numbers are shown.</b> A participant still being PLACED on the
 * match's ladder reaches nobody but himself with his before/after, and every participant carries
 * his current placement progress so the launcher can say so (src/elo/placementPrivacy.ts). Null
 * — the default — is a payload shared by everyone, such as the cached `recent_matches`, and hides
 * him from all.</p>
 */
export async function attachParticipants(
    ctx: AppContext,
    matches: Array<Record<string, unknown> & { id: string }>,
    viewerId: string | null = null,
): Promise<void> {
    if (matches.length === 0) return;

    const ids = matches.map((m) => m.id);
    const parts = await ctx.db.prepare(
        `SELECT mp.match_id, mp.user_id, mp.team, mp.civ, mp.home_city, mp.result,
                mp.rating_before, mp.rating_after,
                COALESCE(m.rating_mode, 'default') AS rating_mode,
                u.discord_username, u.display_name, u.avatar_url
         FROM match_participants mp
         JOIN matches m ON m.id = mp.match_id
         -- INNER, and unlike the two LEFT JOINs on elo_ratings elsewhere in this codebase
         -- that is right here: match_participants.user_id is a FK to users(id) ON DELETE
         -- CASCADE, so a participant cannot outlive its user. A LEFT could only add a
         -- nameless row nothing could render.
         JOIN users u ON u.id = mp.user_id
         WHERE mp.match_id IN (${ids.map(() => '?').join(',')})
         -- Winner first. The tiebreaks are for the COMMON case, not an edge one: most
         -- stored matches are all-0.5 because the outcome could not be read, and without
         -- them those rosters come back in whatever order SQLite happens to produce,
         -- reshuffling the same match between two visits to the tab.
         ORDER BY mp.result DESC, mp.team, u.display_name`,
    ).bind(...ids).all<{
        match_id: string;
        user_id: string;
        team: number;
        civ: string | null;
        home_city: string | null;
        result: number;
        rating_before: number | null;
        rating_after: number | null;
        rating_mode: string;
        discord_username: string;
        display_name: string;
        avatar_url: string | null;
    }>();

    const games = await currentGames(ctx, (parts.results ?? []).map((p) => p.user_id));

    const byMatch = new Map<string, { mode: RatingMode; list: Array<{ user_id: string } & Record<string, unknown>> }>();
    for (const p of parts.results ?? []) {
        let entry = byMatch.get(p.match_id);
        if (!entry) {
            entry = { mode: p.rating_mode === 'team' ? 'team' : 'default', list: [] };
            byMatch.set(p.match_id, entry);
        }
        const list = entry.list;
        // Same shape the rooms list already uses for a lobby host, so the launcher parses
        // one convention rather than a third one invented here.
        list.push({
            user_id: p.user_id,
            discord_username: p.discord_username,
            display_name: p.display_name,
            avatar_url: p.avatar_url,
            team: p.team,
            // Everyone's civilization, not just the caller's. The history select has always
            // carried mp.civ for the requesting user's own row, so without this a match could
            // say which civ YOU played and never which one you played against -- which is the
            // half that makes a matchup readable.
            civ: p.civ,
            // And what they brought. The city only -- the recording names the deck FILE and
            // never which of its decks was used, and the cards are on that player's machine.
            home_city: p.home_city,
            result: p.result,
            rating_before: p.rating_before,
            rating_after: p.rating_after,
        });
    }

    for (const m of matches) {
        const entry = byMatch.get(m.id);
        m.participants = entry ? participantsFor(entry.list, entry.mode, viewerId, games) : [];
    }
}

/**
 * Rated matches each of these players has on each ladder RIGHT NOW — the "current state" the
 * placement-privacy rule reads (src/elo/placementPrivacy.ts). Through the same helper the engine
 * reads, so a player with no row is the unplayed default, 0. A database error is NOT swallowed:
 * guessing "nobody is placing" would publish exactly the numbers this exists to withhold.
 */
export async function currentGames(ctx: AppContext, userIds: readonly string[]): Promise<CurrentGames> {
    const unique = [...new Set(userIds)];
    const out = new Map<string, { default: number; team: number }>();
    if (unique.length === 0) return out;
    const [solo, team] = await Promise.all([
        effectiveRatings(ctx.db, unique, 'default'),
        effectiveRatings(ctx.db, unique, 'team'),
    ]);
    for (const id of unique) {
        out.set(id, { default: solo.get(id)?.games_played ?? 0, team: team.get(id)?.games_played ?? 0 });
    }
    return out;
}

// ---------------------------------------------------------------------------
// Founding a match nobody reported
// ---------------------------------------------------------------------------

interface ReadingRow {
    user_id: string;
    result: number;
    replay_sha256: string | null;
    game_seed: number | null;
    game_host_time: number | null;
    created_at: string;
    civs: string | null;
    home_cities: string | null;
}

/** Store one player's reading of a room's match — the write behind POST /matches/confirm. */
async function upsertReading(
    ctx: AppContext,
    lobbyId: string,
    userId: string,
    result: number,
    fingerprint: { replaySha: string | null; gameSeed: number | null; gameHostTime: number | null },
    civs: NameMap,
    homeCities: NameMap,
): Promise<void> {
    await ctx.db.prepare(
        `INSERT INTO match_confirmations
             (lobby_id, user_id, result, replay_sha256, game_seed, game_host_time,
              civs, home_cities)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (lobby_id, user_id) DO UPDATE SET
           result = excluded.result,
           replay_sha256 = excluded.replay_sha256,
           game_seed = excluded.game_seed,
           game_host_time = excluded.game_host_time,
           -- A re-sent reading without civilizations keeps the ones an earlier one carried: they
           -- may not have been applied yet (a match founded later reads them from here).
           civs = COALESCE(excluded.civs, match_confirmations.civs),
           home_cities = COALESCE(excluded.home_cities, match_confirmations.home_cities),
           created_at = datetime('now')`,
    ).bind(
        lobbyId, userId, result,
        fingerprint.replaySha, fingerprint.gameSeed, fingerprint.gameHostTime,
        nameMapJson(civs), nameMapJson(homeCities),
    ).run();
}

async function findFoundedMatch(ctx: AppContext, lobbyId: string): Promise<{ id: string } | null> {
    const row = await ctx.db.prepare(
        `SELECT id FROM matches WHERE lobby_id = ? AND decided_by = 'founded' LIMIT 1`,
    ).bind(lobbyId).first<{ id: string }>();
    return row ?? null;
}

/** One founding per room at a time: two hooks can fire for one room inside the same second. */
const foundingInFlight = new Set<string>();

/** Resolved once per process; `undefined` means "not looked up yet". */
let foundingEpochMs: number | null | undefined;

/**
 * When this server learned to found matches — the `_migrations` row of the migration that
 * shipped it.
 *
 * <p><b>Why the migration's own timestamp and not a configured date.</b> It is exact, it needs
 * nobody to set it, and it cannot be set wrong; a fresh database gets the install date, and a
 * restored backup brings its original one back, which is the right answer in both cases. What
 * it buys is that the backlog of orphaned readings — every room a host ever failed to report —
 * is out of reach for ever, instead of being founded in bulk the first time somebody opened
 * their History after the deploy.</p>
 *
 * <p>A missing row falls back to NOW, which refuses everything: the safe direction.</p>
 */
async function foundingEnabledFromMs(ctx: AppContext): Promise<number> {
    if (foundingEpochMs === undefined) {
        try {
            const row = await ctx.db.prepare(
                `SELECT applied_at FROM _migrations WHERE filename = ?`,
            ).bind(FOUNDING_MIGRATION).first<{ applied_at: string }>();
            foundingEpochMs = sqliteTimestampToMs(row?.applied_at ?? null);
        } catch {
            foundingEpochMs = null;
        }
    }
    return foundingEpochMs ?? Date.now();
}

const FOUNDING_MIGRATION = '0021_founding.sql';

/**
 * Found the match nobody reported, from the readings the players sent on their own.
 *
 * <p><b>The gap this closes.</b> Only the host reports. A host whose launcher died — or who
 * closed it to dodge — never does, and the match then did not exist: the opponent's reading
 * sat in `match_confirmations` with `match_id NULL`, decided and fingerprinted, and nothing
 * ever looked at it. The rule is the pure `decideFounding`; this is its I/O, and it runs from
 * every moment the server can notice that nobody is left to report — the last socket leaving
 * an in-game room, a reading arriving for a closed one, the startup sweep, and a history
 * read by somebody whose reading is still waiting. No timer, by house rule.</p>
 *
 * <p>Returns the founded match id, or null. Never throws.</p>
 */
export async function foundMatchFromReadings(
    ctx: AppContext,
    log: FastifyBaseLogger,
    lobbyId: string,
): Promise<string | null> {
    if (foundingInFlight.has(lobbyId)) return null;
    foundingInFlight.add(lobbyId);
    try {
        return await foundMatchFromReadingsInner(ctx, log, lobbyId);
    } catch (err) {
        log.info({ lobby_id: lobbyId, err: String(err) }, 'founding check failed');
        return null;
    } finally {
        foundingInFlight.delete(lobbyId);
    }
}

async function foundMatchFromReadingsInner(
    ctx: AppContext,
    log: FastifyBaseLogger,
    lobbyId: string,
): Promise<string | null> {
    const lobby = await ctx.db.prepare(
        `SELECT host_user_id, mod_id, mod_combined_hash, status, started_at, roster_at_start,
                competitive, tournament_match_id
           FROM lobbies WHERE id = ?`,
    ).bind(lobbyId).first<{
        host_user_id: string; mod_id: string; mod_combined_hash: string; status: string;
        started_at: string | null; roster_at_start: string | null; competitive: number;
        tournament_match_id: string | null;
    }>();
    if (!lobby || lobby.competitive !== 1) return null;

    // A report — even an undecided one — is the host's account and takes the ordinary path.
    const existing = await ctx.db.prepare(
        `SELECT id FROM matches WHERE lobby_id = ? LIMIT 1`,
    ).bind(lobbyId).first();
    if (existing) return null;

    // Somebody still attached can still report, and the ordinary path outranks this one.
    // Only a room nobody is left in — closed, or empty — is founded from readings.
    const room = ctx.rooms.get(lobbyId);
    const roomClosed = lobby.status === 'closed';
    if (!roomClosed && room && room.socketCount > 0) return null;

    const roster = parseRoster(lobby.roster_at_start);
    if (roster === null) return null;
    const participantIds = [...roster];

    const confs = await ctx.db.prepare(
        `SELECT user_id, result, replay_sha256, game_seed, game_host_time, created_at,
                civs, home_cities
           FROM match_confirmations WHERE lobby_id = ?`,
    ).bind(lobbyId).all<ReadingRow>();
    const readings = confs.results ?? [];
    if (readings.length === 0) return null;

    // Which readings carry a fingerprint that already decided some other match. Asked for
    // every decided reading up front, so the pure rule can refuse before choosing a founder.
    let fingerprintAlreadyUsed = false;
    for (const r of readings) {
        if (!isDecided(r.result)) continue;
        if (r.game_seed !== null && r.game_host_time !== null) {
            const seen = await ctx.db.prepare(
                `SELECT 1 FROM matches WHERE game_seed = ? AND game_host_time = ? LIMIT 1`,
            ).bind(r.game_seed, r.game_host_time).first();
            if (seen) fingerprintAlreadyUsed = true;
        }
        if (r.replay_sha256 !== null) {
            const seen = await ctx.db.prepare(
                `SELECT 1 FROM matches WHERE replay_sha256 = ? LIMIT 1`,
            ).bind(r.replay_sha256).first();
            if (seen) fingerprintAlreadyUsed = true;
        }
    }

    const startedAtMs = sqliteTimestampToMs(lobby.started_at);
    const decision = decideFounding({
        participantIds,
        readings: readings.map((r) => ({
            userId: r.user_id,
            result: r.result,
            hasFingerprint: r.game_seed !== null && r.game_host_time !== null,
        })),
        walkouts: await loadWalkouts(ctx, lobbyId, new Set()),
        startedAtMs,
        nowMs: Date.now(),
        abandonAfterSeconds: ctx.config.competitiveAbandonSeconds,
        hasReport: false,
        pairDecidedRecently: participantIds.length === 2
            ? await pairInferredRecently(ctx, participantIds[0]!, participantIds[1]!)
            : false,
        fingerprintAlreadyUsed,
        roomClosed,
        foundingEnabledFromMs: await foundingEnabledFromMs(ctx),
        maxAgeMs: MAX_AGE_MS,
    });
    if (!decision.founderId || !decision.winnerId || !decision.loserId || startedAtMs === null) {
        log.info({ lobby_id: lobbyId, reason: decision.reason }, 'readings did not found a match');
        return null;
    }
    const founder = readings.find((r) => r.user_id === decision.founderId)!;

    // The eligibility a report has to pass, asked of what the server itself knows: the mod
    // is the room's (ranked unless the operator narrowed RANKED_MOD_IDS), the clock runs from
    // the room's start to the moment the founding reading arrived — the launcher confirms
    // within seconds of its game closing.
    if (!isRankedMod(ctx.config.rankedModIds, lobby.mod_id)) {
        log.info({ lobby_id: lobbyId, mod_id: lobby.mod_id }, 'founding refused: mod not ranked');
        return null;
    }
    const endedAtMs = sqliteTimestampToMs(founder.created_at) ?? Date.now();
    const durationSeconds = Math.max(0, Math.round((endedAtMs - startedAtMs) / 1000));
    if (durationSeconds < MIN_DURATION_SECONDS) {
        log.info({ lobby_id: lobbyId, duration: durationSeconds }, 'founding refused: too short');
        return null;
    }

    const matchId = uuid();
    const results = new Map<string, 0 | 1>([[decision.winnerId, 1], [decision.loserId, 0]]);
    // Every reading's civilizations, the founder's first: the founder is the side that conceded,
    // and its map usually named only itself.
    const merged = civsFromReadings(readings, founder.user_id);
    const civs = sanitiseNameMap(merged.civs, roster);
    const homeCities = sanitiseNameMap(merged.homeCities, roster);

    // Inserted UNRATED first and promoted only once the ratings are in — a row claiming
    // `rated = 1` with no ratings behind it is the inconsistency every other path here goes
    // to some length to avoid. The row is 'founded' from the start so a concurrent report
    // is demoted to a reading rather than inserted as a second match.
    const inserts = [
        ctx.db.prepare(
            `INSERT INTO matches (id, lobby_id, host_user_id, mod_id, mod_combined_hash,
                                  map_name, map_pool, duration_seconds, started_at, ended_at,
                                  replay_sha256, game_seed, game_host_time,
                                  unrated_reason, rated, decided_by, rating_mode,
                                  tournament_match_id)
             VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, 'no_decided_result', 0, 'founded', 'default', ?)`,
        ).bind(
            matchId, lobbyId, lobby.host_user_id, lobby.mod_id, lobby.mod_combined_hash,
            durationSeconds,
            normaliseSqliteTimestamp(lobby.started_at!),
            new Date(endedAtMs).toISOString(),
            founder.replay_sha256, founder.game_seed, founder.game_host_time,
            lobby.tournament_match_id ?? null,
        ),
    ];
    for (const id of participantIds) {
        inserts.push(ctx.db.prepare(
            `INSERT INTO match_participants (match_id, user_id, team, civ, home_city, score, result, ip_hash)
             VALUES (?, ?, 0, ?, ?, 0, ?, ${LATEST_IP_HASH_SQL})`,
        ).bind(matchId, id, civs[id] ?? null, homeCities[id] ?? null, results.get(id) ?? 0.5,
               lobbyId, id));
    }
    await ctx.db.batch(inserts);

    try {
        const outcomes: ParticipantOutcome[] = participantIds.map((id) => ({
            userId: id, result: results.get(id) ?? 0.5,
        }));
        // A founded match falls under the new-account rule like any other: decided, not rated.
        const closed = await isNewAccountShortMatch(ctx, matchId);
        const rated = closed ? null
            : await withLadderLock(() => rateStoredMatch(ctx.db, matchId, 'default'));
        const diff: RatingDiff = rated?.perPlayer ?? new Map();
        await ctx.db.prepare(
            closed
                ? `UPDATE matches SET unrated_reason = 'new_account_short', rated = 0 WHERE id = ?`
                : `UPDATE matches SET unrated_reason = NULL, rated = 1 WHERE id = ?`,
        ).bind(matchId).run();
        const extras = await ratingExtras(ctx, matchId, 'default', rated);

        await tieConfirmations(
            ctx, log, lobbyId, matchId,
            new Map(participantIds.map((id) => [id, results.get(id) ?? 0.5] as [string, number])),
            { seed: founder.game_seed, hostTime: founder.game_host_time },
        );

        log.info(
            { match_id: matchId, lobby_id: lobbyId, founder: decision.founderId,
              winner: decision.winnerId, loser: decision.loserId, reason: decision.reason },
            'match founded from a reading — the host never reported',
        );

        // Nobody is in the room any more, so this is the only way either player learns it.
        void notifyMatchesChanged(ctx, matchId);
        ctx.globalChat.announceMatchRated({
            matchId,
            lobbyId,
            modId: lobby.mod_id,
            mapName: null,
            perUser: new Map(outcomes.map((o) => {
                const d = diff.get(o.userId);
                return [o.userId, {
                    result: o.result, before: d?.before ?? null, after: d?.after ?? null,
                    extra: extras.perUser.get(o.userId),
                }];
            })),
            unratedReason: closed ? 'new_account_short' : null,
            extra: extras.top,
        });

        await maybeAdvanceTournament(ctx, log, matchId);
        // A founded match can be voided like any other: the loser's crash, verified, stops
        // it counting.
        await maybeVoidByCrashLater(ctx, log, lobbyId, matchId);
        return matchId;
    } catch (err) {
        // Nothing founded, and nothing left behind to block the next attempt: the rows go,
        // the readings stay exactly where they were.
        await ctx.db.prepare(`DELETE FROM match_participants WHERE match_id = ?`).bind(matchId).run();
        await ctx.db.prepare(`DELETE FROM matches WHERE id = ?`).bind(matchId).run();
        log.error({ match_id: matchId, lobby_id: lobbyId, err: String(err) },
            'founding failed to apply; rows removed');
        return null;
    }
}

// ---------------------------------------------------------------------------
// A verified crash voids the match
// ---------------------------------------------------------------------------

/**
 * The I/O half of the crash rule; the decision is the pure `decideCrashVoid`. Reads the
 * server's own verdict on how each player's game closed (`lobby_game_exits.crash_verified`,
 * derived by the room from the launcher's signals), the loser's budget, and whether the room
 * is a tournament match. Never throws.
 */
async function crashVoidFor(
    ctx: AppContext,
    lobbyId: string,
    participantIds: readonly string[],
    loserId: string | null,
): Promise<ReturnType<typeof decideCrashVoid>> {
    const crashed = await ctx.db.prepare(
        `SELECT user_id FROM lobby_game_exits WHERE lobby_id = ? AND crash_verified = 1`,
    ).bind(lobbyId).all<{ user_id: string }>();
    const crashedIds = new Set((crashed.results ?? []).map((r) => r.user_id));

    let priorVoidsForLoser = 0;
    if (loserId !== null) {
        const since = new Date(Date.now() - ctx.config.crashVoidWindowSeconds * 1000)
            .toISOString().replace('T', ' ').slice(0, 19);
        const row = await ctx.db.prepare(
            `SELECT COUNT(*) AS n FROM matches WHERE crashed_user_id = ? AND created_at >= ?`,
        ).bind(loserId, since).first<{ n: number }>();
        priorVoidsForLoser = row?.n ?? 0;
    }

    const lobby = await ctx.db.prepare(
        `SELECT tournament_match_id FROM lobbies WHERE id = ?`,
    ).bind(lobbyId).first<{ tournament_match_id: string | null }>();

    return decideCrashVoid({
        participantIds,
        loserId,
        crashedIds,
        priorVoidsForLoser,
        perWindow: ctx.config.crashVoidPerWindow,
        isTournament: !!lobby?.tournament_match_id,
    });
}

/**
 * A match already RATED whose loser's game turns out to have crashed. The evidence frame
 * lands a few seconds after `game_exited`, and the opponent's report can beat it — so this
 * is the second look, the same shape as the abandonment rule's. Voids, replays the ladder,
 * tells both players. Never throws.
 */
async function maybeVoidByCrashLater(
    ctx: AppContext,
    log: FastifyBaseLogger,
    lobbyId: string,
    matchId: string,
): Promise<void> {
    try {
        const match = await ctx.db.prepare(
            `SELECT rated, rating_mode, mod_id, map_name, created_at FROM matches WHERE id = ?`,
        ).bind(matchId).first<{
            rated: number | null; rating_mode: string | null; mod_id: string; map_name: string | null;
            created_at: string;
        }>();
        if (!match || match.rated !== 1) return;
        if (match.rating_mode === 'team') return;

        const parts = await ctx.db.prepare(
            `SELECT user_id, result FROM match_participants WHERE match_id = ?`,
        ).bind(matchId).all<{ user_id: string; result: number }>();
        const players = parts.results ?? [];
        if (players.length !== 2) return;
        const loser = players.find((p) => p.result <= LOSS_AT)?.user_id ?? null;

        const verdict = await crashVoidFor(ctx, lobbyId, players.map((p) => p.user_id), loser);
        if (!verdict.voidFor) return;

        const claim = await ctx.db.prepare(
            `UPDATE matches SET rated = 0, unrated_reason = 'game_crashed', crashed_user_id = ?
              WHERE id = ? AND rated = 1`,
        ).bind(verdict.voidFor, matchId).run();
        if (!claim.changes) return;

        const replayed = await withLadderLock(() => recomputeLadder(ctx.db));
        log.info(
            { match_id: matchId, lobby_id: lobbyId, crashed: verdict.voidFor, replayed },
            'rated match voided after its loser\'s game was verified as a crash; ladder replayed',
        );

        // Both players learn it stopped counting. Results are kept — the card shows what the
        // recording said — and the ratings are null: nothing moved.
        void notifyMatchesChanged(ctx, matchId);
        ctx.globalChat.announceMatchRated({
            matchId,
            lobbyId,
            modId: match.mod_id,
            mapName: match.map_name,
            perUser: new Map(players.map((p) => [p.user_id, { result: p.result, before: null, after: null }])),
            unratedReason: 'game_crashed',
        });
    } catch (err) {
        log.info({ match_id: matchId, err: String(err) }, 'crash void check failed');
    }
}

/**
 * The readings of THIS user that are still waiting on a match that never came. A history
 * read is the one moment the server can be sure somebody is looking, and the last hook that
 * can fire for a room whose readings arrived before its walkouts had aged past the grace.
 */
async function foundPendingForUser(
    ctx: AppContext,
    log: FastifyBaseLogger,
    userId: string,
): Promise<void> {
    try {
        // The same floor the rule applies, asked in SQL as well so the backlog is not even
        // walked. Both limits live here: nothing from before founding existed, nothing older
        // than a report would be allowed to be. See foundingEnabledFromMs.
        const floorMs = Math.max(
            await foundingEnabledFromMs(ctx), Date.now() - MAX_AGE_MS);
        const floor = new Date(floorMs).toISOString().replace('T', ' ').slice(0, 19);
        const rows = await ctx.db.prepare(
            `SELECT DISTINCT c.lobby_id AS lobby_id
               FROM match_confirmations c
               JOIN lobbies l ON l.id = c.lobby_id
              WHERE c.user_id = ? AND c.match_id IS NULL
                AND l.competitive = 1 AND l.status = 'closed'
                AND l.started_at IS NOT NULL AND l.started_at >= ?
                AND NOT EXISTS (SELECT 1 FROM matches m WHERE m.lobby_id = c.lobby_id)
              ORDER BY c.created_at DESC
              LIMIT 10`,
        ).bind(userId, floor).all<{ lobby_id: string }>();
        for (const r of rows.results ?? []) {
            await foundMatchFromReadings(ctx, log, r.lobby_id);
        }
    } catch (err) {
        log.info({ user_id: userId, err: String(err) }, 'pending founding check failed');
    }
}

/**
 * A founded match is an INFERENCE, and a later reading of the same game that contradicts
 * it undoes it — the rating is replayed out of the ladder and the row is kept, marked
 * `contradicted_founding`. A match decided by a recording is never touched here.
 *
 * <p><b>Except when the contradiction comes from the player who walked out.</b> That is the
 * dodger's own late reading, and letting it undo his loss would hand him the exact escape
 * founding exists to close. His socket row still stands; his reading is logged and ignored.</p>
 */
async function maybeRevertContradictedFounding(
    ctx: AppContext,
    log: FastifyBaseLogger,
    lobbyId: string,
    matchId: string,
): Promise<void> {
    try {
        const match = await ctx.db.prepare(
            `SELECT decided_by, rated, game_seed, game_host_time, created_at FROM matches WHERE id = ?`,
        ).bind(matchId).first<{
            decided_by: string | null; rated: number | null;
            game_seed: number | null; game_host_time: number | null; created_at: string;
        }>();
        if (!match || match.decided_by !== 'founded' || match.rated !== 1) return;

        const parts = await ctx.db.prepare(
            `SELECT user_id, result FROM match_participants WHERE match_id = ?`,
        ).bind(matchId).all<{ user_id: string; result: number }>();
        const stored = new Map((parts.results ?? []).map((p) => [p.user_id, p.result] as [string, number]));

        const confs = await ctx.db.prepare(
            `SELECT user_id, result, game_seed, game_host_time FROM match_confirmations WHERE lobby_id = ?`,
        ).bind(lobbyId).all<{ user_id: string; result: number; game_seed: number | null; game_host_time: number | null }>();

        const walkouts = await loadWalkouts(ctx, lobbyId, new Set());
        const walkedOut = new Set(walkouts.filter((w) => w.source === 'socket').map((w) => w.userId));

        for (const c of confs.results ?? []) {
            const mine = stored.get(c.user_id);
            if (mine === undefined || !isDecided(c.result)) continue;
            // Same game, or it is not a reading of this match at all.
            if (c.game_seed === null || c.game_host_time === null) continue;
            if (match.game_seed !== null
                && (c.game_seed !== match.game_seed || c.game_host_time !== match.game_host_time)) continue;
            if (compareReadings(mine, c.result) !== 'disagree') continue;

            if (walkedOut.has(c.user_id)) {
                log.warn({ match_id: matchId, user_id: c.user_id },
                    'a founded match is contradicted by the player who walked out; ignored');
                continue;
            }

            const claim = await ctx.db.prepare(
                `UPDATE matches SET rated = 0, unrated_reason = 'contradicted_founding'
                 WHERE id = ? AND decided_by = 'founded' AND rated = 1`,
            ).bind(matchId).run();
            if (!claim.changes) return;
            await ctx.db.prepare(
                `UPDATE match_participants SET result = 0.5 WHERE match_id = ?`,
            ).bind(matchId).run();
            const replayed = await withLadderLock(() => recomputeLadder(ctx.db));
            log.warn(
                { match_id: matchId, lobby_id: lobbyId, contradicted_by: c.user_id, replayed },
                'founded match contradicted by a later reading; reverted and ladder replayed',
            );
            void notifyMatchesChanged(ctx, matchId);
            return;
        }
    } catch (err) {
        log.info({ match_id: matchId, err: String(err) }, 'contradiction check failed');
    }
}

/**
 * The three paths that rate a match AFTER it was stored, for the database harness
 * (scripts/test-admin.ts), which exercises the new-account fence in each. Not for use by the
 * server; the routes call these directly.
 */
export const latePathsForTests = {
    maybeDecideByAbandonLater,
    maybeUpgradeFromConfirmation,
    maybeRateAwaitingTeamMatch,
};

export function registerMatchesRest(app: FastifyInstance, ctx: AppContext): void {
    // The rooms ask through this door — see foundingHook for why it is a door and not an
    // import.
    attachFoundingHook(async (lobbyId) => {
        await foundMatchFromReadings(ctx, app.log, lobbyId);
    });

    // POST /matches — host reports a finished game.
    app.post('/matches', {
        preHandler: [requireAuth(), ipRateLimit(ctx, Limits.LobbyCreateIp)],
    }, async (req, reply) => {
        const userId = req.userId!;
        const body = (req.body ?? null) as ReportMatchBody | null;
        if (!body) throw Errors.BadRequest('JSON body required');
        if (!Array.isArray(body.participants) || body.participants.length < 2) {
            throw Errors.BadRequest('participants[] must have ≥ 2 entries');
        }
        if (!body.mod_id || !body.mod_combined_hash) {
            throw Errors.BadRequest('mod_id and mod_combined_hash required');
        }
        if (!body.started_at || !body.ended_at) {
            throw Errors.BadRequest('started_at and ended_at required');
        }

        let rosterAtStart: string | null = null;
        // Read from the ROOM, never from the report: a client must not be able to promote
        // its own match into the ladder, and this row is already being fetched to validate
        // the reporter. Null when there was no room at all — see RatabilityInput.
        let roomIsCompetitive: boolean | null = null;
        let roomStartedAtMs: number | null = null;
        // The bracket match this game was for, and the teams the room froze at Start.
        let tournamentMatchId: string | null = null;
        let teamsAtStart: string | null = null;
        if (body.lobby_id) {
            const lobby = await ctx.db.prepare(
                `SELECT host_user_id, roster_at_start, competitive, started_at,
                        tournament_match_id, teams_at_start
                   FROM lobbies WHERE id = ?`,
            ).bind(body.lobby_id).first<{
                host_user_id: string;
                roster_at_start: string | null;
                competitive: number;
                started_at: string | null;
                tournament_match_id: string | null;
                teams_at_start: string | null;
            }>();
            if (!lobby) throw Errors.NotFound('Lobby');
            // Whoever is host NOW. After a mid-match host migration that is the player the
            // server promoted, and letting them report is what stops a host dodging a loss
            // by closing his launcher — see the abandonment rule below.
            if (lobby.host_user_id !== userId) throw Errors.Forbidden();
            rosterAtStart = lobby.roster_at_start;
            roomIsCompetitive = lobby.competitive === 1;
            roomStartedAtMs = sqliteTimestampToMs(lobby.started_at);
            tournamentMatchId = lobby.tournament_match_id ?? null;
            teamsAtStart = lobby.teams_at_start ?? null;
            // Where the host reported from, hashed, for the new-account rule.
            await recordIpHash(ctx, body.lobby_id, userId, requestIpHash(ctx, req));
        } else {
            const self = body.participants.find((p) => p.user_id === userId);
            if (!self) throw Errors.Forbidden();
        }

        // A match the server already FOUNDED from the players' readings — the host never
        // reported in time: his launcher died, or he left. This report is late, and it is not
        // a second match: it is his reading of the same game, stored beside the others and
        // given exactly one power, to contradict the inference and undo it.
        if (body.lobby_id) {
            const founded = await findFoundedMatch(ctx, body.lobby_id);
            if (founded) {
                const own = body.participants.find((p) => p.user_id === userId);
                const civs: NameMap = {};
                const homeCities: NameMap = {};
                for (const p of body.participants) {
                    if (p.civ?.trim()) civs[p.user_id] = p.civ.trim().slice(0, NAME_MAP_MAX_LEN);
                    if (p.home_city?.trim()) homeCities[p.user_id] = p.home_city.trim().slice(0, NAME_MAP_MAX_LEN);
                }
                await upsertReading(ctx, body.lobby_id, userId, own?.result ?? 0.5, {
                    replaySha: normaliseSha256(body.replay_sha256),
                    gameSeed: normaliseFingerprint(body.game_seed),
                    gameHostTime: normaliseFingerprint(body.game_host_time),
                }, civs, homeCities);
                // The host's map fills what the founding left blank: it was stored as a reading
                // and nothing used to apply it.
                const foundedRoster = parseRoster(rosterAtStart);
                if (foundedRoster !== null) {
                    try {
                        await fillMissingCivs(ctx, founded.id,
                            sanitiseNameMap(civs, foundedRoster), sanitiseNameMap(homeCities, foundedRoster));
                    } catch (err) {
                        req.log.info({ match_id: founded.id, err: String(err) },
                            'late report could not fill civilizations');
                    }
                }
                await maybeRevertContradictedFounding(ctx, req.log, body.lobby_id, founded.id);
                const state = await ctx.db.prepare(
                    `SELECT rated, unrated_reason FROM matches WHERE id = ?`,
                ).bind(founded.id).first<{ rated: number | null; unrated_reason: string | null }>();
                req.log.info({ match_id: founded.id, lobby_id: body.lobby_id, user_id: userId },
                    'late report stored as a reading of a founded match');
                return reply.send({
                    match_id: founded.id,
                    rated: state?.rated === 1,
                    unrated_reason: state?.unrated_reason ?? null,
                    rating_changes: [],
                    founded: true,
                });
            }
        }

        // Every reported player must actually have been in the room when the game
        // started. Without this the only thing POST /matches checked was that the
        // REPORTER was the host — so a host could name any user id as the loser and
        // take their rating down for a game they never played.
        //
        // Against the roster frozen at Start, NOT against lobby_members: leaving a
        // room deletes that row, and the player most likely to leave first is the one
        // who just lost. Live membership would reject most real matches. The fallback
        // to lobby_members only covers a room that started before roster_at_start
        // existed — one deploy's worth of in-flight games, and it fails towards "not
        // rated", never towards rating something unverified.
        let allParticipantsInLobby = false;
        if (body.lobby_id) {
            const ids = new Set(body.participants.map((p) => p.user_id));
            const frozen = parseRoster(rosterAtStart);
            if (frozen !== null) {
                allParticipantsInLobby = [...ids].every((id) => frozen.has(id));
            } else {
                const list = [...ids];
                const placeholders = list.map(() => '?').join(',');
                const found = await ctx.db.prepare(
                    `SELECT COUNT(DISTINCT user_id) AS n FROM lobby_members
                     WHERE lobby_id = ? AND role <> 'spectator' AND user_id IN (${placeholders})`,
                ).bind(body.lobby_id, ...list).first<{ n: number }>();
                allParticipantsInLobby = (found?.n ?? 0) === ids.size;
            }
        }

        // Asked BEFORE the insert rather than letting the unique index throw: the
        // insert runs inside a transaction with the participants, so a constraint
        // error would roll the whole match out of the history. A duplicate is stored
        // like any other match, just without the hash and without a rating.
        // (Two reports of the same file landing in the same millisecond would still
        // hit the index — that is what it is there for, and it cannot happen from one
        // launcher reporting one match.)
        const replaySha = normaliseSha256(body.replay_sha256);
        const gameSeed = normaliseFingerprint(body.game_seed);
        const gameHostTime = normaliseFingerprint(body.game_host_time);

        let duplicateRecording = false;
        if (replaySha !== null) {
            const seen = await ctx.db.prepare(
                `SELECT 1 FROM matches WHERE replay_sha256 = ? LIMIT 1`,
            ).bind(replaySha).first();
            duplicateRecording = !!seen;
        }
        // The stronger half of the same question. The hash identifies the FILE, so
        // re-packing a recording produces a new one and slips past; the seed and host
        // clock identify the GAME, and no amount of re-encoding changes those.
        if (!duplicateRecording && gameSeed !== null && gameHostTime !== null) {
            const seenGame = await ctx.db.prepare(
                `SELECT 1 FROM matches WHERE game_seed = ? AND game_host_time = ? LIMIT 1`,
            ).bind(gameSeed, gameHostTime).first();
            duplicateRecording = !!seenGame;
        }

        const matchId = uuid();
        const totalResult = body.participants.reduce((sum, p) => sum + p.result, 0);
        if (totalResult > body.participants.length / 2 + 0.001) {
            throw Errors.BadRequest('Results sum exceeds N/2 — invalid pattern');
        }

        const inserts = [
            ctx.db.prepare(
                `INSERT INTO matches (id, lobby_id, host_user_id, mod_id, mod_combined_hash,
                                      map_name, map_pool, duration_seconds, started_at, ended_at,
                                      replay_sha256, game_seed, game_host_time,
                                      tournament_match_id, room_teams)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ).bind(
                matchId,
                body.lobby_id ?? null,
                userId,
                body.mod_id,
                body.mod_combined_hash,
                body.map_name ?? null,
                body.map_pool ?? null,
                Math.max(0, body.duration_seconds | 0),
                body.started_at,
                body.ended_at,
                duplicateRecording ? null : replaySha,
                duplicateRecording ? null : gameSeed,
                duplicateRecording ? null : gameHostTime,
                tournamentMatchId,
                teamsAtStart,
            ),
        ];
        for (const p of body.participants) {
            inserts.push(ctx.db.prepare(
                `INSERT INTO match_participants
                     (match_id, user_id, team, civ, home_city, score, result, ip_hash)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ${LATEST_IP_HASH_SQL})`,
            ).bind(matchId, p.user_id, p.team | 0, p.civ ?? null, p.home_city ?? null,
                   p.score | 0, p.result, body.lobby_id ?? '', p.user_id));
        }
        await ctx.db.batch(inserts);

        // Whoever confirmed before this report arrived may have read civilizations the
        // report did not carry — the host reports before the recording exists, the guest
        // who lost is out of the room first. Gaps only; see fillMissingCivs.
        if (body.lobby_id) {
            try {
                await applyConfirmedCivs(ctx, req.log, body.lobby_id, matchId);
            } catch (err) {
                req.log.info({ match_id: matchId, err: String(err) },
                    'earlier confirmations could not fill civilizations');
            }
        }

        // Decide ONCE whether this scores, and keep the reason: it goes back in the
        // response so the launcher can tell the player the truth without owning a
        // copy of the policy. A match that does not score is still stored above —
        // the history is a record of what was played, not of what was rated.
        let unratedReason: UnratedReason | null = ratabilityReason({
            modId: body.mod_id,
            rankedModIds: ctx.config.rankedModIds,
            participants: body.participants,
            hasLobby: !!body.lobby_id,
            roomIsCompetitive,
            allParticipantsInLobby,
            startedAt: body.started_at,
            endedAt: body.ended_at,
            durationSeconds: body.duration_seconds,
            nowMs: Date.now(),
        });
        if (unratedReason === null && replaySha !== null && duplicateRecording) {
            unratedReason = 'duplicate_recording';
        }

        // Which ladder this belongs to. Derived from the report's own shape, so it can
        // never disagree with the participants that are about to be rated; null here only
        // for a shape ratabilityReason already refused with `not_1v1`.
        const shape = matchShape(body.participants);
        const ratingMode: RatingMode = shape === 'team' ? 'team' : 'default';

        // The room promised one line-up and the recording shows another: stored, shown with both
        // line-ups, not rated. Before the team evidence below — a mismatch is final, not pending.
        if (unratedReason === null && shape === 'team'
            && teamsMismatch(body.participants, parseRoomTeams(teamsAtStart))) {
            unratedReason = 'teams_mismatch';
            req.log.info({ match_id: matchId }, 'team match not rated: the recording\'s sides differ from the room\'s');
        }

        // A TEAM match is not rated on the reporter's word alone. His report is his own
        // side's reading; the ladder waits for one from the other side that agrees, on the
        // same game (`teamEvidenceMet`). Unlike every other reason this one is temporary —
        // POST /matches/confirm clears it when the witness arrives.
        //
        // Checked HERE as well as there because the order is not guaranteed: the player
        // who just lost usually leaves first, so their confirmation routinely lands before
        // the host has reported at all.
        if (unratedReason === null && shape === 'team') {
            const met = await teamEvidenceForMatch(
                ctx, body.lobby_id ?? null, body.participants, userId,
                { seed: gameSeed, hostTime: gameHostTime },
            );
            if (!met) unratedReason = 'awaiting_confirmation';
        }

        // Nobody won — but somebody may simply have walked out. This is the only rule in
        // the project that moves rating from an ABSENCE of evidence, so it is fenced in
        // hard: competitive rooms only, only when the recording could not answer (a
        // recording that names a winner always outranks an inference), and only through
        // the brakes in decideByAbandon. Best-effort: a failure here leaves the match
        // exactly as it was.
        let decidedBy: string | null = null;
        if (unratedReason === 'no_decided_result' && roomIsCompetitive && body.lobby_id) {
            try {
                const verdict = await abandonVerdict(
                    ctx,
                    body.lobby_id,
                    body.participants.map((p) => p.user_id),
                    roomStartedAtMs,
                    replaySha !== null || gameSeed !== null,
                );
                if (verdict.winnerId && verdict.loserId) {
                    // Rewrite the results in the parsed body, which is what feeds
                    // applyMatch AND the payload sent to both players — so the guest's
                    // end-of-match card shows the same outcome the ladder was given.
                    for (const part of body.participants) {
                        part.result = part.user_id === verdict.winnerId ? 1 : 0;
                    }
                    await ctx.db.batch(body.participants.map((part) => ctx.db.prepare(
                        `UPDATE match_participants SET result = ? WHERE match_id = ? AND user_id = ?`,
                    ).bind(part.result, matchId, part.user_id)));

                    unratedReason = null;
                    // A sentinel, not a user id: every other writer of this column stores
                    // the player whose late reading decided the match, and no user id can
                    // collide with this (they are uuids). It is what makes an abandonment
                    // findable afterwards — by `admin.ts`, and by anyone disputing one.
                    decidedBy = 'abandon';
                    req.log.info(
                        { match_id: matchId, winner: verdict.winnerId, loser: verdict.loserId },
                        'match decided by abandonment',
                    );
                } else {
                    req.log.info({ match_id: matchId, reason: verdict.reason },
                        'abandonment did not decide the match');
                }
            } catch (err) {
                req.log.info({ match_id: matchId, err: String(err) },
                    'abandonment check failed');
            }
        }

        // A verified crash of the LOSER voids the match instead of scoring it. Asked after
        // every other verdict, because it applies to a decided match only, and bounded per
        // player per window in decideCrashVoid. The evidence frame may still be on its way —
        // maybeVoidByCrashLater is the second look, from the crasher's own confirmation.
        let crashedUserId: string | null = null;
        if (unratedReason === null && roomIsCompetitive && body.lobby_id && shape === 'default') {
            try {
                const loser = body.participants.find((p) => p.result <= LOSS_AT)?.user_id ?? null;
                const verdict = await crashVoidFor(
                    ctx, body.lobby_id, body.participants.map((p) => p.user_id), loser);
                if (verdict.voidFor) {
                    unratedReason = 'game_crashed';
                    crashedUserId = verdict.voidFor;
                    req.log.info({ match_id: matchId, crashed: verdict.voidFor },
                        'match voided: the loser\'s game crashed, verified');
                } else if (loser !== null) {
                    req.log.info({ match_id: matchId, reason: verdict.reason },
                        'crash did not void the match');
                }
            } catch (err) {
                req.log.info({ match_id: matchId, err: String(err) }, 'crash void check failed');
            }
        }

        // A brand-new account, a very short match and an opponent on the same network: stored, not
        // rated (src/elo/newAccount.ts). Asked of the stored rows, which now carry the IP hashes.
        if (unratedReason === null && await isNewAccountShortMatch(ctx, matchId)) {
            unratedReason = 'new_account_short';
        }

        let rated: RatedMatch | null = null;
        if (unratedReason === null) {
            rated = await withLadderLock(() => rateStoredMatch(ctx.db, matchId, ratingMode));
        } else {
            req.log.info(
                { match_id: matchId, mod_id: body.mod_id, players: body.participants.length,
                  unrated_reason: unratedReason },
                'match stored but not rated',
            );
        }

        // Kept on the row, not only in the response. Until now the verdict was computed,
        // sent and logged but never stored, so a match that went down undecided could not be
        // re-examined later — the row did not remember it was waiting for an answer, which is
        // what made a correction impossible.
        //
        // Written AFTER the rating, not before: applyMatch can throw, and a row claiming
        // `rated = 1` with no ratings behind it is exactly the inconsistency the correction
        // path goes to some length to avoid creating.
        await ctx.db.prepare(
            `UPDATE matches SET unrated_reason = ?, rated = ?, decided_by = ?, rating_mode = ?,
                                crashed_user_id = ?
             WHERE id = ?`,
        ).bind(
            unratedReason, unratedReason === null ? 1 : 0, decidedBy,
            // Stored even when the match did not rate, and that is deliberate: a row
            // waiting on a confirmation has to remember which ladder it is waiting FOR,
            // or the upgrade below would have to guess.
            ratingMode, crashedUserId, matchId,
        ).run();

        const diff: RatingDiff = rated?.perPlayer ?? new Map();
        const extras = await ratingExtras(ctx, matchId, ratingMode, rated);

        // Built once and sent twice: to the room over the socket, and back to the
        // host in the response. The per-participant RESULT is the load-bearing part
        // and not just the ratings — the guest has no recording of their own, so
        // without it their end-of-match card could only say "no result" even when
        // they had won. Each copy passes through resultParticipantsFor for its
        // recipient: a player this match did not finish placing keeps his rating to
        // himself (src/elo/placementPrivacy.ts).
        const participantsPayload = body.participants.map((p) => {
            const d = diff.get(p.user_id);
            return {
                ...(extras.perUser.get(p.user_id) ?? {}),
                user_id: p.user_id,
                result: p.result,
                rating_before: d?.before ?? null,
                rating_after: d?.after ?? null,
            };
        });

        if (body.lobby_id) {
            // Evidence only, and deliberately AFTER everything that matters: the match
            // is inserted and rated by now, so a failure in here cannot cost the report.
            try {
                await tieConfirmations(
                    ctx, req.log, body.lobby_id, matchId,
                    new Map(body.participants.map((p) => [p.user_id, p.result as number] as [string, number])),
                    { seed: gameSeed, hostTime: gameHostTime },
                );
            } catch (err) {
                req.log.info({ match_id: matchId, err: String(err) },
                    'confirmations could not be tied');
            }

            // The guest routinely leaves before the host, so their reading is often already
            // waiting here when the report lands. If this match went down undecided and one
            // of them can decide it, do it now rather than leaving it unrated forever.
            //
            // The response has already been built from `diff`, so a correction made here is
            // NOT in it — which is correct: the host's own card shows what their report said,
            // and the announcement inside handles telling both players about the change.
            try {
                await maybeUpgradeFromConfirmation(ctx, req.log, body.lobby_id, matchId);
            } catch (err) {
                req.log.info({ match_id: matchId, err: String(err) },
                    'late reading could not be applied');
            }

            // The team counterpart: this match may have gone down 'awaiting_confirmation'
            // a moment ago while the opposing side's reading was ALREADY on file — the
            // usual ordering, since the losing side leaves first. tieConfirmations has
            // just run, so by now the evidence is written down as well as computable.
            try {
                await maybeRateAwaitingTeamMatch(ctx, req.log, body.lobby_id, matchId);
            } catch (err) {
                req.log.info({ match_id: matchId, err: String(err) },
                    'team match could not be rated');
            }

            // AFTER the two upgrade helpers above, because either can turn an undecided
            // report into a real result, and the bracket must see the final verdict. Before
            // the room closes, which is merely tidy.
            await maybeAdvanceTournament(ctx, req.log, matchId);

            await ctx.db.prepare(
                `UPDATE lobbies SET status = 'closed', closed_at = datetime('now') WHERE id = ?`,
            ).bind(body.lobby_id).run();

            // BEFORE the close, and the order is load-bearing: closing the sockets is
            // how the room used to end, which left the guest with nothing but three
            // polls of the match history to discover whether they had won. The `ws`
            // library queues the close frame behind data already queued on the same
            // sender, so this arrives first.
            //
            // One frame PER RECIPIENT: a participant this match did not finish placing reaches
            // the others without his rating (src/elo/placementPrivacy.ts) — his result and his
            // progress stay — while he sees his own.
            const reported = {
                ...extras.top,
                type: 'match_reported',
                match_id: matchId,
                lobby_id: body.lobby_id,
                map_name: body.map_name ?? null,
                duration_seconds: Math.max(0, body.duration_seconds | 0),
                rated: unratedReason === null,
                unrated_reason: unratedReason,
                // What the room promised and what the game was, for the "didn't count" card.
                ...(unratedReason === 'teams_mismatch'
                    ? {
                        ingame_teams: sidesFromParticipants(body.participants),
                        room_teams: sidesFromRoomTeams(parseRoomTeams(teamsAtStart)),
                    }
                    : {}),
            };
            ctx.rooms.publishPerUser(body.lobby_id, (recipientId) => ({
                ...reported,
                participants: resultParticipantsFor(participantsPayload, recipientId),
            }));

            ctx.rooms.close(body.lobby_id, 4007, 'match_reported');
            finalizeRoom(body.lobby_id);
        }

        // Not awaited: none may slow down or fail the report.
        void checkPairAlerts(ctx, req.log, matchId);
        void notifyMatchesChanged(ctx, matchId);
        void maybePostMonthlyHighlights(ctx, req.log);

        return reply.send({
            ...extras.top,
            match_id: matchId,
            rated: unratedReason === null,
            unrated_reason: unratedReason,
            ...(unratedReason === 'teams_mismatch'
                ? {
                    ingame_teams: sidesFromParticipants(body.participants),
                    room_teams: sidesFromRoomTeams(parseRoomTeams(teamsAtStart)),
                }
                : {}),
            // As the reporting host may see them: the same rule as the room's frame above.
            rating_changes: resultParticipantsFor(participantsPayload, userId),
        });
    });

    // POST /matches/civs — the civilizations and home cities a participant's recording names, and
    // NOTHING else: no result, no seed, no reading stored, no decision asked. It exists for the
    // HOST, whose report usually goes out before the recording exists and who may not confirm his
    // own report (that would echo his verdict as the other side's evidence). Fills gaps only, so
    // it can change nobody's rating and can never overwrite a civilization already stored.
    app.post('/matches/civs', {
        preHandler: [requireAuth(), ipRateLimit(ctx, Limits.LobbyCreateIp)],
    }, async (req, reply) => {
        const userId = req.userId!;
        const body = (req.body ?? null) as {
            lobby_id?: string;
            civs?: Record<string, string>;
            home_cities?: Record<string, string>;
        } | null;
        if (!body?.lobby_id) throw Errors.BadRequest('lobby_id required');

        const lobby = await ctx.db.prepare(
            `SELECT roster_at_start FROM lobbies WHERE id = ?`,
        ).bind(body.lobby_id).first<{ roster_at_start: string | null }>();
        if (!lobby) throw Errors.NotFound('Lobby');
        const roster = parseRoster(lobby.roster_at_start);
        if (roster === null || !roster.has(userId)) throw Errors.Forbidden();

        const civs = sanitiseNameMap(body.civs, roster);
        const homeCities = sanitiseNameMap(body.home_cities, roster);
        const match = await ctx.db.prepare(
            `SELECT id FROM matches WHERE lobby_id = ? ORDER BY created_at DESC LIMIT 1`,
        ).bind(body.lobby_id).first<{ id: string }>();
        if (!match) return reply.send({ ok: true, matched: false, filled: 0 });

        const filled = await fillMissingCivs(ctx, match.id, civs, homeCities);
        if (filled > 0) {
            req.log.info({ match_id: match.id, user_id: userId, filled }, 'civilizations filled from a participant');
        }
        return reply.send({ ok: true, matched: true, filled });
    });

    // POST /matches/confirm — the OTHER player's own reading of a match.
    //
    // Reporting stays host-only (N reporters would insert N copies of one match), so
    // this is a separate, smaller thing: a second opinion, stored and compared, that
    // changes nothing about whether the match scores. See the migration for why.
    app.post('/matches/confirm', {
        preHandler: [requireAuth(), ipRateLimit(ctx, Limits.LobbyCreateIp)],
    }, async (req, reply) => {
        const userId = req.userId!;
        const body = (req.body ?? null) as {
            lobby_id?: string;
            result?: number;
            replay_sha256?: string;
            game_seed?: number | null;
            game_host_time?: number | null;
            /** What THIS reading's recording said each player played: user id → civilization
             *  display name. Optional; a launcher older than migration 0019 never sends it. */
            civs?: Record<string, string>;
            /** Same shape, the home city each player brought. */
            home_cities?: Record<string, string>;
        } | null;
        if (!body?.lobby_id) throw Errors.BadRequest('lobby_id required');

        const result = typeof body.result === 'number' ? body.result : 0.5;
        if (result !== 0 && result !== 0.5 && result !== 1) {
            throw Errors.BadRequest('result must be 0, 0.5 or 1');
        }

        const lobby = await ctx.db.prepare(
            `SELECT roster_at_start FROM lobbies WHERE id = ?`,
        ).bind(body.lobby_id).first<{ roster_at_start: string | null }>();
        if (!lobby) throw Errors.NotFound('Lobby');

        // Checked against the roster frozen at Start, for exactly the reason the report
        // is: leaving a room DELETES the lobby_members row, and the player sending this
        // is usually the first one out. A room with no frozen roster predates the column
        // and cannot be checked, so it is refused rather than trusted.
        const roster = parseRoster(lobby.roster_at_start);
        if (roster === null || !roster.has(userId)) throw Errors.Forbidden();
        await recordIpHash(ctx, body.lobby_id, userId, requestIpHash(ctx, req));

        // The reading's civilizations, kept only for players who were in the room. Stored
        // with the confirmation so that a report arriving AFTER this can still use them.
        const civs = sanitiseNameMap(body.civs, roster);
        const homeCities = sanitiseNameMap(body.home_cities, roster);

        await upsertReading(ctx, body.lobby_id, userId, result, {
            replaySha: normaliseSha256(body.replay_sha256),
            gameSeed: normaliseFingerprint(body.game_seed),
            gameHostTime: normaliseFingerprint(body.game_host_time),
        }, civs, homeCities);

        // A reading is the one moment the server can be sure a game just ended for somebody.
        // If anyone else in the room has quietly gone, this is when to find out — before the
        // verdicts below read their socket as still alive.
        ctx.rooms.get(body.lobby_id)?.probeLiveness();

        // If the host already reported, compare now; otherwise the report will, when it
        // arrives. Either order works, which is the point of keying by lobby.
        const match = await ctx.db.prepare(
            `SELECT id, game_seed, game_host_time FROM matches
             WHERE lobby_id = ? ORDER BY created_at DESC LIMIT 1`,
        ).bind(body.lobby_id).first<{
            id: string; game_seed: number | null; game_host_time: number | null;
        }>();

        if (!match) {
            // No report yet. If nobody is left in the room to make one, the readings are all
            // the server will ever hear — see foundMatchFromReadings for what they may found.
            const foundedId = await foundMatchFromReadings(ctx, req.log, body.lobby_id);
            return reply.send({ ok: true, matched: foundedId !== null, founded: foundedId !== null });
        }

        // A founded match is an inference; this reading may be the one that contradicts it.
        // Asked FIRST, before anything below could act on a row that is about to be undone.
        await maybeRevertContradictedFounding(ctx, req.log, body.lobby_id, match.id);

        // The crasher's own launcher sends its evidence a moment before this reading, so this
        // is where a match the opponent already reported and scored learns the loser's game
        // crashed.
        await maybeVoidByCrashLater(ctx, req.log, body.lobby_id, match.id);

        if (match) {
            // The report is already in: whatever it left blank, this reading fills now.
            try {
                const filled = await fillMissingCivs(ctx, match.id, civs, homeCities);
                if (filled > 0) {
                    req.log.info({ match_id: match.id, user_id: userId, filled },
                        'civilizations filled from a confirmation');
                }
            } catch (err) {
                req.log.info({ match_id: match.id, err: String(err) },
                    'confirmation could not fill civilizations');
            }

            const reported = await ctx.db.prepare(
                `SELECT user_id, result FROM match_participants WHERE match_id = ?`,
            ).bind(match.id).all<{ user_id: string; result: number }>();
            try {
                await tieConfirmations(
                    ctx, req.log, body.lobby_id, match.id,
                    new Map((reported.results ?? []).map((r) => [r.user_id, r.result] as [string, number])),
                    { seed: match.game_seed, hostTime: match.game_host_time },
                );
            } catch (err) {
                req.log.info({ lobby_id: body.lobby_id, err: String(err) },
                    'confirmations could not be tied');
            }

            // The other direction: the report is already in, and THIS reading may be the one
            // that can decide it. Same guard, same rule — the row is only eligible while it
            // says 'no_decided_result', so this can never overturn a decided match.
            // A team match stored waiting for exactly this reading.
            try {
                await maybeRateAwaitingTeamMatch(ctx, req.log, body.lobby_id, match.id);
            } catch (err) {
                req.log.info({ match_id: match.id, err: String(err) },
                    'team match could not be rated');
            }

            try {
                await maybeUpgradeFromConfirmation(ctx, req.log, body.lobby_id, match.id);
            } catch (err) {
                req.log.info({ lobby_id: body.lobby_id, err: String(err) },
                    'late reading could not be applied');
            }

            // LAST, and the order is the rule: a recording that names a winner outranks a
            // walkout, so the reading above gets first refusal and this only ever sees a
            // match it left undecided. This reading is also what the abandonment rule was
            // missing at report time — the fingerprint that its anti-farm brake demands,
            // which the host never has when the host is the one who walked out.
            await maybeDecideByAbandonLater(ctx, req.log, body.lobby_id, match.id);

            // The bracket, once every path above has had its say. A team match the ladder
            // refused for some other reason (a duplicate recording, a mod outside the ranked
            // list) never waited 'awaiting_confirmation', so nothing above would move its
            // bracket when the other side's reading lands — this does. Idempotent through
            // claimMatchResult, so the slot a path above already moved is a no-op here.
            await maybeAdvanceTournament(ctx, req.log, match.id);
        }

        return reply.send({ ok: true, matched: !!match });
    });

    app.get('/matches/history/:userId', {
        preHandler: [ipRateLimit(ctx, Limits.StatsIp)],
    }, async (req, reply) => {
        const userId = (req.params as { userId: string }).userId;
        // A reading of this user's that is still waiting on a report that never came may be
        // foundable by now — its walkouts have aged, the room has closed. Somebody is looking;
        // answer them with the match rather than with its absence.
        await foundPendingForUser(ctx, req.log, userId);
        const rows = await ctx.db.prepare(
            // m.rated / m.unrated_reason are stored columns (migration 0006) that this
            // endpoint simply never selected, so a history row could show that a match did
            // not count but never why — and the launcher's card was left inferring "nobody
            // recorded it", which is right for the common case and wrong for a team game, a
            // non-competitive room or a mod with no ladder. The reason it now carries maps
            // straight onto the explanations the end-of-match card already has.
            //
            // NULL on both means a row written before that migration: "we don't know",
            // which is not the same as "it counted", and the client treats it that way.
            // `competitive` is what the match was PLAYED AS (playedAs.ts), which is a different
            // question from `m.rated` beside it: a competitive match can end unrated because
            // nobody could read a recording. It is not a column on `matches` and must not become
            // one - the flag lives on the lobby precisely so a client can never claim it (migration
            // 0007) - so it is joined. LEFT, because `matches.lobby_id` is nullable and the
            // lobby may be gone; that yields NULL, which the client renders as nothing at all.
            `SELECT m.id, m.mod_id, m.map_name, m.map_pool, m.duration_seconds, m.started_at, m.ended_at,
                    m.created_at,
                    m.replay_object_key, m.replay_key, m.replay_uploaded_at, m.replay_size_bytes,
                    m.rated, m.unrated_reason,
                    COALESCE(m.rating_mode, 'default') AS rating_mode,
                    m.elo_factor, m.farm_streak, m.room_teams AS room_teams_json,
                    m.tournament_match_id,
                    ${TOURNAMENT_REF_COLUMNS},
                    ${PLAYED_COMPETITIVE_SQL} AS competitive,
                    l.game_rules AS game_rules,
                    mp.team, mp.civ, mp.score, mp.result,
                    mp.rating_before, mp.rating_after,
                    (SELECT COUNT(*) FROM match_participants WHERE match_id = m.id) AS player_count
             FROM match_participants mp
             JOIN matches m ON m.id = mp.match_id
             LEFT JOIN lobbies l ON l.id = m.lobby_id
             ${TOURNAMENT_REF_JOIN}
             WHERE mp.user_id = ?
             ORDER BY m.started_at DESC
             LIMIT 50`,
        ).bind(userId).all<Record<string, unknown> & { id: string }>();

        // `rated` is coerced to a real boolean here, and this is not cosmetic: SQLite has no
        // boolean type, the column is INTEGER, and better-sqlite3 hands it back as a JS number.
        // Sent raw it goes out as `1`, and a client that declares the field a boolean cannot
        // bind it — System.Text.Json throws, the exception aborts the WHOLE array, and one row
        // takes the entire history page down. That is exactly what shipped in launcher 1.0.13l:
        // the page sat on "Loading..." for ever.
        //
        // NULL is PRESERVED rather than folded into false. A row from before migration 0006 has
        // no answer, and "we don't know" is not "it did not count" — flattening it would make
        // every old match claim it was unrated.
        const now = new Date();
        // Whoever is reading, from the token the launcher always sends when signed in. This is a
        // public route, so it may be nobody — and then a player still being placed shows nobody
        // his numbers (src/elo/placementPrivacy.ts), the subject of this history included.
        const viewerId = req.userId ?? null;
        const subjectGames = await currentGames(ctx, [userId]);
        const matches: Array<Record<string, unknown> & { id: string }> = (rows.results ?? []).map((m) => {
            const {
                room_teams_json, replay_key, replay_uploaded_at, replay_size_bytes, ...rest
            } = withTournamentRef(m as Record<string, unknown> & { id: string });
            return historyRowFor({
                ...rest,
                id: m.id,
                rated: m.rated == null ? null : Boolean(m.rated),
                // Whether a competitive recording is in the bucket (src/replays/rest.ts), when it
                // expires, and its size - the one rule every match list uses (`replayView`). The
                // key itself stays on the server: the client asks for a signed link by match id.
                // `has_replay` is a real boolean for the reason `rated` is one.
                ...replayView({
                    replay_key: replay_key as string | null,
                    replay_uploaded_at: replay_uploaded_at as string | null,
                    replay_size_bytes: replay_size_bytes as number | null,
                }, now),
                // Same coercion and the same NULL rule, for the same two reasons. A match whose
                // lobby row is gone is "we don't know what kind of room this was", never "casual".
                competitive: m.competitive == null ? null : Boolean(m.competitive),
                // `tournament` (in `rest`) is the bracket this game was played for — the History
                // shows "{tournament} · {round}" instead of the map, and never an anti-farm
                // percentage on it. Null otherwise. Built by withTournamentRef, the same helper
                // the two community lists use (src/tournaments/matchRef.ts).
                // The teams the room froze at Start, as lists of user ids (Team 1 first). The
                // in-game sides are added below from the participants, for a team match only.
                room_teams: sidesFromRoomTeams(parseRoomTeams(room_teams_json as string | null)),
            }, userId, m.rating_mode === 'team' ? 'team' : 'default', viewerId, subjectGames);
        });
        await attachParticipants(ctx, matches, viewerId);

        // The in-game sides, read from the stored teams, for 4- and 6-player matches. The card
        // that says "didn't count: teams didn't match" names both line-ups.
        for (const m of matches) {
            const parts = (m.participants as Array<{ user_id: string; team: number }> | undefined) ?? [];
            m.ingame_teams = parts.length === 4 || parts.length === 6 ? sidesFromParticipants(parts) : null;
        }

        // Which of this player's matches were placement, and the one that finished it: the
        // History marks "Placement complete!" on that row. One ordinal per ladder, computed
        // over the player's whole rated history.
        const ordinals = await ctx.db.prepare(
            `SELECT m.id AS match_id, COALESCE(m.rating_mode, 'default') AS mode,
                    ROW_NUMBER() OVER (PARTITION BY COALESCE(m.rating_mode, 'default')
                                       ORDER BY m.created_at, m.id) AS ordinal
               FROM matches m JOIN match_participants p ON p.match_id = m.id
              WHERE p.user_id = ? AND m.rated = 1`,
        ).bind(userId).all<{ match_id: string; mode: string; ordinal: number }>();
        const ordinalOf = new Map((ordinals.results ?? []).map((r) => [r.match_id, r] as [string, typeof r]));
        for (const m of matches) {
            const o = ordinalOf.get(m.id);
            const required = placementRequired(o?.mode === 'team' ? 'team' : 'default');
            m.placement_index = o && o.ordinal <= required ? o.ordinal : null;
            m.placement_completed = !!o && o.ordinal === required;
        }
        return reply.send({ matches });
    });


    app.get('/matches/elo/:userId', {
        preHandler: [ipRateLimit(ctx, Limits.StatsIp)],
    }, async (req, reply) => {
        const userId = (req.params as { userId: string }).userId;
        const now = Date.now();
        // The player's OWN business — placement results and refunds — only when the request is
        // authenticated as that player. Everybody else gets the public standing.
        const self = req.userId === userId;
        // Migration 0034: the player keeps his rating to himself. Said to everybody (the launcher
        // shows "Hidden" instead of nothing, and his own Settings row reads it), never the number.
        const ownerPrivate = isRatingPrivate(userId);

        // A ladder this player is still being PLACED on goes to anybody else without its number —
        // rating, deviation and volatility, flat and under `ladders` alike — while he gets all of
        // it (src/elo/placementPrivacy.ts). Omitted rather than null: every launcher reads the
        // flat pair as plain numbers, and asks only for its own standing.
        const [solo, team] = await Promise.all([
            standingFor(ctx, userId, 'default', now, { self }).then((s) => standingShownTo(s, 'default', self, ownerPrivate)),
            standingFor(ctx, userId, 'team', now, { self }).then((s) => standingShownTo(s, 'team', self, ownerPrivate)),
        ]);

        // Decided games of every kind, all time: the pair launchers already shipped read. A result
        // of 0.5 is neither. The RATED record per ladder is in `ladders`.
        const tally = await ctx.db.prepare(
            `SELECT SUM(CASE WHEN result >= 0.999 THEN 1 ELSE 0 END) AS wins,
                    SUM(CASE WHEN result <= 0.001 THEN 1 ELSE 0 END) AS losses
             FROM match_participants WHERE user_id = ?`,
        ).bind(userId).first<{ wins: number | null; losses: number | null }>();
        const record = await ratedRecordFor(ctx, userId);
        const ratedSolo = record.get('default') ?? { wins: 0, losses: 0 };
        const ratedTeam = record.get('team') ?? { wins: 0, losses: 0 };

        const modeRow = await ctx.db.prepare('SELECT badge_mode FROM users WHERE id = ?')
            .bind(userId).first<{ badge_mode: string | null }>();

        const cover = await profileCover(ctx.db, userId);

        let refunds: Awaited<ReturnType<typeof refundsFor>> | undefined;
        if (self) {
            try { refunds = await refundsFor(ctx, userId); } catch { refunds = undefined; }
            reply.header('Cache-Control', 'private, no-store');
        }

        return reply.send({
            // ---- the flat fields every launcher reads ----
            rating: solo.rating,
            rd: solo.rd,
            volatility: solo.volatility,
            games_played: solo.games_played,
            wins: tally?.wins ?? 0,
            losses: tally?.losses ?? 0,
            // One endless season: the rated record, so an older launcher shows the right pair.
            season_wins: ratedSolo.wins,
            season_losses: ratedSolo.losses,
            ladder_rank: solo.ladder_rank,
            ladder_size: solo.ladder_size,
            rating_team: team.rating,
            rd_team: team.rd,
            games_played_team: team.games_played,
            season_wins_team: ratedTeam.wins,
            season_losses_team: ratedTeam.losses,
            ladder_rank_team: team.ladder_rank,
            ladder_size_team: team.ladder_size,
            // Omitted for a user id the server does not know, rather than invented.
            badge_mode: modeRow ? normalizeBadgeMode(modeRow.badge_mode) : undefined,
            // The picture behind his name, and who may know which it is.
            ...coverFields(cover, { self, ownerPrivate }),
            // There are no seasons any more: no history, no medals.
            past_seasons: [],
            season_titles: [],
            // ---- the standing per ladder (design 55d-55f) ----
            placement_required: { default: solo.placement_required, team: team.placement_required },
            ladders: { default: solo, team },
            rating_private: ownerPrivate,
            ...(refunds ? { refunds } : {}),
        });
    });

    // POST /matches/refunds/seen — the player pressed "Got it" on a refund notice. With no ids,
    // every unseen refund of the caller is marked. Only ever the caller's own rows.
    app.post('/matches/refunds/seen', {
        preHandler: [requireAuth(), ipRateLimit(ctx, Limits.StatsIp)],
    }, async (req, reply) => {
        const userId = req.userId!;
        const body = (req.body ?? {}) as { refund_ids?: unknown };
        const ids = Array.isArray(body.refund_ids)
            ? (body.refund_ids as unknown[]).filter((x): x is string => typeof x === 'string').slice(0, 50)
            : null;
        if (ids && ids.length > 0) {
            const marks = ids.map(() => '?').join(', ');
            await ctx.db.prepare(
                `UPDATE rating_refunds SET seen_at = datetime('now')
                  WHERE user_id = ? AND seen_at IS NULL AND refund_id IN (${marks})`,
            ).bind(userId, ...ids).run();
        } else {
            await ctx.db.prepare(
                `UPDATE rating_refunds SET seen_at = datetime('now') WHERE user_id = ? AND seen_at IS NULL`,
            ).bind(userId).run();
        }
        return reply.send({ ok: true });
    });
}
