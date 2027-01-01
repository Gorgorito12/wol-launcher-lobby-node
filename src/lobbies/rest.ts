import type { FastifyInstance } from 'fastify';
import { Errors } from '../lib/errors';
import { sha256Hex, uuid } from '../lib/ids';
import { requireAuth, requireLauncherVersion } from '../middleware/auth';
import { chargeIpQuota, ipRateLimit, userRateLimit, Limits } from '../middleware/rateLimit';
import { finalizeRoom } from './discordAnnounce';
import { runFoundingHook } from '../matches/foundingHook';
import { createLobby } from './create';
import { HOST_RADMIN_SQL, hostRadminIps, type HostRadminRow } from './hostRadmin';
import { isEntrantMember } from '../tournaments/store';
import { DEFAULT_RATING, DEFAULT_RD } from '../elo/glicko2';
import { effectiveRatings, type EffectiveRating } from '../elo/ladder';
import { isInPlacement } from '../elo/placement';
import { publicRatingsFor } from '../elo/placementPrivacy';
import { recordIpHash, requestIpHash } from '../lib/ipHash';
import { ladderRanks } from '../stats/rest';
import { normalizeBadgeMode } from '../users/badgeMode';
import type { AppContext } from '../context';
import { onLobbiesChanged } from '../global/lobbiesChanged';
import { membersByRoom } from './listMembers';
import { buildLive, clearLiveMemo, loadLiveLobby, mayWatch, memoGet, memoPut } from './live';
import { getTournament, isManager } from '../tournaments/store';
import { invitedByHost, mayEnterFriendsRoom } from './friendsOnly';
import { areFriends } from '../friends/store';

/**
 * The "one active lobby" guard: is this player a member of some OTHER room that is still
 * alive?
 *
 * <p>Exported as a constant so a test can assert it still asks about `l.status`. It used to
 * read `lobby_members` alone, with no join and no status filter, and the tempting
 * "simplification" is to go back to that — it is one table and it needs no join. Doing so
 * silently restores a permanent ban: one row left behind by a `/leave` that never landed or
 * by a server restart refused that player every room, for ever, and he could not clear it
 * because joining is what was being refused. `player:unstick` exists only because of it.</p>
 */
export const ALREADY_IN_LOBBY_SQL = `
    SELECT m.lobby_id FROM lobby_members m
      JOIN lobbies l ON l.id = m.lobby_id
     WHERE m.user_id = ? AND m.lobby_id != ?
       AND l.status IN ('open','locked','in_game')
     LIMIT 1`;

interface LobbyRow {
    id: string;
    host_user_id: string;
    title: string;
    mod_id: string;
    mod_combined_hash: string;
    max_players: number;
    /** How many of `max_players` are watching rather than playing. 0 for every older room. */
    spectator_slots: number;
    current_players: number;
    is_private: number;
    password_hash: string | null;
    status: 'open' | 'locked' | 'in_game' | 'closed';
    created_at: string;
    competitive: number;
    /** The bracket slot this room plays out, or null. Written only by the tournament route. */
    tournament_match_id: string | null;
    /** The quick-match proposal this room plays out, or null. Written only by the Matchmaker. */
    matchmaking_match_id: string | null;
    /** The Game Rules (migration 0033). 0 for every older room. */
    game_rules: number;
    /** Only the host's friends and whom he invites (migration 0038). 0 for every older room. */
    friends_only: number;
}

/** The tournament a room's bracket slot belongs to, for a window that opens with no other way to
 *  know it. Null on an ordinary room, and on a slot whose tournament is gone. */
export const ROOM_TOURNAMENT_ID_SQL =
    `(SELECT tm.tournament_id FROM tournament_matches tm WHERE tm.id = l.tournament_match_id)`;

interface CreateLobbyBody {
    title: string;
    mod_id: string;
    mod_combined_hash: string;
    max_players?: number;
    /**
     * How many of `max_players` are seats for watchers rather than players.
     *
     * A request. Clamped in `createLobby` and echoed back as the effective value, the same
     * way `competitive` is — the client must not be able to decide either, and it learns
     * what it actually got from the 201 rather than from a copy of the rule.
     */
    spectator_slots?: number;
    password?: string;
    /** Whether the host is putting rating on this match. Clamped below — see the insert. */
    competitive?: boolean;
    /** The Game Rules the host's game opens with. A request; see src/lobbies/gameRules.ts. */
    game_rules?: number;
    /** Only the host's friends and whom he invites. A request; see src/lobbies/friendsOnly.ts. */
    friends_only?: boolean;
}

