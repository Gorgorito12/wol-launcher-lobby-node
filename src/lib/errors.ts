/**
 * Standard JSON error shape returned by every endpoint. Identical to the
 * original Worker's contract so the launcher's <c>LobbyApiException</c>
 * keeps parsing without any code changes.
 */
export interface ApiError {
    code: string;
    message: string;
    details?: Record<string, unknown>;
}

export function apiError(
    code: string,
    message: string,
    details?: Record<string, unknown>,
): ApiError {
    if (details) return { code, message, details };
    return { code, message };
}

/**
 * Thrown by route handlers to short-circuit with a structured JSON
 * error. The Fastify error hook in <c>index.ts</c> converts these into
 * the response envelope.
 */
export class HttpError extends Error {
    constructor(
        public readonly status: number,
        public readonly code: string,
        message: string,
        public readonly details?: Record<string, unknown>,
    ) {
        super(message);
        this.name = 'HttpError';
    }
}

export const Errors = {
    Unauthorized:    () => new HttpError(401, 'unauthorized',    'Authentication required.'),
    InvalidToken:    () => new HttpError(401, 'invalid_token',   'Session token is invalid or expired.'),
    Forbidden:       () => new HttpError(403, 'forbidden',       'Action not allowed for this user.'),
    NotFound:        (what: string) => new HttpError(404, 'not_found', `${what} not found.`),
    RateLimited:     (retryAfterSec: number) => new HttpError(
        429,
        'rate_limited',
        'Too many requests — slow down.',
        { retry_after: retryAfterSec },
    ),
    QuotaDegraded:   () => new HttpError(
        503,
        'quota_degraded',
        'Daily quota near exhaustion; only critical reads accepted.',
    ),
    QuotaExhausted:  () => new HttpError(
        503,
        'quota_exhausted',
        'Daily request quota exhausted — service will resume tomorrow.',
    ),
    BadRequest:      (msg: string, details?: Record<string, unknown>) =>
        new HttpError(400, 'bad_request', msg, details),
    LobbyFull:       () => new HttpError(409, 'lobby_full',     'Lobby has reached its player cap.'),
    // `details.lobby_id` names the room that is blocking, so a client can offer to leave it
    // instead of only saying that something, somewhere, is in the way. Optional: an older
    // caller that ignores details reads exactly the sentence it always did.
    AlreadyInLobby:  (details?: Record<string, unknown>) =>
        new HttpError(409, 'already_in_lobby', 'You are already in another lobby.', details),
    ModMismatch:     (details: Record<string, unknown>) => new HttpError(
        409,
        'mod_mismatch',
        'Local mod files do not match the host — repair or update before joining.',
        details,
    ),
    UserBanned:      () => new HttpError(403, 'user_banned',    'This account is banned from multiplayer.'),
    // A renewal refused because the Discord sign-in is too old (src/lib/jwt.ts,
    // SESSION_MAX_AGE_SECONDS). 403 and not 401 ON PURPOSE: a launcher signs out on a 401, and
    // the token it holds is still valid — it should be allowed to run out its days, after which
    // the ordinary 401 signs the player out. Launchers only log this; nobody reads the sentence.
    SessionTooOld:   () => new HttpError(
        403,
        'session_too_old',
        'This session can no longer be renewed — sign in with Discord again.',
    ),
    // BOTH LANGUAGES, and this is the one error where that is not decoration.
    //
    // Everything else here is localised by the launcher from the CODE, so the sentence is a
    // fallback nobody reads. This one is the exception by construction: the clients it refuses
    // are the ones too old to know the code. Both X-Launcher-Version and the launcher_too_old
    // handling arrive in v1.0.13, so anything at v1.0.12e or below fails the minimum
    // automatically AND has no idea what to do with the code - what it puts on screen is this
    // string, verbatim (CreateLobbyDialog calls ShowError(ex.Message); the join path uses it as
    // the body of its notice). It cannot be fixed for them later by shipping a launcher: they
    // are refused precisely because they will not take one.
    //
    // Spanish first because most of this community reads it and the launcher's own default is
    // es. A modern launcher never renders any of it - see MpNoticeLauncherTooOldBody.
    //
    // Carries the required version in the payload so the launcher can name it instead of
    // telling somebody they are "too old" and leaving them to work out what to do.
    LauncherTooOld:  (minVersion: string) => new HttpError(
        426,
        'launcher_too_old',
        'Este launcher es demasiado antiguo para el multijugador. Actualízalo y vuelve a '
        + 'intentarlo. · This launcher is too old for multiplayer. Update it and try again.',
        { min_version: minVersion },
    ),
    // A room bound to a bracket slot is not a public room: only the two entrants'
    // frozen rosters may enter it. The launcher localises by CODE, so the message here
    // is only what an OLD launcher shows verbatim — hence a full sentence.
    NotTournamentParticipant: () => new HttpError(
        403,
        'tournament_not_participant',
        'This room belongs to a tournament match between two other players.',
    ),
    // A room the quick-match queue opened admits only the two players it matched.
    NotMatchParticipant: () => new HttpError(
        403,
        'not_match_participant',
        'This room was opened for a quick match between two other players.',
    ),
    // A room for the host's friends (src/lobbies/friendsOnly.ts): a friend of the host, or
    // somebody the host invited, may enter; nobody else.
    FriendsOnly: () => new HttpError(
        403,
        'friends_only',
        "This room is for the host's friends and the players the host invites.",
    ),
    TournamentClosed: () => new HttpError(
        409,
        'tournament_closed',
        'Registration for this tournament is not open.',
    ),
    TournamentFull:   () => new HttpError(
        409,
        'tournament_full',
        'This tournament has no places left.',
    ),
    // Carries the cap so the launcher can name it rather than saying "too many".
    TournamentLimitReached: (limit: number) => new HttpError(
        409,
        'tournament_limit_reached',
        'You already have as many tournaments running as you may.',
        { limit },
    ),
    TournamentMatchNotReady: () => new HttpError(
        409,
        'tournament_match_not_ready',
        'This match is not ready to be played.',
    ),
    AlreadyEntered:   () => new HttpError(
        409,
        'already_entered',
        'You are already entered in this tournament.',
    ),
    // `reason` is one of validateRoster's refusals, so the launcher can say WHICH
    // player is the problem instead of rejecting the whole roster with no reason.
    RosterInvalid:    (reason: string) => new HttpError(
        400,
        'roster_invalid',
        'That line-up cannot enter this tournament.',
        { reason },
    ),
    // Seeding or starting a team tournament while some entrant is not a full line-up — a
    // draft tournament whose teams were never formed. The ids say which, so the launcher can
    // point at them; the sentence is what an older launcher shows verbatim.
    RosterIncomplete: (entrantIds: readonly string[], rosterSize: number) => new HttpError(
        409,
        'tournament_roster_incomplete',
        `Some entrants do not have a full line-up of ${rosterSize} yet. Form the teams first.`,
        { entrant_ids: [...entrantIds], roster_size: rosterSize },
    ),
    // A draft merge naming a player who no longer holds a place — withdrawn, rejected, or
    // already merged into another team.
    EntrantNotAvailable: () => new HttpError(
        409,
        'entrant_not_available',
        'One of those players is no longer available to join a team.',
    ),
    TeamFull:         () => new HttpError(
        409,
        'team_full',
        'This team has no room for another player.',
    ),
    NotTeamCaptain:   () => new HttpError(
        403,
        'not_team_captain',
        'Only the captain of this team can do that.',
    ),
    // Choosing the Teams badge without a place on the team ladder: there is no team rank to
    // wear yet. The launcher disables the option and says why; this is the server's refusal for
    // a client that did not.
    TeamBadgeLocked:  () => new HttpError(
        409,
        'team_badge_locked',
        'Play a rated team match to unlock the Teams badge.',
    ),
    ProfileCoverLocked: () => new HttpError(
        409,
        'profile_cover_locked',
        'Win that war to unlock its cover.',
    ),
    // The replay bucket is not configured (REPLAY_S3_* unset). A launcher treats this as
    // "this server keeps no recordings" and stops there — it is not a failure to retry.
    ReplaysDisabled: () => new HttpError(
        503,
        'replays_disabled',
        'This server does not store match recordings.',
    ),
    // The object store answered something this server could not use. Distinct from a 500 so
    // a client can tell "storage is unwell" from "this server has a bug".
    StorageError:    () => new HttpError(
        502,
        'storage_error',
        'The recording storage did not answer as expected. Try again later.',
    ),
    Conflict:        (msg: string) => new HttpError(409, 'conflict', msg),
    Internal:        (msg = 'Unexpected server error.') =>
        new HttpError(500, 'internal', msg),
};