interface JoinLobbyBody {
    mod_combined_hash: string;
    password?: string;
    /**
     * Take one of the room's watching seats instead of a playing one.
     *
     * Refused when the room has none free — never quietly downgraded to a player seat. A
     * caster who is silently seated as a player is a caster who starts the game with a town
     * centre in a match that is now 3v2.
     */
    as_spectator?: boolean;
}

/**
 * The public rooms list. Exported so a test can pin that it carries NO rating join: the hosts'
 * ratings are read separately through effectiveRatings, which also grows each deviation to now —
 * something no join could do.
 */
export const LOBBY_LIST_SQL =
    `SELECT l.id, l.host_user_id, l.title, l.mod_id, l.mod_combined_hash,
            l.max_players, l.spectator_slots, l.current_players, l.is_private,
            l.status, l.competitive, l.tournament_match_id, l.matchmaking_match_id,
            l.game_rules, l.friends_only,
            ${ROOM_TOURNAMENT_ID_SQL} AS tournament_id,
            -- Counted rather than denormalised, unlike current_players. This is read
            -- once per row on a list capped at 100 and covered by lobby_members' own
            -- primary key; a second denormalised counter would be a second thing that
            -- can drift out of step with the roster, and the first one already has a
            -- comment in LobbyRoom about never decrementing.
            (SELECT COUNT(*) FROM lobby_members m
              WHERE m.lobby_id = l.id AND m.role = 'spectator') AS spectators_present,
            l.created_at, l.started_at, u.discord_username AS host_login, u.display_name AS host_name,
            u.avatar_url AS host_avatar,
            u.badge_mode AS host_badge_mode
     FROM lobbies l
     JOIN users u ON u.id = l.host_user_id
     -- No rating join: the hosts' ratings are read below through effectiveRatings. A host
     -- with no rating row would need the join LEFT or his room would vanish.
     WHERE l.status IN ('open', 'locked', 'in_game')
       -- The room of a PRIVATE tournament's match is nobody else's business (2026-11-13): its
       -- players reach it from the bracket, and its title names the tournament.
       AND NOT EXISTS (SELECT 1 FROM tournament_matches tmv
                         JOIN tournaments tv ON tv.id = tmv.tournament_id
                        WHERE tmv.id = l.tournament_match_id AND tv.visibility = 'private')
     ORDER BY l.created_at DESC
     LIMIT 100`;

/**
 * How long one answer to GET /lobbies is served to everybody. A room that changes drops it at
 * once (onLobbiesChanged below), so nobody waits this long to see one. What it buys is that
 * a server full of launchers polling every 5 s costs one set of queries per window instead of
 * one per launcher, and that a cached answer costs nobody any quota.
 */
const LOBBY_LIST_TTL_MS = 3_000;
let lobbyListCache: { at: number; payload: unknown } | null = null;
let lobbyListInFlight: Promise<unknown> | null = null;
/**
 * Bumped whenever a room changes (lobbies_changed). A build started before the change is neither
 * cached nor handed to a request that arrived after it: that answer may not hold the new room.
 */
let lobbyListGeneration = 0;
let lobbyListInFlightGeneration = -1;
onLobbiesChanged(() => {
    lobbyListCache = null;
    lobbyListGeneration++;
    clearLiveMemo();
});

/** The public room list, exactly as GET /lobbies has always answered it. */
export async function buildLobbyList(ctx: AppContext): Promise<unknown> {
    const rows = await ctx.db.prepare(
        LOBBY_LIST_SQL,
    ).bind().all<{
        id: string;
        host_user_id: string;
        title: string;
        mod_id: string;
        mod_combined_hash: string;
        max_players: number;
        spectator_slots: number;
        spectators_present: number;
        current_players: number;
        is_private: number;
        status: 'open' | 'locked' | 'in_game';
        competitive: number;
        tournament_match_id: string | null;
        matchmaking_match_id: string | null;
        game_rules: number;
        friends_only: number;
        tournament_id: string | null;
        created_at: string;
        started_at: string | null;
        host_login: string;
        host_name: string;
        host_avatar: string | null;
        host_badge_mode: string | null;
    }>();

    // The hosts' ladder positions, for the rank badge the rooms row draws in place of the
    // avatar. One query for the whole page, and absent (not 0) when it failed, so the
    // launcher draws no badge rather than a wrong one.
    // Everybody inside each room, not only its host (2026-12-23): the row draws their faces.
    const members = await membersByRoom(ctx.db, (rows.results ?? []).map((r) => r.id));
    const hostIds = (rows.results ?? []).map((r) => r.host_user_id)
        .concat([...(members?.values() ?? [])].flatMap((room) => room.map((m) => m.user_id)));
    const hostRanks = await ladderRanks(ctx, hostIds, 'default');
    // The team ladder too (design handoff 51b): a 2v2/3v3 room's row wears the host's TEAM
    // badge, and a casual room's row the badge the host chose.
    const hostTeamRanks = await ladderRanks(ctx, hostIds, 'team');

    // The hosts' ratings, through the same helper the engine reads, the deviation grown to
    // now. A failure sends no rating at all (null), never somebody's 1500: the launcher
    // reads null as "unknown".
    let hostSolo: Map<string, EffectiveRating> | null = null;
    let hostTeam: Map<string, EffectiveRating> | null = null;
    try {
        [hostSolo, hostTeam] = await Promise.all([
            effectiveRatings(ctx.db, hostIds, 'default'),
            effectiveRatings(ctx.db, hostIds, 'team'),
        ]);
    } catch {
        hostSolo = null;
        hostTeam = null;
    }

    // One player as anybody may see him, host or not. Somebody still being PLACED on a ladder is
    // listed without that ladder's rating: this body is one cached answer for every reader, so
    // nobody but him may get it, and he takes his own from his standing
    // (src/elo/placementPrivacy.ts). Omitted, never null — the progress (`games_played`,
    // `in_placement`) still says why.
    const shown = (who: { id: string; login: string; name: string; avatar: string | null; badge_mode: string | null }) =>
        publicRatingsFor(who.id, {
            id: who.id,
            discord_username: who.login,
            display_name: who.name,
            avatar_url: who.avatar,
            // No row means UNRATED, and unrated is the starting rating — the
            // server is the only side that can tell that apart from "I could not
            // answer", because it ran the query. Sending null for it made the
            // rooms list show no rating at all for everybody, since the ratings
            // reset left nobody with a row.
            //
            // The comment here used to claim the launcher substituted this value
            // itself. It does not: RatingDisplay.ShouldShow is `rating.HasValue`.
            // Filling it in on the client would be wrong anyway — it cannot tell
            // an unrated player from a server that did not send the field.
            rating: hostSolo ? (hostSolo.get(who.id)?.rating ?? DEFAULT_RATING) : null,
            // The deviation goes WITH it, and without it the rating is ambiguous: the
            // client had no way to tell a 1500 nobody has played for from one somebody
            // landed on, so both read the same. Same default as the rating, for the
            // same reason — a player with no row is unrated, which is what the default means.
            rd: hostSolo ? (hostSolo.get(who.id)?.rd ?? DEFAULT_RD) : null,
            // Position on the 1v1 ladder; 0 = below the entry bar (MIN_DECIDED).
            ladder_rank: hostRanks.get(who.id),
            // The same three for the TEAM ladder, defaulted the same way: no row means
            // unrated, which is what the defaults mean.
            ladder_rank_team: hostTeamRanks.get(who.id),
            rating_team: hostTeam ? (hostTeam.get(who.id)?.rating ?? DEFAULT_RATING) : null,
            rd_team: hostTeam ? (hostTeam.get(who.id)?.rd ?? DEFAULT_RD) : null,
            // Which badge he shows where the room does not decide it.
            badge_mode: normalizeBadgeMode(who.badge_mode),
            // Rated matches on each ladder, and whether he is still being placed:
            // the launcher writes "in placement 3/10" where the rating would be (and his
            // own launcher, its own number with a "?"). Omitted on failure.
            games_played: hostSolo ? (hostSolo.get(who.id)?.games_played ?? 0) : undefined,
            games_played_team: hostTeam ? (hostTeam.get(who.id)?.games_played ?? 0) : undefined,
            in_placement: hostSolo
                ? isInPlacement(hostSolo.get(who.id)?.games_played ?? 0, 'default') : undefined,
            in_placement_team: hostTeam
                ? isInPlacement(hostTeam.get(who.id)?.games_played ?? 0, 'team') : undefined,
        });

    return {
        lobbies: (rows.results ?? []).map((r) => ({
            id: r.id,
            title: r.title,
            mod_id: r.mod_id,
            mod_combined_hash: r.mod_combined_hash,
            max_players: r.max_players,
            // Seats that are not players. The launcher subtracts this before reading a
            // format off the size, so a 2v2 with a caster is five seats and still a 2v2.
            spectator_slots: r.spectator_slots,
            // How many of current_players are watching. The row subtracts it to learn
            // how many PLAYING seats are taken, which is what decides whether its button
            // offers a seat at the game or a seat beside it.
            spectators_present: r.spectators_present,
            current_players: r.current_players,
            is_private: r.is_private === 1,
            status: r.status,
            // Before joining, not after: this is what tells a player their rating is
            // on the line and that leaving the room will not be free.
            competitive: r.competitive === 1,
            // What the host's game opens with, so a 40-minute treaty is not a surprise.
            game_rules: r.game_rules ?? 0,
            // Listed like any room, so his friends find it; the join refuses everybody else.
            // Additive.
            friends_only: r.friends_only === 1,
            // Null for an ordinary room. Lets the rooms table show a tournament chip
            // and hide Join from anyone who is not one of the two entrants.
            tournament_match_id: r.tournament_match_id ?? null,
            // Additive, like every field here: an older launcher ignores it.
            tournament_id: r.tournament_id ?? null,
            // A room the queue opened for two matched players. The launcher shows the QUICK
            // MATCH chip and no Join, since only those two may enter. Additive.
            matchmaking: r.matchmaking_match_id != null,
            created_at: r.created_at,
            // When the match under way began, for the row's "In game · 14 min". Only while it
            // is under way: started_at is kept after a cancelled game (migration 0021).
            started_at: r.status === 'in_game' ? (r.started_at ?? null) : null,
            host: shown({
                id: r.host_user_id, login: r.host_login, name: r.host_name,
                avatar: r.host_avatar, badge_mode: r.host_badge_mode,
            }),
            // Everybody inside, in the order they came, watchers included and marked. Omitted when
            // it could not be read. Additive.
            members: members?.get(r.id)?.map((m) => ({
                ...shown({ id: m.user_id, login: m.login, name: m.name, avatar: m.avatar, badge_mode: m.badge_mode }),
                role: m.role,
                // 1 or 2 in a team room, for the two sides of a match under way. Additive.
                team: m.team === 1 || m.team === 2 ? m.team : null,
            })),
        })),
        // GET /lobbies/:id/live exists: "See match" may open the read-only window. A 404 there
        // cannot tell an old server from a closed room, so the server says it here.
        live_view: true,
    };
}

/**
 * Mount /lobbies/* on the Fastify instance. Direct port of the original
 * Hono router with the same routes, same SQL, same response shapes —
 * the launcher's <c>LobbyApiClient</c> can't tell which backend it's
 * talking to.
 */
async function tournamentIdOf(ctx: AppContext, matchId: string | null): Promise<string | null> {
    if (!matchId) return null;
    const row = await ctx.db.prepare(
        `SELECT tournament_id FROM tournament_matches WHERE id = ?`,
    ).bind(matchId).first<{ tournament_id: string }>();
    return row?.tournament_id ?? null;
}

export function registerLobbiesRest(app: FastifyInstance, ctx: AppContext): void {
    // GET /lobbies — public list.
    //
    // NO ipRateLimit preHandler here, on purpose — same fix as /stats/community. Every open
    // Rooms tab polls this every 5 s, which is 17 280 requests a day from ONE launcher left
    // running, and the old preHandler charged every one of them against a 15 000/day cap: a
    // player who kept the launcher in the tray overnight got 429 on the room list for the rest
    // of the UTC day. The body is the same for every reader, so it is memoised for
    // LOBBY_LIST_TTL_MS and only a request that actually runs the queries pays quota.
    app.get('/lobbies', async (req, reply) => {
        const now = Date.now();
        if (lobbyListCache && now - lobbyListCache.at < LOBBY_LIST_TTL_MS) {
            reply.header('Cache-Control', 'public, max-age=5');
            return lobbyListCache.payload;
        }

        // Past here the request is going to hit the database, so now it pays.
        await chargeIpQuota(ctx, req, reply, Limits.LobbyListIp);

        // Somebody else is already building the list: wait for theirs instead of running the
        // same five queries again on the one synchronous thread.
        if (!lobbyListInFlight || lobbyListInFlightGeneration !== lobbyListGeneration) {
            const generation = lobbyListGeneration;
            const build: Promise<unknown> = buildLobbyList(ctx)
                .then((payload) => {
                    if (generation === lobbyListGeneration) lobbyListCache = { at: Date.now(), payload };
                    return payload;
                })
                .finally(() => { if (lobbyListInFlight === build) lobbyListInFlight = null; });
            lobbyListInFlight = build;
            lobbyListInFlightGeneration = generation;
        }
        const payload = await lobbyListInFlight;
        reply.header('Cache-Control', 'public, max-age=5');
        return payload;
    });

    // GET /lobbies/radmin — the Radmin address of each room's host (password rooms included), for the rooms list's
    // per-host ping. Separate from /lobbies on purpose: that body is one anonymous memo, and an
    // address must only reach a signed-in player, who could read it anyway by joining the room.
    // See ./hostRadmin.ts for every refusal.
    app.get('/lobbies/radmin', {
        preHandler: [requireAuth(), userRateLimit(ctx, Limits.HostRadminUser)],
    }, async (_req, reply) => {
        const rows = await ctx.db.prepare(HOST_RADMIN_SQL).bind().all<HostRadminRow>();
        reply.header('Cache-Control', 'private, no-store');
        return { hosts: hostRadminIps(rows.results ?? [], (id) => ctx.rooms.get(id)), private_rooms: true };
    });

    // POST /lobbies — create.
    app.post('/lobbies', {
        preHandler: [
            requireAuth(),
            // Entry only. See Config.minLauncherVersion for what is deliberately NOT gated.
            requireLauncherVersion(ctx),
            ipRateLimit(ctx, Limits.LobbyCreateIp),
            userRateLimit(ctx, Limits.LobbyCreateUser),
        ],
    }, async (req, reply) => {
        // The whole of this used to live here. It moved to `createLobby` so the tournament
        // route can open a room by exactly these rules rather than growing a second copy
        // of them — see the header of ./create.ts for what "exactly these rules" covers.
        const body = (req.body ?? {}) as CreateLobbyBody;
        // Opening a room by hand ends a quick-match search: one cannot wait in a room and in
        // the queue at once, and the room is the thing he just chose.
        ctx.matchmaker?.leave(req.userId!, 'in_room');
        const created = await createLobby(ctx, req.userId!, {
            title: body.title,
            modId: body.mod_id,
            modCombinedHash: body.mod_combined_hash,
            maxPlayers: body.max_players,
            spectatorSlots: body.spectator_slots,
            password: body.password,
            askedCompetitive: body.competitive,
            gameRules: body.game_rules,
            friendsOnly: body.friends_only,
        });
        await recordIpHash(ctx, created.id, req.userId!, requestIpHash(ctx, req));
        return reply.code(201).send(created);
    });

    // GET /lobbies/:id — details with members.
    app.get('/lobbies/:id', {
        preHandler: [ipRateLimit(ctx, Limits.LobbyListIp)],
    }, async (req, reply) => {
        const lobbyId = (req.params as { id: string }).id;
        const lobby = await ctx.db.prepare(
            `SELECT * FROM lobbies WHERE id = ?`,
        ).bind(lobbyId).first<LobbyRow>();
        if (!lobby || lobby.status === 'closed') throw Errors.NotFound('Lobby');

        const members = await ctx.db.prepare(
            `SELECT lm.user_id, lm.is_ready, lm.role, lm.team,
                    u.discord_username, u.display_name, u.avatar_url
             FROM lobby_members lm
             JOIN users u ON u.id = lm.user_id
             WHERE lm.lobby_id = ?
             ORDER BY lm.joined_at ASC`,
        ).bind(lobbyId).all<{
            user_id: string;
            is_ready: number;
            role: 'player' | 'spectator';
            team: number | null;
            discord_username: string;
            display_name: string;
            avatar_url: string | null;
        }>();

        return reply.send({
            id: lobby.id,
            title: lobby.title,
            mod_id: lobby.mod_id,
            mod_combined_hash: lobby.mod_combined_hash,
            max_players: lobby.max_players,
            spectator_slots: lobby.spectator_slots,
            current_players: lobby.current_players,
            is_private: lobby.is_private === 1,
            status: lobby.status,
            competitive: lobby.competitive === 1,
            game_rules: lobby.game_rules ?? 0,
            friends_only: lobby.friends_only === 1,
            tournament_match_id: lobby.tournament_match_id ?? null,
            tournament_id: await tournamentIdOf(ctx, lobby.tournament_match_id),
            matchmaking: lobby.matchmaking_match_id != null,
            host_user_id: lobby.host_user_id,
            members: (members.results ?? []).map((m) => ({
                id: m.user_id,
                discord_username: m.discord_username,
                display_name: m.display_name,
                avatar_url: m.avatar_url,
                is_ready: m.is_ready === 1,
                role: m.role,
                // Team 1 or 2 in a 2v2/3v3 room; null while the member has not picked one.
                team: m.team === 1 || m.team === 2 ? m.team : null,
            })),
        });
    });

    // GET /lobbies/:id/live — the room as somebody OUTSIDE it may see it (src/lobbies/live.ts).
    // A private tournament's room is a 404 to anybody who may not see that tournament, decided
    // BEFORE the memo; the memo holds only what every permitted viewer sees alike.
    app.get('/lobbies/:id/live', {
        preHandler: [ipRateLimit(ctx, Limits.LobbyListIp)],
    }, async (req, reply) => {
        const lobbyId = (req.params as { id: string }).id;
        const code = (req.query as { code?: unknown } | undefined)?.code;
        const row = await loadLiveLobby(ctx.db, lobbyId);
        const now = Date.now();
        const access = await mayWatch(ctx.db, row, req.userId, typeof code === 'string' ? code : undefined, now);
        if (!access.ok || !row) throw Errors.NotFound('Lobby');
        if (access.private) reply.header('Cache-Control', 'private, no-store');
        const cached = memoGet(lobbyId, now);
        if (cached) return reply.send(cached);
        const body = await buildLive(ctx.db, row, ctx.rooms.get(lobbyId)?.liveFacts() ?? null, now);
        memoPut(lobbyId, body, now);
        return reply.send(body);
    });

    // GET /lobbies/:id/live/chat — the room's chat, for the owner or a co-organiser of the
    // tournament it belongs to, and nobody else (404). Room chat reaches members only, people type
    // passwords and addresses there, and lines already written were written under that promise;
    // an organiser who may have to settle a dispute is the one exception.
    app.get('/lobbies/:id/live/chat', {
        preHandler: [requireAuth(), ipRateLimit(ctx, Limits.LobbyListIp)],
    }, async (req, reply) => {
        const lobbyId = (req.params as { id: string }).id;
        const row = await loadLiveLobby(ctx.db, lobbyId);
        if (!row?.tournament_id) throw Errors.NotFound('Lobby');
        const t = await getTournament(ctx.db, row.tournament_id);
        const userId = req.userId!;
        const organiser = !!t && (t.owner_user_id === userId || await isManager(ctx.db, t.id, userId));
        if (!organiser) throw Errors.NotFound('Lobby');
        reply.header('Cache-Control', 'private, no-store');
        const room = ctx.rooms.get(lobbyId);
        return reply.send({
            chat: (room?.chatRing ?? []).map((l) => ({
                id: l.id, user_id: l.userId, login: l.login, body: l.body, at: l.at,
                ...(l.reply ? { reply: { login: l.reply.login, body: l.reply.body } } : {}),
            })),
        });
    });

    // POST /lobbies/:id/join — pre-join check + WS join token.
    app.post('/lobbies/:id/join', {
        preHandler: [
            requireAuth(),
            requireLauncherVersion(ctx),
            ipRateLimit(ctx, Limits.LobbyJoinIp),
            userRateLimit(ctx, Limits.LobbyJoinUser),
        ],
    }, async (req, reply) => {
        const userId = req.userId!;
        const lobbyId = (req.params as { id: string }).id;
        const body = (req.body ?? {}) as JoinLobbyBody;
        if (!body.mod_combined_hash) throw Errors.BadRequest('mod_combined_hash required');

        const lobby = await ctx.db.prepare(
            `SELECT * FROM lobbies WHERE id = ?`,
        ).bind(lobbyId).first<LobbyRow>();
        if (!lobby || lobby.status === 'closed') throw Errors.NotFound('Lobby');
        if (lobby.status === 'in_game') throw Errors.Conflict('Lobby already in game.');

        // A room bound to a bracket slot is not a public room. Checked HERE, beside the
        // other status-shaped refusals and BEFORE the password branch, so a stranger
        // cannot learn from the error whether a tournament room is password-protected.
        //
        // Membership is read from the FROZEN roster, so a saved team that drops a player
        // after entering cannot lock that player out of a match they are registered for.
        if (lobby.tournament_match_id) {
            const mine = await isEntrantMember(ctx.db, lobby.tournament_match_id, userId);
            if (!mine) throw Errors.NotTournamentParticipant();
        }
        // A room the queue opened is for the two it matched, by the same rule.
        if (lobby.matchmaking_match_id) {
            const row = await ctx.db.prepare(
                `SELECT 1 AS ok FROM matchmaking_match_players WHERE match_id = ? AND user_id = ?`,
            ).bind(lobby.matchmaking_match_id, userId).first<{ ok: number }>();
            if (!row) throw Errors.NotMatchParticipant();
        }
        // A room for the host's friends, by the same rule and in the same place: before the
        // password, so a stranger learns nothing more about the room than that it is not his.
        if (lobby.friends_only === 1 && !mayEnterFriendsRoom({
            joinerId: userId,
            hostId: lobby.host_user_id,
            friendOfHost: lobby.host_user_id !== userId && await areFriends(ctx.db, lobby.host_user_id, userId),
            invitedByHost: invitedByHost(lobbyId, userId, Date.now()),
        })) {
            throw Errors.FriendsOnly();
        }
        // Seats fill by ROLE, not by total. A room of five with one watching seat has four
        // player seats and one observer seat, and they run out independently: checking only
        // the total would let a fifth player in and lock the caster out of the room that was
        // widened for them.
        //
        // The caller's own seat is not one that is taken: the host of a room opened by the queue
        // or by a bracket has theirs from the start and comes in through here. With the rival in
        // first, counting it told the host that their own room was full.
        const seated = await ctx.db.prepare(
            `SELECT
                 SUM(CASE WHEN role = 'spectator' THEN 1 ELSE 0 END) AS watching,
                 SUM(CASE WHEN role = 'spectator' THEN 0 ELSE 1 END) AS playing
             FROM lobby_members WHERE lobby_id = ? AND user_id <> ?`,
        ).bind(lobbyId, userId).first<{ watching: number | null; playing: number | null }>();
        const watching = seated?.watching ?? 0;
        const playing = seated?.playing ?? 0;

        const asSpectator = body.as_spectator === true;
        // The host plays: slot 1 of the game is always theirs, and they start and report it.
        if (asSpectator && lobby.host_user_id === userId) throw Errors.Forbidden();
        if (asSpectator) {
            // Refused rather than downgraded to a player seat. Someone who asked to watch and
            // is quietly seated as a player starts the game with a town centre, in a match
            // that is now uneven and that nobody realises is uneven until it is over.
            if (watching >= lobby.spectator_slots) throw Errors.LobbyFull();
        } else if (playing >= lobby.max_players - lobby.spectator_slots) {
            throw Errors.LobbyFull();
        }

        if (lobby.is_private === 1) {
            if (!body.password) throw Errors.Forbidden();
            const ph = await sha256Hex(body.password);
            if (ph !== lobby.password_hash) throw Errors.Forbidden();
        }

        if (lobby.mod_combined_hash !== body.mod_combined_hash) {
            throw Errors.ModMismatch({
                expected: lobby.mod_combined_hash,
                got: body.mod_combined_hash,
                mod_id: lobby.mod_id,
            });
        }

        // A membership row that outlived its lobby used to be a permanent, silent ban from
        // every room: this guard read `lobby_members` with no join and no status filter, and
        // the player could not clear it himself because joining is exactly what was refused.
        // Sweep his dead rows first — the same predicate `player:unstick` uses, self-served.
        // Rows for LIVE lobbies are never touched, so a genuine membership still blocks.
        await ctx.db.prepare(
            `DELETE FROM lobby_members
              WHERE user_id = ?
                AND lobby_id NOT IN (SELECT id FROM lobbies WHERE status IN ('open','locked','in_game'))`,
        ).bind(userId).run();

        const inOther = await ctx.db.prepare(ALREADY_IN_LOBBY_SQL).bind(userId, lobbyId).first<{ lobby_id: string }>();
        if (inOther) throw Errors.AlreadyInLobby({ lobby_id: inOther.lobby_id });

        await ctx.db.batch([
            ctx.db.prepare(
                // The role is written on re-join too: someone who left a player seat and came
                // back to watch must not keep the seat they gave up. is_ready is cleared for
                // the same reason it always was - a returning member has not agreed to
                // anything about the room as it now stands.
                // The team is cleared too: a returning player picks his side again, and a seat
                // he gave up must not keep counting for the side he left.
                `INSERT INTO lobby_members (lobby_id, user_id, role)
                 VALUES (?, ?, ?)
                 ON CONFLICT (lobby_id, user_id) DO UPDATE SET is_ready = 0, role = excluded.role,
                                                               team = NULL`,
            ).bind(lobbyId, userId, asSpectator ? 'spectator' : 'player'),
            ctx.db.prepare(
                `UPDATE lobbies SET current_players = (
                    SELECT COUNT(*) FROM lobby_members WHERE lobby_id = ?
                 ) WHERE id = ?`,
            ).bind(lobbyId, lobbyId),
        ]);

        // Where they joined from, hashed (src/lib/ipHash.ts). Best-effort.
        await recordIpHash(ctx, lobbyId, userId, requestIpHash(ctx, req));
        // Entering somebody's room by hand ends a quick-match search — after the join landed,
        // so a refused attempt does not cost the player his place in the queue.
        if (!lobby.matchmaking_match_id) ctx.matchmaker?.leave(userId, 'in_room');

        const joinToken = uuid();
        await ctx.kv.put(
            `lobby:join:${joinToken}`,
            JSON.stringify({ userId, lobbyId }),
            { expirationTtl: 120 },
        );

        return reply.send({
            lobby_id: lobbyId,
            join_token: joinToken,
            ws_url: `/lobbies/${lobbyId}/ws`,
        });
    });

    // POST /lobbies/:id/leave.
    app.post('/lobbies/:id/leave', {
        preHandler: [requireAuth(), ipRateLimit(ctx, Limits.LobbyJoinIp)],
    }, async (req, reply) => {
        const userId = req.userId!;
        const lobbyId = (req.params as { id: string }).id;

        const lobby = await ctx.db.prepare(
            `SELECT * FROM lobbies WHERE id = ?`,
        ).bind(lobbyId).first<LobbyRow>();
        if (!lobby) throw Errors.NotFound('Lobby');

        const isHost = lobby.host_user_id === userId;
        if (isHost) {
            // GameRanger-style migration: instead of closing the lobby when the
            // host leaves, drop the host's membership, recompute the count, then
            // hand the lobby to the next LIVE member by join order. Only close if
            // nobody live remains to inherit. (reassignHost excludes the leaver
            // and is idempotent with the ws-close path, whichever fires first.)
            await ctx.db.batch([
                ctx.db.prepare(
                    `DELETE FROM lobby_members WHERE lobby_id = ? AND user_id = ?`,
                ).bind(lobbyId, userId),
                ctx.db.prepare(
                    `UPDATE lobbies SET current_players = (
                        SELECT COUNT(*) FROM lobby_members WHERE lobby_id = ?
                     ) WHERE id = ?`,
                ).bind(lobbyId, lobbyId),
            ]);
            const room = ctx.rooms.get(lobbyId);
            const migrated = room ? await room.reassignHost(ctx, userId) : false;
            if (!migrated) {
                await ctx.db.prepare(
                    `UPDATE lobbies SET status='closed', closed_at=datetime('now') WHERE id = ?`,
                ).bind(lobbyId).run();
                ctx.rooms.close(lobbyId);
                finalizeRoom(lobbyId);
                // Nobody is left to report. Whatever readings the players sent are all the
                // server will ever hear about this match — see foundingHook.
                runFoundingHook(lobbyId);
            }
        } else {
            await ctx.db.batch([
                ctx.db.prepare(
                    `DELETE FROM lobby_members WHERE lobby_id = ? AND user_id = ?`,
                ).bind(lobbyId, userId),
                ctx.db.prepare(
                    `UPDATE lobbies SET current_players = (
                        SELECT COUNT(*) FROM lobby_members WHERE lobby_id = ?
                     ) WHERE id = ?`,
                ).bind(lobbyId, lobbyId),
            ]);
        }
        // Membership changed (leave / host-close) — refresh the players panel.
        ctx.globalChat.refreshPlayers();
        return reply.send({ ok: true });
    });
}
