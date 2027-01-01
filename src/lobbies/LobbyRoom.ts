import type { WebSocket } from 'ws';
import { randomUUID } from 'node:crypto';
import { verifyJwt } from '../lib/jwt';
import { isBanned } from '../middleware/auth';
import { notifyRoomChanged, finalizeRoom, withdrawRoom } from './discordAnnounce';
import { runFoundingHook } from '../matches/foundingHook';
import { verifyCrash, normaliseRecordingOutcome, isNtstatusFailure } from '../elo/crashEvidence';
import { DEFAULT_RATING, DEFAULT_RD } from '../elo/glicko2';
import { effectiveRatings } from '../elo/ladder';
import { isInPlacement } from '../elo/placement';
import { membersFor, publicRatingsFor } from '../elo/placementPrivacy';
import { previewOutcomes } from '../elo/ladder';
import { matchStakes, roomStakeFor, type RoomStake } from '../elo/stake';
import { ladderRanks } from '../stats/rest';
import { normalizeBadgeMode } from '../users/badgeMode';
import { recordIpHash } from '../lib/ipHash';
import { sha256Hex } from '../lib/ids';
import { sqliteTimestampToMs } from '../lib/time';
import { noteLobbiesChanged } from '../global/lobbiesChanged';
import { replyIn, type ChatReply } from '../global/reply';
import { cleanRoomTitle } from './create';
import { applyLanAuto, readLanAuto, readLanTeam } from './lanAuto';
import { awaitsResult, planRoomSettings, type RoomSettings, type SettingsField } from './roomSettings';
import { SwapBoard, SWAP_TTL_MS, type SwapRequest } from './swapRequests';
import {
    openSeatRefusal, parseRole, roleRefusal, WatchBoard, WATCH_TTL_MS, type RoleRoom, type RoomRole, type WatchRequest,
} from './watchRequests';
import {
    parseTeam, resolveTeamEdit, roomOdds, shuffleTeams, startRefusal, swapRefusal, teamActionRefusal,
    teamCapacity, teamsAtStart, teamsEnforcedFor, teamsFit, validateTeamChange,
    type OddsPlayer, type RoomOdds, type TeamChangeError, type TeamMap, type TeamNo,
} from './roomTeams';
import { entrantSidesForMatch } from '../tournaments/store';
import { clearLiveMemo, type LiveRoomFacts } from './live';
import type { AppContext } from '../context';

/**
 * The global chat instance, stashed once at startup (see attachGlobalChat, wired
 * in index.ts) so room-state changes can nudge the launcher's live players panel
 * without threading ctx through the broadcast path. Typed minimally to avoid a
 * circular import with GlobalChatRoom. Best-effort: refreshPlayers self-debounces
 * and never throws.
 */
let s_globalChat: { refreshPlayers(): void } | null = null;
export function attachGlobalChat(gc: { refreshPlayers(): void }): void {
    s_globalChat = gc;
}

/**
 * The write behind the `game_exited` frame: a member's own Age of Empires III closed while
 * the match was running.
 *
 * <p>Exported — unlike the class, which stays module-private — so its GATE can be pinned by
 * a test. This repo has no database harness, so the SQL string is the only place the rule is
 * assertable, and the rule is the whole safety of the frame.</p>
 *
 * <p><b>Both conditions live in the SELECT</b>, the same idiom the socket-drop row uses: one
 * statement, no extra round trip on a hot path, and it asks the AUTHORITATIVE lobby row
 * rather than the room object's in-memory state, which a restart would have cleared while
 * the game carried on. A casual room records nothing at all.</p>
 *
 * <p><b>INSERT OR IGNORE, so the FIRST exit is the one that counts.</b> Reopening the game
 * and closing it again must not be able to move the mark later into the match and out of
 * forfeit range — which is exactly what somebody just told it counts as a loss would try.</p>
 *
 * <p><b>`exited_at` is never bound</b>: it defaults to the server's own clock at INSERT. The
 * number the client sent goes into `client_seconds`, which no verdict reads.</p>
 */
/**
 * The hello's membership check, which also reads the avatar and the badge preference (design
 * handoff 51).
 *
 * <p><b>It carries NO rating join, and a test pins that.</b> A row here means "you are in this
 * lobby", so anything joined into it decides who is let in. It used to LEFT JOIN the ratings
 * table twice — LEFT because an inner join throws everybody without a rating row out with 4004.
 * A join on a ratings table can only ever duplicate the member or, mis-bound, answer
 * not_in_lobby for everyone. The ratings are read separately, through effectiveRatings, and a
 * failure there costs a number on the roster, never the room.</p>
 *
 * <p>Binds: lobby id, user id.</p>
 */
export const MEMBER_HELLO_SQL =
    `SELECT u.avatar_url AS avatar_url, u.badge_mode AS badge_mode,
            lm.role AS role, lm.team AS team
     FROM lobby_members lm
     JOIN users u ON u.id = lm.user_id
     WHERE lm.lobby_id = ? AND lm.user_id = ? LIMIT 1`;

/** How much longer than this match a launcher's own count may be before it is another match's. */
const LATE_EXIT_SLACK_SECONDS = 15;

export const GAME_EXIT_INSERT_SQL =
    `INSERT OR IGNORE INTO lobby_game_exits (lobby_id, user_id, client_seconds)
     SELECT ?, ?, ? FROM lobbies
      WHERE id = ? AND competitive = 1
        AND (status = 'in_game'
             OR (status = 'open' AND started_at IS NOT NULL AND ended_at IS NOT NULL
                 AND ended_at >= datetime('now', '-10 minutes')))`;

/**
 * The write behind the `game_exit_evidence` frame: HOW a member's game closed, sent once the
 * launcher has read its recording. An UPDATE and never an insert — the row is the one
 * `game_exited` wrote, with the server's own timestamp, and evidence for a game the server
 * never saw close is not evidence of anything. `crash_verified` is bound by the SERVER from
 * the four signals (crashEvidence.ts), never copied from the client.
 */
export const GAME_EXIT_EVIDENCE_SQL =
    `UPDATE lobby_game_exits
        SET exit_code = ?, recording_outcome = ?, stopped_by_user = ?, crash_verified = ?, crash_module = ?
      WHERE lobby_id = ? AND user_id = ?`;

/**
 * What `room_settings` reads before it changes a room: the row as it is NOW, not the room's cached
 * shape, plus the seats taken by role (the rows the join counts) and whether the last game of the
 * room already has its match: a room plays several, so one from before the last Start does not
 * answer for it. Binds: lobby id.
 */
const ROOM_SETTINGS_SQL =
    `SELECT l.title, l.mod_id, l.max_players, l.spectator_slots, l.competitive, l.game_rules,
            l.friends_only, l.password_hash, l.status, l.started_at, l.ended_at,
            l.tournament_match_id, l.matchmaking_match_id,
            (SELECT COUNT(*) FROM lobby_members m
              WHERE m.lobby_id = l.id AND m.role = 'spectator') AS watching,
            (SELECT COUNT(*) FROM lobby_members m
              WHERE m.lobby_id = l.id AND m.role <> 'spectator') AS playing,
            EXISTS (SELECT 1 FROM matches x
                     WHERE x.lobby_id = l.id AND x.created_at >= l.started_at) AS reported
       FROM lobbies l WHERE l.id = ?`;

/** What {@link ROOM_SETTINGS_SQL} reads. */
interface RoomSettingsRow {
    title: string; mod_id: string; max_players: number; spectator_slots: number | null;
    competitive: number; game_rules: number | null; friends_only: number | null;
    password_hash: string | null; status: string; started_at: string | null; ended_at: string | null;
    tournament_match_id: string | null; matchmaking_match_id: string | null;
    watching: number; playing: number; reported: number;
}

/**
 * The write behind `set_role`. The seat is counted in the SAME statement that takes it: two people
 * pressing the last one at once are two writes in a row, and the second changes nothing.
 * Binds: lobby id, user id.
 */
const TAKE_WATCH_SEAT_SQL =
    `UPDATE lobby_members SET role = 'spectator', is_ready = 0, team = NULL
      WHERE lobby_id = ? AND user_id = ? AND role <> 'spectator'
        AND EXISTS (SELECT 1 FROM lobbies l
                     WHERE l.id = lobby_members.lobby_id AND l.status NOT IN ('in_game', 'closed')
                       AND (SELECT COUNT(*) FROM lobby_members m
                             WHERE m.lobby_id = l.id AND m.role = 'spectator') < l.spectator_slots)`;

/** The way back, into a team when one is asked for. Binds: team, lobby id, user id, team, team, seats of a team. */
const TAKE_PLAY_SEAT_SQL =
    `UPDATE lobby_members SET role = 'player', is_ready = 0, team = ?
      WHERE lobby_id = ? AND user_id = ? AND role = 'spectator'
        AND EXISTS (SELECT 1 FROM lobbies l
                     WHERE l.id = lobby_members.lobby_id AND l.status NOT IN ('in_game', 'closed')
                       AND (SELECT COUNT(*) FROM lobby_members m
                             WHERE m.lobby_id = l.id AND m.role <> 'spectator') < l.max_players - l.spectator_slots
                       AND (? IS NULL OR (SELECT COUNT(*) FROM lobby_members m
                             WHERE m.lobby_id = l.id AND m.role <> 'spectator' AND m.team = ?) < ?))`;

/**
 * One seat more, and it is for observing: those for playing stay as they are. Only from the shape
 * the host was asked about, and only while whoever asked is there and still plays, or the room would
 * keep an empty seat nobody wanted. Binds: lobby id, seats, seats to observe, user id.
 */
const OPEN_WATCH_SEAT_SQL =
    `UPDATE lobbies SET max_players = max_players + 1, spectator_slots = spectator_slots + 1
      WHERE id = ? AND status NOT IN ('in_game', 'closed') AND max_players = ? AND spectator_slots = ?
        AND EXISTS (SELECT 1 FROM lobby_members m
                     WHERE m.lobby_id = lobbies.id AND m.user_id = ? AND m.role <> 'spectator')`;

/**
 * Per-lobby room state, in-process replacement for the Cloudflare
 * Durable Object that backed the same protocol on the Worker.
 *
 * Big-picture differences vs the original:
 *   * No hibernation. The Node process keeps the room object in RAM
 *     until everyone leaves or the host's REST /leave closes the
 *     lobby. Memory cost per room is trivial (a Map + a chat ring),
 *     and a single VM running this can comfortably hold the few
 *     dozen rooms the launcher's free tier is sized for.
 *   * No <c>serializeAttachment</c> dance — the WS keeps a normal
 *     reference back to its <c>AttachedSocket</c> record on the
 *     server. Reconnects re-issue hello and re-bind from scratch.
 *   * No DO <c>fetch()</c> entry point. The HTTP layer hands raw
 *     WebSockets straight to <c>handleConnection()</c>.
 *
 * Wire protocol — every frame the launcher sends and receives — is
 * 100% unchanged. <c>room_state</c>, <c>chat</c>, <c>member_joined</c>,
 * <c>game_countdown</c>, the peer_announce / peer_relay / game_relay
 * triplet, all of them carry the same JSON shape the Worker emitted.
 */

interface AttachedSocket {
    /** When a liveness probe was sent and not yet answered — see probeLiveness. */
    livenessProbeAt?: number;
    userId: string;
    discordUsername: string;
    /** Last frame timestamp, used for idle-kick. */
    lastFrameAt: number;
    /** Counts chat frames inside the current minute window for per-user throttling. */
    chatWindowStart: number;
    chatWindowCount: number;
    /**
     * What this launcher announced it understands in its hello (`features`):
     *
     * - `room_teams`: it can pick a team, so the room may demand one (src/lobbies/roomTeams.ts);
     * - `room_stake`: it shows the points at stake;
     * - `room_edit`: it knows the frames of design 162 (teams_set, swap_requested, swap_state,
     *   room_settings_changed), which go to nobody else;
     * - `room_roles`: it knows the ones of design 172 (member_role, watch_requested, watch_state).
     */
    features: Set<string>;
}

interface MemberEntry {
    ready: boolean;
    login: string;
    /**
     * The member's Radmin VPN IP (26.x.x.x), reported by the client via
     * set_radmin_ip once it's actually on the VPN. Lets every peer ICMP-ping
     * every other peer for the in-game per-player ping column. Undefined until
     * reported (the client often isn't on Radmin yet at join time).
     */
    radminIp?: string;
    /**
     * The member's AoE3 profile name, reported via set_ingame_name.
     *
     * It is the ONLY thing that joins a slot in a recorded game to a Discord account, and so
     * the only way a team match can be stored with real teams instead of everyone on team 0.
     * Self-reported because it cannot be inferred: the name is per MOD and routinely nothing
     * like the account — one measured machine has the same person as Gorgorito12 on Discord
     * and Gorgorito / gorgorito / sdfs across three mods.
     *
     * Undefined until reported, and from any launcher older than the frame; the client's team
     * map then refuses and the match is reported with no teams, exactly as before.
     */
    ingameName?: string;
    /** Whether this member's game enters the LAN game by itself (src/lobbies/lanAuto.ts).
     *  Undefined until announced, and from any launcher older than the frame. */
    lanAuto?: boolean;
    /** Whether that game also puts its player on his team by itself. Undefined the same way. */
    lanTeam?: boolean;
    /**
     * This member's launcher announced `room_edit`: he can be asked to swap, and the kind of the
     * room can change under him. The name is the wire's (`room_state` sends this object as it is),
     * the one key here that is not camelCase. Absent from an older launcher.
     */
    room_edit?: true;
    /** The member's Discord avatar URL, so the roster can show their real photo
     * (read from users.avatar_url on join). Undefined when unknown. */
    avatarUrl?: string;
    /**
     * The member's Glicko rating and deviation, read alongside the avatar on join
     * so the roster can show everyone's ELO instead of only your own — eight
     * single-user calls to /matches/elo would not fit the rate budget.
     *
     * A player with NO rating row is sent as the starting 1500/350, not as undefined.
     * This used to say the opposite — that the default must never be filled in, because
     * the client refuses to paint a rating nobody earned. That rule was dropped: everyone
     * who has not played is on exactly 1500, so a number they all share claims nothing
     * about any of them, and withholding it left the roster blank for the whole room.
     * The reversal was applied in the launcher and missed here, which is why it kept
     * looking broken after the ratings reset left nobody with a row.
     *
     * A snapshot taken at join. Nothing refreshes it while the room lives, which
     * is fine because reporting a match closes the room.
     */
    rating?: number;
    rd?: number;
    /**
     * Position on the 1v1 ladder, for the rank badge in the roster: 0 means below the entry
     * bar (the Discovery badge), and ABSENT means the lookup failed, which draws no badge at
     * all. A snapshot at join, like the rating beside it.
     */
    ladderRank?: number;
    /**
     * The same three for the TEAM ladder (design handoff 51b): in a 2v2/3v3 room every member
     * wears their team badge, and the roster line names the team rating. Defaulted like the 1v1
     * pair — no row means unrated. A snapshot at join.
     */
    ratingTeam?: number;
    rdTeam?: number;
    ladderRankTeam?: number;
    /**
     * Which badge this member shows where the room does not decide it (a casual room):
     * 'highest' | '1v1' | 'team'. A snapshot at join, like everything else here.
     */
    badgeMode?: string;
    /**
     * Rated matches on each ladder, and whether the member is still being PLACED on it (fewer
     * than 10 in 1v1 / 5 in teams). While he is, that ladder's rating above goes to HIM only —
     * every frame that carries the roster out of this room passes it through
     * src/elo/placementPrivacy.ts — and the others see "in placement 3/10"; he sees his own
     * number with a "?" ("1534?"). A snapshot at join, like the rating beside it; absent when
     * the lookup failed. The live roster always keeps every rating: the odds need them.
     */
    gamesPlayed?: number;
    gamesPlayedTeam?: number;
    inPlacement?: boolean;
    inPlacementTeam?: boolean;
    /** 'player' | 'spectator', from lobby_members. Spectators never have a team. */
    role?: string;
    /**
     * Team 1 or 2 in a 2v2/3v3 room, or null while the member has not picked one. Chosen by the
     * member, or set by the host (set_team / move_player); persisted in lobby_members.team.
     */
    team?: TeamNo | null;
}

interface ChatLine {
    id: string;
    userId: string;
    login: string;
    body: string;
    at: number;
    /** The message it answers; an older launcher ignores it. */
    reply?: ChatReply;
}

const CHAT_RING_MAX = 100;
/** How long the key from /join lets the same player back into the same room, from the last time it did. */
const JOIN_TOKEN_KEPT_SECONDS = 12 * 3600;
const IDLE_KICK_AFTER_MS = 90 * 1000;
// A socket quiet for this long is asked whether it is still there when a match ends;
// one that does not answer inside the timeout is dropped. See probeLiveness.
const LIVENESS_QUIET_MS = 30 * 1000;
const LIVENESS_TIMEOUT_MS = 5 * 1000;
/**
 * Minimum gap between accepted renames, per room. Aligned with the Discord
 * edit debounce (EDIT_DEBOUNCE_MS) — a rename costs a DB write plus a PATCH to
 * every configured webhook, so it can't be spammable.
 */
const RENAME_MIN_GAP_MS = 2000;
/** The same for `room_settings`, which costs a transaction, a Discord edit and everybody's attention. */
const SETTINGS_MIN_GAP_MS = 2000;

/** Who hears a room's teams change, and why they did: the part of `teams_set` that is not the teams. */
type TeamsSaid =
    | { how: 'shuffle'; same: boolean }
    | { how: 'edit' }
    | { how: 'swap'; with: string };

class LobbyRoom {
    readonly lobbyId: string;
    /**
     * NOT readonly: the host can be reassigned when the current host leaves
     * (GameRanger-style host migration — see reassignHost). room_state emits
     * this, so updating it + broadcasting host_changed moves control to the
     * next member.
     */
    hostUserId: string;
    members: Record<string, MemberEntry> = {};
    chatRing: ChatLine[] = [];
    private attached = new Map<WebSocket, AttachedSocket>();
    /**
     * Wall-clock ms when the host pressed Start (countdown began). Drives the
     * abort grace window in handleCancelGame. In-memory (not the DB started_at)
     * so we compare against Date.now() on the same clock and skip date parsing;
     * the room stays in RAM for the whole match, so it's reliable across the
     * window. Null outside a starting/in-game match.
     */
    private startedAtMs: number | null = null;
    /**
     * Wall-clock ms of the last accepted rename, for the per-room throttle in
     * handleRename. A rename writes the DB and PATCHes every Discord webhook,
     * so it must not be spammable.
     */
    private lastRenameAt = 0;
    /**
     * Last title we broadcast, for the "renamed to the same thing" no-op check.
     * The room isn't constructed with the title (the registry only knows id +
     * host), so this starts null and the first rename always goes through.
     */
    private lastTitle: string | null = null;
    /** Wall-clock ms of the last accepted `room_settings`, for its throttle. */
    private lastSettingsAt = 0;
    /** Players asking each other to swap teams (src/lobbies/swapRequests.ts). */
    private readonly swaps = new SwapBoard();
    /** Players asking the host for a seat to observe (src/lobbies/watchRequests.ts). */
    private readonly watchAsks = new WatchBoard();
    /**
     * The room's shape, from the lobby row: how many PLAYING seats it has (which says whether it
     * has teams), and whether it is competitive. Null until the first hello, and read again only
     * when the host changes the room (handleRoomSettings).
     */
    private info: {
        title: string;
        maxPlayers: number;
        spectatorSlots: number;
        playingSeats: number;
        competitive: boolean;
        isPrivate: boolean;
        /** The bracket slot this room plays out, or null for an ordinary room. */
        tournamentMatchId: string | null;
        /** The quick match opened it for two players: its shape and its teams are not theirs to change. */
        quickMatch: boolean;
        /**
         * A tournament room's sides, from the bracket's frozen rosters (entrant 1 → Team 1).
         * Null for an ordinary room. When set, the server seats everybody and nobody moves.
         */
        sides: Record<string, TeamNo> | null;
        /** The room's Game Rules (migration 0033). */
        gameRules: number;
        /** For the host's friends only (migration 0038). */
        friendsOnly: boolean;
    } | null = null;
    /** The IP hash each socket arrived with, recorded once its hello proves who it is. */
    private pendingIp = new Map<WebSocket, string | null>();
    /**
     * The points at stake (src/elo/stake.ts): every recompute bumps this, and an answer that
     * arrives after a newer one began is dropped, so a slow read never overwrites a fresher one.
     */
    private stakeSeq = 0;
    /** What each player was told at Start (`final`), sent again to a socket that reconnects
     * mid-match instead of a figure recomputed with the clock moved on. */
    private stakeAtStart: Map<string, RoomStake> | null = null;
    /**
     * The match under way, for whoever watches it from outside (src/lobbies/live.ts): who played
     * it with the figures the room was showing, and who has closed his game since. Frozen at
     * Start, because a player who leaves the room leaves its list too and the chance it showed
     * must not move with him. In memory only: a restart loses it and the answer goes without.
     */
    private underWay: { playingSeats: number; players: OddsPlayer[]; left: Set<string> } | null = null;

    constructor(lobbyId: string, hostUserId: string) {
        this.lobbyId = lobbyId;
        this.hostUserId = hostUserId;
    }

    /**
     * Number of currently-attached sockets. The registry uses this to
     * know when a room has become empty and can be garbage-collected.
     */
    get socketCount(): number {
        return this.attached.size;
    }

    /**
     * Wire an incoming WebSocket into this room. Mirrors the Worker's
     * <c>fetch()</c> + <c>acceptWebSocket()</c> dance — we listen for
     * 'message'/'close'/'error', everything else flows through the
     * handler methods that the DO had.
     */
    handleConnection(ws: WebSocket, ctx: AppContext, opts: { ipHash?: string | null } = {}): void {
        this.pendingIp.set(ws, opts.ipHash ?? null);
        ws.on('message', async (raw, _isBinary) => {
            let frame: unknown;
            try {
                frame = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
            } catch {
                this.sendError(ws, 'bad_frame', 'Frame is not valid JSON');
                return;
            }
            if (!frame || typeof frame !== 'object' || !('type' in frame)) {
                this.sendError(ws, 'bad_frame', 'Frame missing type');
                return;
            }
            await this.dispatch(ws, ctx, frame as { type: string } & Record<string, unknown>);
        });

        ws.on('close', () => {
            this.pendingIp.delete(ws);
            const attached = this.attached.get(ws);
            this.attached.delete(ws);
            if (!attached) return;
            const wasHost = attached.userId === this.hostUserId;
            if (this.members[attached.userId]) {
                delete this.members[attached.userId];
            }
            this.cancelSwaps(attached.userId);
            this.cancelWatchAsks(attached.userId);
            this.broadcast({ type: 'member_left', user_id: attached.userId }, ws);
            // One player fewer changes the odds (and may empty a team).
            this.broadcastOdds();
            if (this.startedAtMs === null) void this.refreshStakes(ctx);
            // An abrupt close (crash / alt-F4 / dropped connection) never hits
            // REST /leave, so do the DB bookkeeping here that /leave normally
            // does — for ANYONE, not just the host: a leftover lobby_members row
            // makes the "1 active lobby per user" guard lock them out, and the
            // denormalised current_players never decrements (the lobby list
            // would read full and block joins). Best-effort + fire-and-forget
            // (the 'close' callback can't be awaited).
            void this.handleDisconnectCleanup(ctx, attached.userId, wasHost);
        });

        ws.on('error', () => {
            this.attached.delete(ws);
            this.pendingIp.delete(ws);
        });
    }

    private async dispatch(
        ws: WebSocket,
        ctx: AppContext,
        f: { type: string } & Record<string, unknown>,
    ): Promise<void> {
        if (f.type === 'hello') {
            await this.handleHello(ws, ctx, f);
            return;
        }

        const attached = this.attached.get(ws);
        if (!attached) {
            this.sendError(ws, 'unauthenticated', 'Send hello first');
            ws.close(4001, 'unauthenticated');
            return;
        }
        attached.lastFrameAt = Date.now();

        switch (f.type) {
            case 'chat':
                await this.handleChat(ws, ctx, attached, f);
                break;
            case 'ready':
                await this.handleReady(ctx, attached, f);
                break;
            case 'start':
            case 'start_game':
                await this.handleStart(ws, ctx, attached);
                break;
            case 'cancel_game':
                await this.handleCancelGame(ws, ctx, attached, f);
                break;
            case 'game_ended':
                await this.handleGameEnded(ws, ctx, attached);
                break;
            case 'game_exited':
                await this.handleGameExited(ctx, attached, f);
                break;
            case 'game_exit_evidence':
                await this.handleGameExitEvidence(ctx, attached, f);
                break;
            case 'set_radmin_ip':
                this.handleSetRadminIp(attached, f);
                break;
            case 'set_ingame_name':
                this.handleSetInGameName(attached, f);
                break;
            case 'set_lan_auto':
                this.handleSetLanAuto(attached, f);
                break;
            case 'set_team':
                await this.handleSetTeam(ws, ctx, attached, attached.userId, f.team);
                break;
            case 'move_player':
                await this.handleSetTeam(
                    ws, ctx, attached, typeof f.user_id === 'string' ? f.user_id : '', f.team);
                break;
            case 'shuffle_teams':
                await this.handleShuffleTeams(ws, ctx, attached);
                break;
            case 'set_teams':
                await this.handleSetTeams(ws, ctx, attached, f);
                break;
            case 'preview_teams':
                await this.handlePreviewTeams(ws, ctx, attached, f);
                break;
            case 'swap_teams':
                await this.handleSwapTeams(ws, ctx, attached, f);
                break;
            case 'swap_answer':
                await this.handleSwapAnswer(ctx, attached, f);
                break;
            case 'swap_cancel':
                this.handleSwapCancel(attached);
                break;
            case 'set_role':
                await this.handleSetRole(ws, ctx, attached, f);
                break;
            case 'ask_watch':
                await this.handleAskWatch(ws, ctx, attached);
                break;
            case 'watch_answer':
                await this.handleWatchAnswer(ws, ctx, attached, f);
                break;
            case 'watch_cancel':
                this.cancelWatchAsks(attached.userId);
                break;
            case 'room_settings':
                await this.handleRoomSettings(ws, ctx, attached, f);
                break;
            case 'kick':
                this.handleKick(ws, attached, f);
                break;
            case 'rename_room':
                await this.handleRename(ws, ctx, attached, f);
                break;
            case 'ping':
                this.send(ws, { type: 'pong' });
                break;
            case 'peer_announce':
                this.handlePeerAnnounce(attached, f);
                break;
            case 'peer_relay':
                this.handlePeerRelay(attached, f);
                break;
            case 'game_relay':
                this.handleGameRelay(attached, f);
                break;
            default:
                this.sendError(ws, 'unknown_type', `Unknown frame type: ${f.type}`);
        }
    }

    private async handleHello(
        ws: WebSocket,
        ctx: AppContext,
        frame: { type: string } & Record<string, unknown>,
    ): Promise<void> {
        let userId: string | null = null;
        let login = '';

        if (typeof frame.join_token === 'string') {
            const stored = await ctx.kv.get(`lobby:join:${frame.join_token}`);
            if (!stored) {
                this.sendError(ws, 'invalid_join_token', 'Join token missing or expired');
                ws.close(4002, 'invalid_join_token');
                return;
            }
            const parsed = JSON.parse(stored) as { userId: string; lobbyId: string };
            if (parsed.lobbyId !== this.lobbyId) {
                this.sendError(ws, 'invalid_join_token', 'Join token is for another room');
                ws.close(4002, 'invalid_join_token');
                return;
            }
            // Kept, not spent: launchers up to 1.2.0i send the same one when they reconnect, so a guest
            // whose connection dropped for a second (or every guest, on a deploy) was thrown out. It only
            // says who is asking: the membership below is what lets them in.
            await ctx.kv.put(`lobby:join:${frame.join_token}`, stored, { expirationTtl: JOIN_TOKEN_KEPT_SECONDS });
            userId = parsed.userId;
            const u = await ctx.db.prepare(
                `SELECT discord_username FROM users WHERE id = ?`,
            ).bind(userId).first<{ discord_username: string }>();
            login = u?.discord_username ?? '';
        } else if (typeof frame.token === 'string') {
            const payload = await verifyJwt(frame.token, ctx.config.jwtSigningKey);
            if (!payload) {
                this.sendError(ws, 'invalid_token', 'JWT invalid');
                ws.close(4003, 'invalid_token');
                return;
            }
            userId = payload.sub;
            login = payload.du;
        } else {
            this.sendError(ws, 'unauthenticated', 'hello frame needs join_token or token');
            ws.close(4001, 'unauthenticated');
            return;
        }

        // Checked after BOTH branches above, because a join token is just as old a claim as
        // a JWT — it was minted before the ban too.
        if (await isBanned(ctx, userId)) {
            this.sendError(ws, 'user_banned', 'This account is banned from multiplayer.');
            ws.close(4009, 'banned');
            return;
        }

        // Verify membership AND fetch the avatar in one query. The ratings are NOT in it: this
        // query is the membership check, and see MEMBER_HELLO_SQL for why nothing about ratings
        // may decide who gets in.
        const member = await ctx.db.prepare(MEMBER_HELLO_SQL).bind(this.lobbyId, userId).first<{
            avatar_url: string | null;
            badge_mode: string | null;
            role: string | null;
            team: number | null;
        }>();
        if (!member) {
            this.sendError(ws, 'not_in_lobby', 'You are not a member of this lobby');
            ws.close(4004, 'not_in_lobby');
            return;
        }
        // They are back, so whatever we noted when their socket died is void. Fire and
        // forget: the room must not wait on it, and a failure only leaves a stale row that
        // decideByAbandon would weigh against them — which is why the write is also
        // narrowly scoped in the first place.
        void ctx.db.prepare(
            `DELETE FROM lobby_abandons WHERE lobby_id = ? AND user_id = ?`,
        ).bind(this.lobbyId, userId).run().catch(() => { /* best-effort */ });

        const avatarUrl = member.avatar_url ?? undefined;
        // The ratings, through the same helper the engine reads (src/elo/ladder.ts): no row means
        // unrated, which IS the starting 1500/500, and the deviation is grown to now. A failure
        // leaves them undefined, so both frames omit them and the launcher shows no number: that
        // costs a figure on the roster, never the room.
        let rating: number | undefined;
        let rd: number | undefined;
        let ratingTeam: number | undefined;
        let rdTeam: number | undefined;
        let gamesPlayed: number | undefined;
        let gamesPlayedTeam: number | undefined;
        try {
            const [solo, team] = await Promise.all([
                effectiveRatings(ctx.db, [userId], 'default'),
                effectiveRatings(ctx.db, [userId], 'team'),
            ]);
            rating = solo.get(userId)?.rating ?? DEFAULT_RATING;
            rd = solo.get(userId)?.rd ?? DEFAULT_RD;
            gamesPlayed = solo.get(userId)?.games_played ?? 0;
            ratingTeam = team.get(userId)?.rating ?? DEFAULT_RATING;
            rdTeam = team.get(userId)?.rd ?? DEFAULT_RD;
            gamesPlayedTeam = team.get(userId)?.games_played ?? 0;
        } catch {
            // See above.
        }
        // Never throws; undefined when it could not be worked out, so both frames omit it.
        const ladderRank = (await ladderRanks(ctx, [userId], 'default')).get(userId);
        // The team ladder (design handoff 51), omitted the same way.
        const ladderRankTeam = (await ladderRanks(ctx, [userId], 'team')).get(userId);
        const badgeMode = normalizeBadgeMode(member.badge_mode);
        const role = member.role === 'spectator' ? 'spectator' : 'player';
        await this.loadInfo(ctx);
        // In a tournament room the side is not a choice: it is the player's entrant, and the
        // server seats him there whatever the row said (and writes it down, so a reconnect or
        // a restart finds the same answer).
        const lockedSide = role === 'spectator' ? null : (this.info?.sides?.[userId] ?? null);
        const team = role === 'spectator' ? null : (lockedSide ?? parseTeam(member.team) ?? null);
        if (lockedSide !== null && parseTeam(member.team) !== lockedSide) {
            void ctx.db.prepare(
                `UPDATE lobby_members SET team = ? WHERE lobby_id = ? AND user_id = ?`,
            ).bind(lockedSide, this.lobbyId, userId).run().catch(() => { /* best-effort */ });
        }

        // What this launcher understands. Absent on every launcher older than room teams.
        const features = new Set<string>(
            Array.isArray(frame.features)
                ? (frame.features as unknown[]).filter((x): x is string => typeof x === 'string').slice(0, 16)
                : []);

        const now = Date.now();
        this.attached.set(ws, {
            userId,
            discordUsername: login,
            lastFrameAt: now,
            chatWindowStart: now,
            chatWindowCount: 0,
            features,
        });
        // Proven who it is: now the address it came from may be remembered (hashed; see ipHash).
        void recordIpHash(ctx, this.lobbyId, userId, this.pendingIp.get(ws) ?? null);
        this.pendingIp.delete(ws);

        const existing = this.members[userId];
        this.members[userId] = {
            ready: existing?.ready ?? false,
            login,
            radminIp: existing?.radminIp,
            ingameName: existing?.ingameName,
            lanAuto: existing?.lanAuto,
            lanTeam: existing?.lanTeam,
            room_edit: features.has('room_edit') ? true : undefined,
            avatarUrl: avatarUrl ?? existing?.avatarUrl,
            rating,
            rd,
            ladderRank,
            ratingTeam,
            rdTeam,
            ladderRankTeam,
            badgeMode,
            gamesPlayed,
            gamesPlayedTeam,
            inPlacement: gamesPlayed === undefined ? undefined : isInPlacement(gamesPlayed, 'default'),
            inPlacementTeam: gamesPlayedTeam === undefined ? undefined : isInPlacement(gamesPlayedTeam, 'team'),
            role,
            team,
        };

        this.send(ws, {
            type: 'room_state',
            lobby_id: this.lobbyId,
            host_user_id: this.hostUserId,
            // As THIS recipient may see them: a member still being placed on a ladder reaches
            // nobody else with that ladder's number (src/elo/placementPrivacy.ts). A copy — the
            // live roster keeps every rating, since the odds and the next recipient need them.
            members: membersFor(this.members, userId),
            chat: this.chatRing,
            // The odds as they stand; a launcher older than room teams ignores the key.
            odds: this.currentOdds(),
            // A tournament room: the sides are the entrants and nobody may change them. The
            // launcher locks its team picker on THIS, never on merely being a tournament room,
            // so a newer launcher against an older server still lets players pick.
            ...(this.info?.sides ? { teams_locked: true } : {}),
            // The rules every member's window shows, and the ones a host promoted after the
            // creator left must launch with: only the creator's launcher used to know them.
            ...(this.info ? { game_rules: this.info.gameRules } : {}),
            // Whether the room only lets the host's friends in, for every member's Invite
            // button: only the creator's launcher knew it. Absent until the room's row was read.
            ...(this.info ? { friends_only: this.info.friendsOnly } : {}),
            // This server takes the frames of design 162. A launcher that does not see it keeps
            // the controls it had.
            room_edit: true,
            // And those of design 172: changing role inside the room, and asking for a seat.
            room_roles: true,
            // And `reply_to` in a chat frame: without this a launcher draws no "Reply".
            chat_reply: true,
            // The rest of the room's shape, as room_settings_changed names it. The launcher read
            // these from the rooms list before it joined, and now they can change in between:
            // whoever arrives just after the host made the room competitive would otherwise not know.
            ...(this.info ? {
                title: this.info.title,
                max_players: this.info.maxPlayers,
                spectator_slots: this.info.spectatorSlots,
                competitive: this.info.competitive,
                is_private: this.info.isPrivate,
            } : {}),
        });
        this.broadcast(this.memberJoinedFrame(userId), ws);
        this.broadcastOdds(ws);
        // The points at stake: recomputed for everybody while the room waits, the frozen figure
        // for somebody reconnecting into a match.
        if (this.startedAtMs === null) void this.refreshStakes(ctx);
        else this.sendFrozenStake(ws, userId);
    }

    /**
     * A member as everybody ELSE sees them: a ladder they are still being placed on goes without its
     * number (src/elo/placementPrivacy.ts). Their own `room_state` carries it.
     */
    private memberJoinedFrame(userId: string): object {
        const m = this.members[userId]!;
        return publicRatingsFor(userId, {
            type: 'member_joined',
            user_id: userId,
            discord_username: m.login,
            avatar_url: m.avatarUrl,
            rating: m.rating,
            rd: m.rd,
            ladder_rank: m.ladderRank,
            rating_team: m.ratingTeam,
            rd_team: m.rdTeam,
            ladder_rank_team: m.ladderRankTeam,
            badge_mode: m.badgeMode,
            games_played: m.gamesPlayed,
            games_played_team: m.gamesPlayedTeam,
            in_placement: m.inPlacement,
            in_placement_team: m.inPlacementTeam,
            role: m.role,
            team: m.team,
            room_edit: m.room_edit,
        });
    }

    // ---------- playing or observing (design 172) -------------------

    /** The room as its rows say right now, or null when it is over. */
    private async roleRoom(ctx: AppContext): Promise<{ row: RoomSettingsRow; room: RoleRoom } | null> {
        const row = await ctx.db.prepare(ROOM_SETTINGS_SQL).bind(this.lobbyId).first<RoomSettingsRow>();
        if (!row || row.status === 'closed') return null;
        return {
            row,
            room: {
                fixed: !!(row.tournament_match_id || row.matchmaking_match_id),
                // The row as well as the room's own clock: a restart forgets the clock, not the match.
                inGame: this.startedAtMs !== null || row.status === 'in_game',
                maxPlayers: row.max_players,
                watchSeats: row.spectator_slots ?? 0,
                watching: row.watching,
                playing: row.playing,
            },
        };
    }

    /** `set_role`: a member goes from playing to observing, or back, into a seat that is free. */
    private async handleSetRole(
        ws: WebSocket, ctx: AppContext, attached: AttachedSocket, frame: Record<string, unknown>,
    ): Promise<void> {
        const id = attached.userId;
        const me = this.members[id];
        if (!me) return;
        const role = parseRole(frame.role);
        if (role !== null && role === (me.role ?? 'player')) {
            this.send(ws, this.memberRoleFrame(id));
            return;
        }
        const refusal = async (): Promise<string | null> => {
            const now = await this.roleRoom(ctx);
            if (!now) return 'game_in_progress';
            const taken = this.playersInRoom().filter((p) => p.team === team).length;
            return roleRefusal(role, id === this.hostUserId, now.room, team !== null && taken >= capacity);
        };
        await this.loadInfo(ctx);
        // A side counts only where the room has two.
        const capacity = teamCapacity(this.info?.playingSeats ?? 0);
        const team = role === 'player' && capacity > 0 ? parseTeam(frame.team) ?? null : null;
        const err = await refusal();
        if (err || role === null) {
            this.sendError(ws, err ?? 'bad_role', `Role change refused: ${err}`);
            return;
        }
        const taken = role === 'spectator'
            ? await ctx.db.prepare(TAKE_WATCH_SEAT_SQL).bind(this.lobbyId, id).run()
            : await ctx.db.prepare(TAKE_PLAY_SEAT_SQL).bind(team, this.lobbyId, id, team, team, capacity).run();
        if (taken.changes === 0) {
            // Somebody took it in between, or the match began: what the room says now is why.
            const why = await refusal() ?? (role === 'spectator' ? 'no_watch_seat' : 'no_play_seat');
            this.sendError(ws, why, `Role change refused: ${why}`);
            return;
        }
        // Somebody who asked for a seat and took one that freed asks for nothing any more.
        this.cancelWatchAsks(id);
        this.changedRole(ctx, id, role, team);
    }

    /** The row is written: the room in memory follows, and everybody hears it. */
    private changedRole(ctx: AppContext, userId: string, role: RoomRole, team: TeamNo | null): void {
        const m = this.members[userId];
        if (!m) return;
        m.role = role;
        m.team = team;
        m.ready = false;
        this.cancelSwaps(userId);
        this.broadcastTo('room_roles', this.memberRoleFrame(userId));
        // An older launcher takes the role from the frame it has: of somebody already in the room,
        // `member_joined` only changes what it says of them. Sent here and not broadcast, because
        // nobody came in as far as Discord and the players panel are concerned.
        const joined = this.memberJoinedFrame(userId);
        for (const [ws, attached] of this.attached) {
            if (ws.readyState !== 1 /* OPEN */ || attached.features.has('room_roles')) continue;
            this.send(ws, joined);
            this.send(ws, { type: 'member_ready', user_id: userId, ready: false });
        }
        this.broadcastOdds();
        void this.refreshStakes(ctx);
        noteLobbiesChanged();
    }

    private memberRoleFrame(userId: string): object {
        const m = this.members[userId]!;
        return { type: 'member_role', user_id: userId, role: m.role ?? 'player', team: m.team ?? null };
    }

    /** Who could not follow the room's seats (as `room_settings` asks). */
    private membersToUpdate(): string[] {
        return Object.entries(this.members).filter(([, m]) => !m.room_edit).map(([id]) => id);
    }

    /** `ask_watch`: with no seat to observe, ask the host to open one. */
    private async handleAskWatch(ws: WebSocket, ctx: AppContext, attached: AttachedSocket): Promise<void> {
        const from = attached.userId;
        const refuse = (code: string, details?: object) => this.sendError(ws, code, `Seat to observe refused: ${code}`, details);
        if (this.members[from]?.role === 'spectator') {
            this.send(ws, this.memberRoleFrame(from));
            return;
        }
        const now = await this.roleRoom(ctx);
        if (!now) return;
        const err = roleRefusal('spectator', from === this.hostUserId, now.room, false);
        if (err !== 'no_watch_seat') {
            refuse(err ?? 'watch_seat_free');
            return;
        }
        const closed = openSeatRefusal(now.room, ctx.config.lobbyMaxPlayers, this.membersToUpdate());
        if (closed) {
            refuse(closed.code, 'user_ids' in closed ? { user_ids: closed.user_ids } : undefined);
            return;
        }
        const host = this.hostUserId;
        if (![...this.attached.values()].some((a) => a.userId === host && a.features.has('room_roles'))) {
            refuse('watch_needs_update');
            return;
        }
        const wait = this.watchAsks.waitFor(from, Date.now());
        if (wait > 0) {
            refuse('watch_wait', { retry_after: wait });
            return;
        }
        if (this.watchAsks.find(from)) {
            this.sendTo(from, { type: 'watch_state', from, state: 'waiting' }, 'room_roles');
            return;
        }
        const request = this.watchAsks.ask(from, host);
        // take() is false when it already ended some other way, so the timer needs no cancelling.
        setTimeout(() => {
            if (this.watchAsks.take(request)) this.endWatchAsk(request, 'expired');
        }, WATCH_TTL_MS).unref?.();
        this.sendTo(host, { type: 'watch_requested', from }, 'room_roles');
        this.sendTo(from, { type: 'watch_state', from, state: 'waiting' }, 'room_roles');
    }

    /** `watch_answer`: yes or no, from the host. */
    private async handleWatchAnswer(
        ws: WebSocket, ctx: AppContext, attached: AttachedSocket, frame: Record<string, unknown>,
    ): Promise<void> {
        if (attached.userId !== this.hostUserId) {
            this.sendError(ws, 'forbidden', 'Only the host can open a seat');
            return;
        }
        const from = typeof frame.user_id === 'string' ? frame.user_id : '';
        const request = this.watchAsks.find(from);
        if (!request || !this.watchAsks.take(request)) {
            // It ended while they were answering: say so again, so their window stops asking.
            this.send(ws, { type: 'watch_state', from, state: 'cancelled' });
            return;
        }
        if (frame.accept !== true) {
            this.watchAsks.noteRefusal(request, Date.now());
            this.endWatchAsk(request, 'declined');
            return;
        }
        const failed = await this.openWatchSeat(ctx, request);
        this.endWatchAsk(request, failed ? 'cancelled' : 'accepted');
        if (failed) this.sendError(ws, failed, `Seat to observe refused: ${failed}`);
        // Those still waiting are about a seat more, which the room may no longer have.
        const now = await this.roleRoom(ctx);
        if (!now || (now.room.watching >= now.room.watchSeats
            && openSeatRefusal(now.room, ctx.config.lobbyMaxPlayers, []))) this.cancelWatchAsks(null);
    }

    /**
     * The host said yes: one seat more and its role, together or not at all. Everything is looked at
     * again, because the match may have begun or whoever asked may have left. The code when it could
     * not be, or null.
     */
    private async openWatchSeat(ctx: AppContext, request: WatchRequest): Promise<string | null> {
        const { from } = request;
        const now = await this.roleRoom(ctx);
        if (!now || !this.members[from]) return 'not_in_room';
        const err = roleRefusal('spectator', from === this.hostUserId, now.room, false);
        if (err !== null && err !== 'no_watch_seat') return err;
        // Somebody left one free meanwhile: the yes stands and the room does not grow.
        const grows = err === 'no_watch_seat';
        const closed = grows ? openSeatRefusal(now.room, ctx.config.lobbyMaxPlayers, this.membersToUpdate()) : null;
        if (closed) return closed.code;
        const sit = ctx.db.prepare(TAKE_WATCH_SEAT_SQL).bind(this.lobbyId, from);
        await ctx.db.batch(grows
            ? [ctx.db.prepare(OPEN_WATCH_SEAT_SQL).bind(this.lobbyId, now.room.maxPlayers, now.room.watchSeats, from), sit]
            : [sit]);
        const seated = await ctx.db.prepare(`SELECT role FROM lobby_members WHERE lobby_id = ? AND user_id = ?`)
            .bind(this.lobbyId, from).first<{ role: string }>();
        if (seated?.role !== 'spectator') return 'not_in_room';
        if (grows) {
            await this.rereadInfo(ctx);
            const { row } = now;
            notifyRoomChanged(this.lobbyId, { maxPlayers: row.max_players + 1 });
            // The seats for playing are the same ones, so nobody's "ready" is asked again.
            this.broadcastTo('room_edit', this.settingsFrame({
                title: row.title, maxPlayers: row.max_players + 1, spectatorSlots: (row.spectator_slots ?? 0) + 1,
                competitive: row.competitive === 1, gameRules: row.game_rules ?? 0,
                friendsOnly: row.friends_only === 1, passwordHash: row.password_hash,
            }, ['max_players', 'spectator_slots'], false, this.hostUserId));
        }
        this.changedRole(ctx, from, 'spectator', null);
        return null;
    }

    /** End this person's question, or all of them with null: what they were about changed. */
    private cancelWatchAsks(from: string | null): void {
        for (const request of this.watchAsks.drop(from)) this.endWatchAsk(request, 'cancelled');
    }

    /** Both hear how it ended: one waits for it, and the other's window has to stop asking. */
    private endWatchAsk(r: WatchRequest, state: 'accepted' | 'declined' | 'expired' | 'cancelled'): void {
        for (const id of [r.from, r.host]) this.sendTo(id, { type: 'watch_state', from: r.from, state }, 'room_roles');
    }

    // ---------- room teams -----------------------------------------

    /** Read it again after the row changed, and keep what there was if that fails. */
    private async rereadInfo(ctx: AppContext): Promise<void> {
        const before = this.info;
        this.info = null;
        await this.loadInfo(ctx);
        this.info ??= before;
    }

    /** Read the room's shape, once. Best-effort: on failure the room simply has no teams. */
    private async loadInfo(ctx: AppContext): Promise<void> {
        if (this.info) return;
        try {
            const row = await ctx.db.prepare(
                `SELECT title, max_players, spectator_slots, competitive, is_private,
                        tournament_match_id, matchmaking_match_id, game_rules, friends_only
                   FROM lobbies WHERE id = ?`,
            ).bind(this.lobbyId).first<{
                title: string;
                max_players: number;
                spectator_slots: number | null;
                competitive: number;
                is_private: number;
                tournament_match_id: string | null;
                matchmaking_match_id: string | null;
                game_rules: number | null;
                friends_only: number | null;
            }>();
            if (row) {
                const tournamentMatchId = row.tournament_match_id ?? null;
                // Both reads, or neither: a tournament room cached without its sides would
                // behave like an ordinary one for the rest of its life. A failure here is
                // retried by the next hello, because `info` stays null.
                const sides = tournamentMatchId
                    ? await entrantSidesForMatch(ctx.db, tournamentMatchId)
                    : null;
                this.info = {
                    title: row.title,
                    maxPlayers: row.max_players | 0,
                    spectatorSlots: row.spectator_slots ?? 0,
                    playingSeats: Math.max(0, (row.max_players | 0) - (row.spectator_slots ?? 0)),
                    competitive: row.competitive === 1,
                    isPrivate: row.is_private === 1,
                    tournamentMatchId,
                    quickMatch: row.matchmaking_match_id != null,
                    sides: sides && Object.keys(sides).length > 0 ? sides : null,
                    gameRules: row.game_rules ?? 0,
                    friendsOnly: row.friends_only === 1,
                };
            }
        } catch {
            // best-effort
        }
    }

    private playersInRoom(): Array<{ id: string } & MemberEntry> {
        return Object.entries(this.members)
            .filter(([, m]) => m.role !== 'spectator')
            .map(([id, m]) => ({ id, ...m }));
    }

    /** The win probability the room shows (src/lobbies/roomTeams.ts). */
    private currentOdds(): RoomOdds {
        return roomOdds(this.info?.playingSeats ?? 0, this.playersInRoom());
    }

    /** What somebody outside the room may be told about the match under way, or null. */
    liveFacts(): LiveRoomFacts | null {
        return this.underWay && { ...this.underWay, left: [...this.underWay.left] };
    }

    /** Everyone hears the odds again; called whenever a player arrives, leaves or moves. */
    private broadcastOdds(exclude: WebSocket | null = null): void {
        this.broadcast({ type: 'room_odds', ...this.currentOdds() }, exclude);
    }

    /**
     * The two sides a stake can be computed for, or null: a casual room, a 1v1 without exactly
     * two players, or a team room whose sides are not both full (the figures would change with
     * every arrival, and the launcher says "once both teams are complete").
     */
    private stakeSides(): { mode: 'default' | 'team'; a: string[]; b: string[] } | null {
        if (!this.info?.competitive) return null;
        const players = this.playersInRoom();
        const seats = this.info.playingSeats;
        if (seats === 2) {
            if (players.length !== 2) return null;
            const ids = players.map((p) => p.id).sort();
            return { mode: 'default', a: [ids[0]!], b: [ids[1]!] };
        }
        if (seats !== 4 && seats !== 6) return null;
        const half = seats / 2;
        const sideOf = (no: number) => players
            .filter((p) => (this.info?.sides ? this.info.sides[p.id] : p.team) === no)
            .map((p) => p.id).sort();
        const a = sideOf(1);
        const b = sideOf(2);
        return a.length === half && b.length === half ? { mode: 'team', a, b } : null;
    }

    /**
     * Recompute the points at stake and send each PLAYER his own (`room_stake`), only to sockets
     * whose launcher announced `room_stake` — an older launcher costs nothing and receives
     * nothing. Never throws, never blocks: a failed read leaves the launcher on the odds alone.
     * With `final` (at Start) the figures are kept for the match.
     */
    private async refreshStakes(ctx: AppContext, opts: { final?: boolean } = {}): Promise<void> {
        const seq = ++this.stakeSeq;
        const sockets = [...this.attached.entries()].filter(([, a]) => a.features.has('room_stake'));
        if (sockets.length === 0) return;
        try {
            await this.loadInfo(ctx);
            const sides = this.stakeSides();
            if (!sides) {
                // Not computable is not hidden: a bare frame clears what the launcher holds.
                if (seq !== this.stakeSeq) return;
                for (const [ws] of sockets) this.send(ws, { type: 'room_stake', mode: 'default', seq });
                return;
            }
            const isTournament = !!this.info?.tournamentMatchId;
            const p = await previewOutcomes(ctx.db, sides.mode, sides.a, sides.b, isTournament);
            if (seq !== this.stakeSeq) return;
            const stakes = matchStakes({
                mode: sides.mode, sideA: p.sideA, sideB: p.sideB, prev: p.prev, atMs: Date.now(), isTournament,
            });
            // Hide by the stricter of the join snapshot and the fresh count: fewer games is the
            // side that hides (still in placement).
            const players = [...sides.a, ...sides.b].map((id) => {
                const m = this.members[id];
                const snap = sides.mode === 'team' ? m?.gamesPlayedTeam : m?.gamesPlayed;
                const fresh = p.games.get(id);
                const games = typeof snap === 'number' && typeof fresh === 'number' ? Math.min(snap, fresh) : fresh ?? snap;
                return { id, gamesPlayed: games };
            });
            const opts2 = { tournament: isTournament, final: opts.final, seq };
            for (const [ws, a] of sockets) {
                const s = roomStakeFor(a.userId, stakes, players, sides.mode, opts2);
                this.send(ws, { type: 'room_stake', ...(s ?? { mode: sides.mode, seq }) });
            }
            if (opts.final) {
                const frozen = new Map<string, RoomStake>();
                for (const { id } of players) {
                    const s = roomStakeFor(id, stakes, players, sides.mode, opts2);
                    if (s) frozen.set(id, s);
                }
                this.stakeAtStart = frozen;
            }
        } catch (err) {
            console.warn('room stake: could not compute', this.lobbyId, err);
        }
    }

    /** A socket that reconnects mid-match gets what its player was told at Start. */
    private sendFrozenStake(ws: WebSocket, userId: string): void {
        const a = this.attached.get(ws);
        if (!a?.features.has('room_stake')) return;
        const s = this.stakeAtStart?.get(userId);
        if (s) this.send(ws, { type: 'room_stake', ...s });
    }

    /** Whether every PLAYER in the room is connected with a launcher that announced `room_teams`. */
    private everyoneUnderstandsTeams(): boolean {
        const players = this.playersInRoom().map((p) => p.id);
        if (players.length === 0) return false;
        const understands = new Set<string>();
        for (const a of this.attached.values()) {
            if (a.features.has('room_teams')) understands.add(a.userId);
        }
        return players.every((id) => understands.has(id));
    }

    /** Whether the HOST is connected with a launcher that announced `room_teams`. */
    private hostUnderstandsTeams(): boolean {
        for (const a of this.attached.values()) {
            if (a.userId === this.hostUserId && a.features.has('room_teams')) return true;
        }
        return false;
    }

    /**
     * `set_team` (a member's own side) and `move_player` (the host moves anybody). Validated by
     * the pure rule, persisted in lobby_members.team, then broadcast with the new odds.
     */
    private async handleSetTeam(
        ws: WebSocket,
        ctx: AppContext,
        attached: AttachedSocket,
        targetId: string,
        rawTeam: unknown,
    ): Promise<void> {
        await this.loadInfo(ctx);
        const team = parseTeam(rawTeam);
        const err = validateTeamChange({
            actorId: attached.userId,
            hostId: this.hostUserId,
            targetId,
            team,
            playingSeats: this.info?.playingSeats ?? 0,
            members: this.members,
            inGame: this.startedAtMs !== null,
            lockedSides: this.info?.sides ?? null,
        });
        if (err) {
            this.sendTeamError(ws, err);
            return;
        }
        const target = this.members[targetId]!;
        if (target.team === team) return;
        target.team = team ?? null;
        // Picking a side oneself only settles one's own swaps; the host moving somebody is the
        // teams being rearranged, and every question asked about them is stale.
        this.cancelSwaps(attached.userId === targetId ? targetId : null);
        try {
            await ctx.db.prepare(
                `UPDATE lobby_members SET team = ? WHERE lobby_id = ? AND user_id = ?`,
            ).bind(team ?? null, this.lobbyId, targetId).run();
        } catch {
            // The in-memory room is what the players see; a failed write only loses persistence.
        }
        this.broadcast({ type: 'member_team', user_id: targetId, team: team ?? null, by: attached.userId }, null);
        this.broadcastOdds();
        if (this.startedAtMs === null) void this.refreshStakes(ctx);
    }

    private sendTeamError(ws: WebSocket, err: TeamChangeError): void {
        this.sendError(ws, err, err === 'tournament_side_locked'
            ? 'In a tournament room every player plays on the side of his own team.'
            : `Team change refused: ${err}`);
    }

    // ---------- shuffling, moving several, swapping (design 162) ----

    /** The refusals the new team frames share. True when one was sent. */
    private refusesTeamAction(ws: WebSocket, attached: AttachedSocket, hostOnly: boolean): boolean {
        const err = teamActionRefusal({
            actorId: attached.userId,
            hostId: this.hostUserId,
            hostOnly,
            inGame: this.startedAtMs !== null,
            playingSeats: this.info?.playingSeats ?? 0,
            tournament: !!this.info?.tournamentMatchId,
            quickMatch: this.info?.quickMatch ?? false,
        });
        if (err) this.sendTeamError(ws, err);
        return err !== null;
    }

    /** Every player's side right now, null for one who has none. */
    private teamsNow(): TeamMap {
        const out: TeamMap = {};
        for (const p of this.playersInRoom()) out[p.id] = p.team ?? null;
        return out;
    }

    /**
     * The `teams_set` frame as the room stands. The odds are exactly what `room_odds` says: absent
     * whenever roomOdds withholds them, because a percentage about a hidden rating gives it back
     * (src/elo/placementPrivacy.ts). Never worked out here.
     */
    private teamsFrame(by: string, said: TeamsSaid): object {
        return {
            type: 'teams_set', teams: this.teamsNow(), by, ...said,
            odds: this.currentOdds().teams ?? undefined,
        };
    }

    /**
     * Give everybody named his new side and tell the room. EVERY launcher gets one `member_team`
     * per player who moved, as if each had been moved by hand, so an older one never draws teams
     * nobody has; `teams_set` follows for the ones that know it, and is where the chat line comes
     * from. Nobody's "ready" is touched: the room is the same one he said ready to.
     */
    private async changeTeams(
        ctx: AppContext, next: Readonly<TeamMap>, by: string, said: TeamsSaid,
    ): Promise<void> {
        const moved = Object.entries(next).filter(([id, team]) => (this.members[id]?.team ?? null) !== team);
        this.cancelSwaps(null);
        for (const [id, team] of moved) this.members[id]!.team = team;
        try {
            await ctx.db.batch(moved.map(([id, team]) => ctx.db.prepare(
                `UPDATE lobby_members SET team = ? WHERE lobby_id = ? AND user_id = ?`,
            ).bind(team, this.lobbyId, id)));
        } catch {
            // As in handleSetTeam: the room in memory is what the players see.
        }
        for (const [id, team] of moved) this.broadcast({ type: 'member_team', user_id: id, team, by }, null);
        this.broadcastTo('room_edit', this.teamsFrame(by, said));
        this.broadcastOdds();
        if (this.startedAtMs === null) void this.refreshStakes(ctx);
    }

    /** `shuffle_teams`: two even teams, at random (roomTeams.shuffleTeams). */
    private async handleShuffleTeams(ws: WebSocket, ctx: AppContext, attached: AttachedSocket): Promise<void> {
        await this.loadInfo(ctx);
        if (this.refusesTeamAction(ws, attached, true)) return;
        const players = this.playersInRoom();
        const need = this.info?.playingSeats ?? 0;
        const result = shuffleTeams(need, players, this.hostUserId);
        if (!result) {
            this.sendError(ws, 'teams_not_full', 'The teams can be shuffled once the room is full',
                { have: players.length, need });
            return;
        }
        const said = { how: 'shuffle', same: result.same } as const;
        // Nothing moved, so there is nothing to tell an older launcher and no swap to call off. The
        // others still hear it, or the host would think his press was lost.
        if (result.same) this.broadcastTo('room_edit', this.teamsFrame(attached.userId, said));
        else await this.changeTeams(ctx, result.teams, attached.userId, said);
    }

    /** `set_teams`: the host's edit of several at once, all of it or none. */
    private async handleSetTeams(
        ws: WebSocket, ctx: AppContext, attached: AttachedSocket, frame: Record<string, unknown>,
    ): Promise<void> {
        await this.loadInfo(ctx);
        if (this.refusesTeamAction(ws, attached, true)) return;
        const edit = resolveTeamEdit(frame.teams, this.members, this.info?.playingSeats ?? 0);
        if ('error' in edit) {
            this.sendTeamError(ws, edit.error);
            return;
        }
        const now = this.teamsNow();
        if (Object.entries(edit.teams).every(([id, team]) => now[id] === team)) {
            // Somebody else already left them like that: his editor is waiting for an answer, and
            // the room has nothing to hear.
            this.send(ws, this.teamsFrame(attached.userId, { how: 'edit' }));
            return;
        }
        await this.changeTeams(ctx, edit.teams, attached.userId, { how: 'edit' });
    }

    /**
     * `preview_teams`: how these teams would do, to the host alone. It changes nothing. The odds go
     * through roomOdds over the whole room, so they are hidden for the same players as the room's
     * own: trying line-ups must not be a way to solve for a rating nobody is shown.
     */
    private async handlePreviewTeams(
        ws: WebSocket, ctx: AppContext, attached: AttachedSocket, frame: Record<string, unknown>,
    ): Promise<void> {
        await this.loadInfo(ctx);
        if (this.refusesTeamAction(ws, attached, true)) return;
        const seats = this.info?.playingSeats ?? 0;
        const edit = resolveTeamEdit(frame.teams, this.members, seats);
        if ('error' in edit) {
            this.sendTeamError(ws, edit.error);
            return;
        }
        const odds = roomOdds(seats, this.playersInRoom().map((p) => ({ ...p, team: edit.teams[p.id] })));
        this.send(ws, { type: 'teams_preview', teams: edit.teams, odds: odds.teams ?? undefined });
    }

    /**
     * `swap_teams`: trade places with somebody on the other team. The host just does it, older
     * launcher or not, since he may move anybody; everybody else asks (src/lobbies/swapRequests.ts).
     */
    private async handleSwapTeams(
        ws: WebSocket, ctx: AppContext, attached: AttachedSocket, frame: Record<string, unknown>,
    ): Promise<void> {
        await this.loadInfo(ctx);
        if (this.refusesTeamAction(ws, attached, false)) return;
        const from = attached.userId;
        const to = typeof frame.user_id === 'string' ? frame.user_id : '';
        const err = swapRefusal(from, to, this.members);
        if (err) {
            this.sendTeamError(ws, err);
            return;
        }
        if (from === this.hostUserId) {
            await this.swapPlaces(ctx, from, to);
            return;
        }
        const refused = this.swaps.refusalFor(from, to, this.members[to]!.room_edit === true, Date.now());
        if (refused) {
            const { code, ...details } = refused;
            this.sendError(ws, code, `Swap refused: ${code}`, Object.keys(details).length > 0 ? details : undefined);
            return;
        }
        const request = this.swaps.ask(from, to);
        // take() is false when it already ended some other way, so the timer needs no cancelling.
        setTimeout(() => {
            if (this.swaps.take(request)) this.endSwap(request, 'expired');
        }, SWAP_TTL_MS).unref?.();
        this.sendTo(to, { type: 'swap_requested', from });
        this.sendTo(from, { type: 'swap_state', to, state: 'waiting' });
    }

    /** `swap_answer`: yes or no, from the one who was asked. */
    private async handleSwapAnswer(
        ctx: AppContext, attached: AttachedSocket, frame: Record<string, unknown>,
    ): Promise<void> {
        const from = typeof frame.from === 'string' ? frame.from : '';
        const to = attached.userId;
        const request = this.swaps.find(from, to);
        if (!request) {
            // It ended while he was answering: say so again, so his window stops asking.
            this.sendTo(to, { type: 'swap_state', from, to, state: 'cancelled' });
            return;
        }
        this.swaps.take(request);
        if (frame.accept !== true) {
            this.swaps.noteRefusal(request, Date.now());
            this.endSwap(request, 'declined');
            return;
        }
        // Everything that could make this untrue ends the request first, so it is only a last look.
        if (this.startedAtMs !== null || swapRefusal(from, to, this.members)) {
            this.endSwap(request, 'cancelled');
            return;
        }
        await this.swapPlaces(ctx, from, to);
        // After the teams: "you are on team 2 now" is written from where he already is.
        this.endSwap(request, 'accepted');
    }

    /** `swap_cancel`: whoever asked takes it back. */
    private handleSwapCancel(attached: AttachedSocket): void {
        const request = this.swaps.askedBy(attached.userId);
        if (request && this.swaps.take(request)) this.endSwap(request, 'cancelled');
    }

    private async swapPlaces(ctx: AppContext, a: string, b: string): Promise<void> {
        const teamA = this.members[a]!.team ?? null;
        const teamB = this.members[b]!.team ?? null;
        await this.changeTeams(ctx, { [a]: teamB, [b]: teamA }, a, { how: 'swap', with: b });
    }

    /** End the swaps `userId` is part of, or all of them with null: the teams they were about moved. */
    private cancelSwaps(userId: string | null): void {
        for (const request of this.swaps.drop(userId)) this.endSwap(request, 'cancelled');
    }

    /**
     * Tell the two of a request how it ended, and nobody else. Whoever asked hears the state. Whoever
     * was ASKED hears only that it is over, and only when it was not his own answer that ended it:
     * without that his window would go on asking about somebody who left, or changed his mind.
     */
    private endSwap(r: SwapRequest, state: 'accepted' | 'declined' | 'expired' | 'cancelled'): void {
        this.sendTo(r.from, { type: 'swap_state', to: r.to, state });
        if (state === 'expired' || state === 'cancelled') {
            this.sendTo(r.to, { type: 'swap_state', from: r.from, to: r.to, state: 'cancelled' });
        }
    }

    private async handleChat(
        ws: WebSocket,
        ctx: AppContext,
        attached: AttachedSocket,
        frame: { type: string } & Record<string, unknown>,
    ): Promise<void> {
        const body = typeof frame.body === 'string' ? frame.body.trim() : '';
        if (!body) return;
        if (body.length > 500) {
            this.sendError(ws, 'chat_too_long', 'Max 500 chars per message');
            return;
        }

        const now = Date.now();
        if (now - attached.chatWindowStart > 60_000) {
            attached.chatWindowStart = now;
            attached.chatWindowCount = 0;
        }
        attached.chatWindowCount += 1;
        if (attached.chatWindowCount > ctx.config.chatMsgsPerMin) {
            this.sendError(ws, 'chat_rate_limited', 'Slow down — chat throttled');
            return;
        }

        const line: ChatLine = {
            id: randomUUID(),
            userId: attached.userId,
            login: attached.discordUsername,
            body,
            at: now,
        };
        const reply = replyIn(this.chatRing, frame.reply_to);
        if (reply) line.reply = reply;
        this.chatRing.push(line);
        if (this.chatRing.length > CHAT_RING_MAX) this.chatRing.shift();
        this.broadcast({ type: 'chat', line }, null);
    }

    private async handleReady(
        ctx: AppContext,
        attached: AttachedSocket,
        frame: { type: string } & Record<string, unknown>,
    ): Promise<void> {
        const ready = Boolean(frame.ready);
        const existing = this.members[attached.userId];
        this.members[attached.userId] = {
            ...existing,
            ready,
            login: existing?.login ?? attached.discordUsername,
        };
        try {
            await ctx.db.prepare(
                `UPDATE lobby_members SET is_ready = ? WHERE lobby_id = ? AND user_id = ?`,
            ).bind(ready ? 1 : 0, this.lobbyId, attached.userId).run();
        } catch {
            // ready state is best-effort persistence — a transient DB
            // hiccup mustn't break the in-memory protocol.
        }
        this.broadcast({
            type: 'member_ready',
            user_id: attached.userId,
            ready,
        }, null);
    }

    /** 26.0.0.0/8 — the Radmin VPN range. We only accept IPs in it. */
    private static readonly RADMIN_IP_RE = /^26\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

    private handleSetRadminIp(
        attached: AttachedSocket,
        frame: { type: string } & Record<string, unknown>,
    ): void {
        const ip = typeof frame.ip === 'string' ? frame.ip.trim() : '';
        // Reject anything outside Radmin's 26.x range so a client can't inject
        // an arbitrary host for everyone to ping.
        if (!LobbyRoom.RADMIN_IP_RE.test(ip)) return;
        const existing = this.members[attached.userId];
        if (!existing) return;
        if (existing.radminIp === ip) return; // no change → no broadcast
        existing.radminIp = ip;
        this.broadcast({
            type: 'member_net',
            user_id: attached.userId,
            radmin_ip: ip,
        }, null);
    }

    /** How long an AoE3 profile name may be. Generous — the game imposes its own, shorter
     *  limit; this only stops a client parking a novel on the member object. */
    private static readonly MAX_INGAME_NAME = 64;

    /**
     * A member tells the room which AoE3 profile they play under, so the host can work out who
     * was on which team when the match is reported.
     *
     * Relayed, never interpreted: the server does not know or care what a valid profile name
     * looks like, and the only thing it enforces is that the string is short enough to keep and
     * that a member is announcing about THEMSELVES — `attached.userId`, never a field from the
     * frame, so nobody can rename anybody else into the wrong team.
     */
    private handleSetInGameName(
        attached: AttachedSocket,
        frame: { type: string } & Record<string, unknown>,
    ): void {
        const name = typeof frame.name === 'string' ? frame.name.trim() : '';
        if (name.length === 0 || name.length > LobbyRoom.MAX_INGAME_NAME) return;
        const existing = this.members[attached.userId];
        if (!existing) return;
        if (existing.ingameName === name) return;   // no change → no broadcast
        existing.ingameName = name;
        this.broadcast({
            type: 'member_ingame_name',
            user_id: attached.userId,
            ingame_name: name,
        }, null);
    }

    /** A member says whether his game enters the LAN room by itself; see src/lobbies/lanAuto.ts. */
    private handleSetLanAuto(
        attached: AttachedSocket,
        frame: { type: string } & Record<string, unknown>,
    ): void {
        const auto = readLanAuto(frame);
        if (auto === null) return;
        const team = readLanTeam(frame);
        if (!applyLanAuto(this.members[attached.userId], auto, team)) return;
        this.broadcast({
            type: 'member_lan_auto',
            user_id: attached.userId,
            lan_auto: auto,
            lan_team: team,
        }, null);
    }

    private handlePeerAnnounce(
        attached: AttachedSocket,
        frame: { type: string } & Record<string, unknown>,
    ): void {
        this.broadcast({
            type: 'peer_announce',
            user_id: attached.userId,
            login: attached.discordUsername,
            endpoints: frame.endpoints ?? [],
        }, null);
    }

    private handlePeerRelay(
        attached: AttachedSocket,
        frame: { type: string } & Record<string, unknown>,
    ): void {
        const target = typeof frame.to_user === 'string' ? frame.to_user : null;
        if (!target) return;
        const payload = {
            type: 'peer_relay',
            from_user: attached.userId,
            from_login: attached.discordUsername,
            payload: frame.payload ?? null,
        };
        const json = JSON.stringify(payload);
        for (const [ws, other] of this.attached) {
            if (other.userId !== target) continue;
            if (ws.readyState !== 1 /* OPEN */) continue;
            try { ws.send(json); } catch { /* socket dying */ }
            return;
        }
    }

    private handleGameRelay(
        attached: AttachedSocket,
        frame: { type: string } & Record<string, unknown>,
    ): void {
        const target = typeof frame.to_user === 'string' ? frame.to_user : null;
        if (!target) return;
        const out = {
            type: 'game_relay',
            from_user: attached.userId,
            src_port: frame.src_port,
            dst_port: frame.dst_port,
            payload_b64: frame.payload_b64,
        };
        const json = JSON.stringify(out);
        for (const [ws, other] of this.attached) {
            if (other.userId !== target) continue;
            if (ws.readyState !== 1) continue;
            try { ws.send(json); } catch { /* socket dying */ }
            return;
        }
    }

    // 5s. The launcher OBEYS this value (no client-side floor), so this is the
    // single source of truth for the countdown length — redeploy to change it.
    private static readonly COUNTDOWN_MS = 5_000;
    // Abort grace window: any member can cancel the match for everyone from the
    // moment Start is pressed until COUNTDOWN_MS + 60s — i.e. the 5s countdown
    // plus 60s after AoE3 launches (covers map load + the first moments of
    // play). After that, leaving only removes yourself.
    private static readonly ABORT_GRACE_MS = LobbyRoom.COUNTDOWN_MS + 60_000;

    private async handleStart(
        ws: WebSocket,
        ctx: AppContext,
        attached: AttachedSocket,
    ): Promise<void> {
        if (this.hostUserId !== attached.userId) {
            this.sendError(ws, 'forbidden', 'Only the host can start the game');
            return;
        }
        // A competitive room starts only when it is full and, with teams, when every player has
        // a side and the sides are even — checked in that order, and the launcher shows the same
        // reason before the button is even pressed. See roomTeams.startRefusal for who it binds.
        await this.loadInfo(ctx);
        const players = this.playersInRoom();
        const playingSeats = this.info?.playingSeats ?? 0;
        const teamsEnforced = teamsEnforcedFor(!!this.info?.sides, this.everyoneUnderstandsTeams());
        const refusal = startRefusal({
            competitive: this.info?.competitive ?? false,
            playingSeats,
            players: players.map((p) => ({ id: p.id, team: p.team })),
            hostUnderstands: this.hostUnderstandsTeams(),
            teamsEnforced,
        });
        if (refusal) {
            const { code, ...details } = refusal;
            this.sendError(ws, code, 'The room cannot start yet', details);
            return;
        }
        const teams = teamsAtStart(playingSeats, teamsEnforced,
            players.map((p) => ({ id: p.id, team: p.team })));
        // Freeze the roster here, because this is the moment the question
        // "who played this match" has an answer. It cannot be asked later: REST
        // /leave deletes the lobby_members row, and the first person to leave after
        // a game is usually the one who lost, so by the time the host reports the
        // result the loser may no longer look like a member at all.
        //
        // Players only. An observer sits in a map slot without playing, and everything that
        // reads this list (the report, the confirmations, the walkouts, the achievements) takes
        // whoever is in it for somebody who played: a 1v1 with one watching was three people.
        const rosterAtStart = JSON.stringify(players.map((p) => p.id));
        // The teams are frozen beside it, for the same reason: the report compares the recording's
        // sides with what the room promised (teams_mismatch), and lobby_members may be gone by then.
        await ctx.db.prepare(
            `UPDATE lobbies SET status = 'in_game', started_at = datetime('now'),
                                ended_at = NULL, roster_at_start = ?, teams_at_start = ?
             WHERE id = ?`,
        ).bind(rosterAtStart, teams ? JSON.stringify(teams) : null, this.lobbyId).run();
        // The figures each player goes in with, BEFORE the countdown: what the result card will
        // show (src/elo/stake.ts). Never blocks Start: refreshStakes cannot throw.
        await this.refreshStakes(ctx, { final: true });
        this.startedAtMs = Date.now();
        this.underWay = { playingSeats, players, left: new Set() };
        clearLiveMemo();
        const startsAtMs = this.startedAtMs + LobbyRoom.COUNTDOWN_MS;
        this.cancelSwaps(null);
        this.cancelWatchAsks(null);
        this.broadcast({
            type: 'game_countdown',
            starts_at_ms: startsAtMs,
            duration_ms: LobbyRoom.COUNTDOWN_MS,
            // The line-ups everyone must pick in the game, for the countdown's reminder. Null
            // for a 1v1, or a room whose teams were not chosen here. All of them or nothing: in a
            // casual room picking a side is optional, and with somebody undecided this stays null,
            // since an installed launcher would read half a line-up as the whole one. A newer one
            // takes its player's own side from the roster.
            teams,
        }, null);
    }

    private async handleCancelGame(
        ws: WebSocket,
        ctx: AppContext,
        attached: AttachedSocket,
        frame: { reason?: string } & Record<string, unknown>,
    ): Promise<void> {
        // Abort is allowed for ANY member, but only inside the grace window
        // (server-authoritative — measured off our own Start clock, no client
        // timestamp trust). Past the window nobody aborts the match for everyone;
        // leaving only removes the leaver. An observer never aborts it: the match is not theirs.
        if (this.members[attached.userId]?.role === 'spectator') {
            this.sendError(ws, 'forbidden', 'An observer cannot abort the match');
            return;
        }
        const withinWindow =
            this.startedAtMs != null &&
            (Date.now() - this.startedAtMs) < LobbyRoom.ABORT_GRACE_MS;
        if (!withinWindow) {
            this.sendError(
                ws,
                'grace_window_closed',
                'The abort window has passed — leaving only removes you.',
            );
            return;
        }
        this.startedAtMs = null;
        this.stakeAtStart = null;
        this.underWay = null;
        void this.refreshStakes(ctx);
        // `started_at` is KEPT — see migration 0021. Every later question about the match
        // (a walkout's verdict, a guest's late `game_exited`) needs it; `ended_at` is what
        // says the match is over, and handleStart clears it when the room starts again.
        await ctx.db.prepare(
            `UPDATE lobbies SET status = 'open', ended_at = datetime('now') WHERE id = ?`,
        ).bind(this.lobbyId).run();
        this.broadcast({
            type: 'game_cancelled',
            reason: typeof frame.reason === 'string' ? frame.reason : 'aborted',
            cancelled_by: attached.userId,
        }, null);
    }

    /**
     * The HOST's game process exited (natural end), so the match is over — revert
     * the room from `in_game` back to `open` (Waiting) so it's joinable again and
     * the Discord embed flips back to "Waiting". UNLIKE handleCancelGame this has
     * NO grace window: a host's own game ending is always a legitimate reset (the
     * launcher only sends `game_ended` when the game actually exited, not from a
     * button). Idempotent — no-op if no match is running. Sent by the host from
     * OnGameExitedAsync ONLY when the match wasn't reported+closed (solo / short /
     * failed report), so a real recorded match still CLOSES the room as before.
     */
    private async handleGameEnded(
        ws: WebSocket,
        ctx: AppContext,
        attached: AttachedSocket,
    ): Promise<void> {
        if (this.hostUserId !== attached.userId) {
            this.sendError(ws, 'forbidden', 'Only the host can end the game');
            return;
        }
        if (this.startedAtMs == null) return;   // no match running — nothing to reset
        this.startedAtMs = null;
        this.stakeAtStart = null;
        this.underWay = null;
        void this.refreshStakes(ctx);
        // `started_at` is KEPT — see migration 0021 and handleCancelGame.
        await ctx.db.prepare(
            `UPDATE lobbies SET status = 'open', ended_at = datetime('now') WHERE id = ?`,
        ).bind(this.lobbyId).run();
        // Reuse the game_cancelled frame (reflectToDiscord maps it → status open →
        // Discord "Waiting"; peers return to the lobby). Exclude the host — it already
        // exited the in-game phase locally when its game closed. reason='ended' lets
        // clients show "the host ended the match" instead of "aborted".
        this.broadcast({
            type: 'game_cancelled',
            reason: 'ended',
            cancelled_by: attached.userId,
        }, ws);
    }

    /**
     * A member's OWN Age of Empires III closed while the match was running.
     *
     * <p><b>This is the only way the server can see the thing that matters.</b> A socket drop
     * is the launcher leaving; this is the GAME leaving, and they are not the same event —
     * the game is launched re-parented under explorer.exe, so each outlives the other. A
     * player who alt-F4s his game to dodge a loss stays connected to the room and, until
     * this frame existed, was indistinguishable from somebody still playing.</p>
     *
     * <p><b>Any member, not host-only</b> — unlike `game_ended`, which is a statement about
     * the ROOM (put it back to open) and therefore the host's to make. This is a statement
     * about the sender's own machine, and the sender is the only one who can make it.</p>
     *
     * <p>Records nothing outside a live competitive match, and nothing decides here: the row
     * is read much later by `decideByAbandon`, which still has to find it late enough into
     * the match, still refuses without a recording somewhere, and still refuses a pair that
     * already had one decided this way today.</p>
     */
    private async handleGameExited(
        ctx: AppContext,
        attached: AttachedSocket,
        frame: { type: string } & Record<string, unknown>,
    ): Promise<void> {
        // Advisory only, so junk is dropped rather than refused: the verdict reads the
        // server's own `exited_at`. Bounded so a client cannot write a wild number into a
        // column an operator reads.
        const raw = frame.seconds_into_match;
        const clientSeconds =
            typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 && raw <= 86_400
                ? Math.round(raw)
                : null;
        this.noteLeft(attached.userId, clientSeconds);
        // An observer closing their game says nothing about the match.
        if (this.members[attached.userId]?.role === 'spectator') return;

        try {
            await ctx.db.prepare(GAME_EXIT_INSERT_SQL)
                .bind(this.lobbyId, attached.userId, clientSeconds, this.lobbyId)
                .run();
        } catch {
            // Best-effort, exactly like the socket-drop row: a DB hiccup must not take down
            // the frame loop, and the worst case is a dodge that goes unpunished — which is
            // where we were before this existed.
        }

        // Somebody's game just ended: the one moment the room can be sure a match is
        // finishing, and the moment to find out whether anyone else's connection quietly died
        // during it. See probeLiveness.
        this.probeLiveness();
    }

    /**
     * This player closed his game: whoever watches the match from outside sees him gone. Kept here
     * and never read from `lobby_game_exits`, whose first row per room and player is the only one,
     * so a second match in the same room would show the first one's. A frame older than this match
     * is the previous one's, arriving after the host pressed Start again.
     */
    private noteLeft(userId: string, clientSeconds: number | null): void {
        if (!this.underWay || this.startedAtMs === null) return;
        if (!this.underWay.players.some((p) => p.id === userId)) return;
        const running = (Date.now() - this.startedAtMs) / 1000;
        if (clientSeconds !== null && clientSeconds > running + LATE_EXIT_SLACK_SECONDS) return;
        this.underWay.left.add(userId);
        clearLiveMemo();
    }

    /**
     * HOW the sender's game closed, sent a few seconds after `game_exited` once the launcher
     * has read its own recording. The four signals are stored raw and the verdict is derived
     * HERE (crashEvidence.ts): the launcher sends whether it saw a Windows Application Error
     * event, the recording's outcome, whether it killed the game itself, and the exit code —
     * and a `crash_verified` it might have asserted is ignored. Best-effort like the first
     * frame; the worst case is a crash that counts as the loss it always used to.
     */
    private async handleGameExitEvidence(
        ctx: AppContext,
        attached: AttachedSocket,
        frame: { type: string } & Record<string, unknown>,
    ): Promise<void> {
        const rawCode = frame.exit_code;
        const exitCode = typeof rawCode === 'number' && Number.isFinite(rawCode)
            ? Math.trunc(rawCode) | 0
            : null;
        const recordingOutcome = normaliseRecordingOutcome(frame.recording_outcome);
        const stoppedByUser = frame.stopped_by_user === true;
        const event = frame.crash_event;
        const eventSeen = !!event && typeof event === 'object';
        const module = eventSeen
            ? String((event as Record<string, unknown>).module ?? '').slice(0, 120)
            : '';

        const verified = verifyCrash({ exitCode, recordingOutcome, stoppedByUser, eventSeen });

        try {
            await ctx.db.prepare(GAME_EXIT_EVIDENCE_SQL)
                .bind(exitCode, recordingOutcome, stoppedByUser ? 1 : 0, verified ? 1 : 0,
                      module || null, this.lobbyId, attached.userId)
                .run();
        } catch {
            // Best-effort — see handleGameExited.
        }

        if (verified || (exitCode !== null && isNtstatusFailure(exitCode))) {
            // Worth a line either way: a failure exit code without the event is the shape a
            // forged claim would have, and the log is where that would be noticed.
            console.log(JSON.stringify({
                level: 'info', lobby_id: this.lobbyId, user_id: attached.userId,
                exit_code: exitCode, recording_outcome: recordingOutcome,
                stopped_by_user: stoppedByUser, event_seen: eventSeen, crash_verified: verified,
                msg: verified ? 'game exit verified as a crash' : 'game exit failed but no crash event',
            }));
        }
    }

    /**
     * Ask every quiet socket whether it is still there, and drop the ones that are not.
     *
     * <p><b>The gap this closes.</b> The idle kick lives inside `broadcast()`, so a socket in
     * a SILENT in-game room — nobody chats during a match — is never examined, and a
     * connection that died without a FIN (power cut, cable, sleep) stays "attached" until the
     * OS gives up on it, which can be never. Its `lobby_abandons` row is then written late or
     * not at all, and the walkout the verdict needs to see is invisible. This is the same
     * question asked on purpose, at the two moments a match is ending: a `game_exited` frame
     * and a reading arriving.</p>
     *
     * <p>One probe per socket at a time, a bounded one-shot timer that never keeps the process
     * alive, and only for sockets that have been quiet — a socket that spoke recently answered
     * the question already. NOT a periodic timer, by house rule.</p>
     */
    probeLiveness(): void {
        const now = Date.now();
        for (const [ws, attached] of this.attached) {
            if (ws.readyState !== 1 /* OPEN */) continue;
            if (now - attached.lastFrameAt < LIVENESS_QUIET_MS) continue;
            if (attached.livenessProbeAt !== undefined) continue;

            attached.livenessProbeAt = now;
            const timer = setTimeout(() => {
                const a = this.attached.get(ws);
                if (!a || a.livenessProbeAt !== now) return;
                // No pong: the peer is gone. terminate() fires 'close', which runs the normal
                // cleanup and writes the abandon row with the server's clock.
                try { ws.terminate(); } catch { /* already gone */ }
            }, LIVENESS_TIMEOUT_MS);
            timer.unref?.();

            ws.once('pong', () => {
                clearTimeout(timer);
                const a = this.attached.get(ws);
                if (a) { a.livenessProbeAt = undefined; a.lastFrameAt = Date.now(); }
            });
            try { ws.ping(); } catch { clearTimeout(timer); attached.livenessProbeAt = undefined; }
        }
    }

    /**
     * Host kicks a member: tell the target it was kicked, then close its
     * socket. The close fires the normal `ws.on('close')` cleanup (delete the
     * row, recompute current_players, broadcast member_left), so the roster
     * updates for everyone with no extra logic. Simple kick — no ban list, the
     * target may re-join. Host-only; a non-host or a self-target is ignored.
     */
    private handleKick(
        ws: WebSocket,
        attached: AttachedSocket,
        frame: { type: string } & Record<string, unknown>,
    ): void {
        if (this.hostUserId !== attached.userId) {
            this.sendError(ws, 'forbidden', 'Only the host can kick players');
            return;
        }
        const targetId = typeof frame.user_id === 'string' ? frame.user_id : '';
        if (!targetId || targetId === attached.userId) return;
        for (const [sock, a] of this.attached) {
            if (a.userId !== targetId) continue;
            try { this.send(sock, { type: 'kicked', by: attached.userId }); } catch { /* dying */ }
            try { sock.close(4007, 'kicked'); } catch { /* already closing */ }
        }
    }

    /**
     * Host renames the room while it's already open. The new title is validated
     * with the SAME rule as room creation (create.ts, cleanRoomTitle) —
     * a name must obey one limit no matter which path set it.
     *
     * Broadcast with `exclude: null` so the sender gets it too: the server is
     * the single source of truth for the name, and the launcher deliberately
     * doesn't paint it locally, so host and peers can never disagree.
     *
     * The Discord embed follows via reflectToDiscord → notifyRoomChanged.
     */
    private async handleRename(
        ws: WebSocket,
        ctx: AppContext,
        attached: AttachedSocket,
        frame: { type: string } & Record<string, unknown>,
    ): Promise<void> {
        if (this.hostUserId !== attached.userId) {
            this.sendError(ws, 'forbidden', 'Only the host can rename the room');
            return;
        }

        // A tournament room's title is composed by the server from the bracket — tournament,
        // round, both entrants — and is how the two sides recognise their room. The host is
        // one of those sides, so a rename would let one of them relabel the other's match.
        await this.loadInfo(ctx);
        if (this.info?.tournamentMatchId) {
            this.sendError(ws, 'tournament_room_title',
                'A tournament room keeps the name the tournament gave it.');
            return;
        }

        const title = cleanRoomTitle(frame.title);
        if (title === null) {
            this.sendError(ws, 'bad_title', 'title too short');
            return;
        }
        if (title === this.lastTitle) return; // no-op, don't burn a webhook edit

        const now = Date.now();
        if (now - this.lastRenameAt < RENAME_MIN_GAP_MS) {
            this.sendError(ws, 'rename_too_fast', 'Wait a moment before renaming again');
            return;
        }
        this.lastRenameAt = now;

        try {
            await ctx.db.prepare(
                `UPDATE lobbies SET title = ? WHERE id = ?`,
            ).bind(title, this.lobbyId).run();
        } catch {
            // Best-effort, same as the other DB writes here: a transient hiccup
            // mustn't kill the socket. Bail without broadcasting so the clients
            // keep showing the name the DB still holds.
            return;
        }

        this.lastTitle = title;
        if (this.info) this.info.title = title;
        this.broadcast({ type: 'room_renamed', title, by: attached.userId }, null);
    }

    /**
     * `room_settings`: the host changes the open room (src/lobbies/roomSettings.ts says what may
     * change and why not). One transaction, then everybody is told what the server GRANTED, which
     * is not always what was asked: a room can stay casual because its mod does not rank.
     *
     * A change of kind, seats or rules takes everybody's "ready" off, so nobody plays for rating on
     * a yes he gave to another game.
     */
    private async handleRoomSettings(
        ws: WebSocket, ctx: AppContext, attached: AttachedSocket, frame: Record<string, unknown>,
    ): Promise<void> {
        if (this.hostUserId !== attached.userId) {
            this.sendError(ws, 'forbidden', 'Only the host can change the room');
            return;
        }
        const by = attached.userId;
        try {
            const row = await ctx.db.prepare(ROOM_SETTINGS_SQL).bind(this.lobbyId).first<RoomSettingsRow>();
            if (!row || row.status === 'closed') return; // it ended under him and his socket is closing
            // The row as well as the room's own clock: a restart forgets the clock, not the match.
            if (this.startedAtMs !== null || row.status === 'in_game') {
                this.sendError(ws, 'game_in_progress', 'The room cannot change while a game is on');
                return;
            }
            if (row.tournament_match_id || row.matchmaking_match_id) {
                this.sendError(ws, 'room_fixed', 'This room keeps the shape it was opened with');
                return;
            }

            const now: RoomSettings = {
                title: row.title,
                maxPlayers: row.max_players,
                spectatorSlots: row.spectator_slots ?? 0,
                competitive: row.competitive === 1,
                gameRules: row.game_rules ?? 0,
                friendsOnly: row.friends_only === 1,
                passwordHash: row.password_hash,
            };
            const planned = planRoomSettings({
                asked: frame,
                passwordHash: typeof frame.password !== 'string' ? undefined
                    : frame.password === '' ? null : await sha256Hex(frame.password),
                now,
                limits: {
                    lobbyMaxPlayers: ctx.config.lobbyMaxPlayers,
                    rankedModIds: ctx.config.rankedModIds,
                    modId: row.mod_id,
                },
                inside: { playing: row.playing, watching: row.watching },
                notUpdated: this.membersToUpdate(),
            });
            if ('refusal' in planned) {
                const { code, ...details } = planned.refusal;
                this.sendError(ws, code, `Room change refused: ${code}`,
                    Object.keys(details).length > 0 ? details : undefined);
                return;
            }
            const { next, changed, shapeChanged, playingSeats } = planned.plan;
            const settingsFrame = () => this.settingsFrame(next, changed, shapeChanged, by);
            if (changed.length === 0) {
                // Nothing to do, but he is waiting to hear it, above all when he asked for a
                // competitive room and this mod does not rank. Nobody else needs to know.
                this.send(ws, settingsFrame());
                return;
            }

            // Only the ladder's own promise is held back, and only while a result can still arrive.
            const lastStartMs = sqliteTimestampToMs(row.started_at);
            if (now.competitive && !next.competitive && awaitsResult({
                startedAtMs: lastStartMs, endedAtMs: sqliteTimestampToMs(row.ended_at), reported: row.reported === 1,
            }, Date.now())) {
                this.sendError(ws, 'game_in_progress', 'The last competitive game is still waiting for its result');
                return;
            }
            if (Date.now() - this.lastSettingsAt < SETTINGS_MIN_GAP_MS) {
                this.sendError(ws, 'settings_too_fast', 'Wait a moment before changing the room again');
                return;
            }

            const keepTeams = !shapeChanged || teamsFit(playingSeats, this.playersInRoom());
            const writes = [ctx.db.prepare(
                `UPDATE lobbies SET title = ?, max_players = ?, spectator_slots = ?, competitive = ?,
                                    game_rules = ?, friends_only = ?, is_private = ?, password_hash = ?
                  WHERE id = ?`,
            ).bind(next.title, next.maxPlayers, next.spectatorSlots, next.competitive ? 1 : 0, next.gameRules,
                next.friendsOnly ? 1 : 0, next.passwordHash === null ? 0 : 1, next.passwordHash, this.lobbyId)];
            if (next.competitive && !now.competitive && lastStartMs !== null) {
                // A game already played here was casual, and a report of it that arrives now would
                // read a competitive room and be rated. What Start froze goes, and only a new Start
                // puts it back; an empty roster is one no player is in, never "unknown".
                writes.push(ctx.db.prepare(
                    `UPDATE lobbies SET started_at = NULL, ended_at = NULL, teams_at_start = NULL,
                                        roster_at_start = '[]' WHERE id = ?`,
                ).bind(this.lobbyId));
            }
            if (shapeChanged) {
                writes.push(ctx.db.prepare(`UPDATE lobby_members SET is_ready = 0 WHERE lobby_id = ?`).bind(this.lobbyId));
            }
            if (!keepTeams) {
                writes.push(ctx.db.prepare(`UPDATE lobby_members SET team = NULL WHERE lobby_id = ?`).bind(this.lobbyId));
            }
            await ctx.db.batch(writes);

            this.lastSettingsAt = Date.now();
            this.lastTitle = next.title;
            await this.rereadInfo(ctx);
            this.cancelSwaps(null);
            // Those waiting were about the seats there were.
            if (changed.includes('max_players') || changed.includes('spectator_slots')) this.cancelWatchAsks(null);

            // To strangers the room closed: its Discord message stops inviting. Otherwise it follows
            // the change. Before the frames, because a rename among them would edit it once more.
            const open = (s: RoomSettings) => s.passwordHash === null && !s.friendsOnly;
            if (open(now) && !open(next)) withdrawRoom(this.lobbyId);
            else notifyRoomChanged(this.lobbyId, {
                title: next.title, maxPlayers: next.maxPlayers, competitive: next.competitive, gameRules: next.gameRules,
            });

            // The frames everybody knows first, as when the teams change.
            for (const [id, m] of Object.entries(this.members)) {
                if (!keepTeams && m.team) {
                    m.team = null;
                    this.broadcast({ type: 'member_team', user_id: id, team: null, by }, null);
                }
                if (shapeChanged && m.ready) {
                    m.ready = false;
                    this.broadcast({ type: 'member_ready', user_id: id, ready: false }, null);
                }
            }
            if (changed.includes('title')) this.broadcast({ type: 'room_renamed', title: next.title, by }, null);
            this.broadcastTo('room_edit', settingsFrame());
            this.broadcastOdds();
            void this.refreshStakes(ctx);
            noteLobbiesChanged();
        } catch (err) {
            // Unlike a rename he has a window open waiting for the answer.
            console.warn('room settings: could not change', this.lobbyId, err);
            this.sendError(ws, 'internal', 'The room could not be changed');
        }
    }

    /** The room as it stays, for everybody who can follow it. */
    private settingsFrame(next: RoomSettings, changed: readonly SettingsField[], readyCleared: boolean, by: string): object {
        return {
            type: 'room_settings_changed',
            title: next.title,
            max_players: next.maxPlayers,
            spectator_slots: next.spectatorSlots,
            competitive: next.competitive,
            game_rules: next.gameRules,
            friends_only: next.friendsOnly,
            // Whether there is one, never which: the password is in no frame.
            is_private: next.passwordHash !== null,
            changed,
            ready_cleared: readyCleared,
            teams: this.teamsNow(),
            by,
        };
    }

    // ---------- host migration / disconnect cleanup ---------------

    /**
     * DB bookkeeping for an abrupt socket close (the path REST /leave never
     * sees). Removes the leaver's lobby_members row and recomputes
     * current_players for ANYONE; if the leaver was the host, migrates the host
     * to the next live member, or closes the lobby if nobody's left.
     */
    private async handleDisconnectCleanup(
        ctx: AppContext,
        userId: string,
        wasHost: boolean,
    ): Promise<void> {
        try {
            await ctx.db.batch([
                ctx.db.prepare(
                    `DELETE FROM lobby_members WHERE lobby_id = ? AND user_id = ?`,
                ).bind(this.lobbyId, userId),
                ctx.db.prepare(
                    `UPDATE lobbies SET current_players = (
                        SELECT COUNT(*) FROM lobby_members WHERE lobby_id = ?
                     ) WHERE id = ?`,
                ).bind(this.lobbyId, this.lobbyId),
                // Note that somebody's connection died while a COMPETITIVE match was
                // running. On its own the row decides nothing — decideByAbandon still has
                // to find it old enough, and only ever for a match no recording could
                // settle. This is simply the one moment the fact is observable, and the
                // server is the only witness.
                //
                // Both conditions are in the SELECT rather than read into memory first:
                // one statement, no extra round trip on a hot path, and it asks the
                // authoritative row instead of this object's in-memory startedAtMs, which
                // a server restart would have cleared while the game carried on.
                //
                // Only for somebody who was playing, by the roster frozen at Start: the member's
                // row, and the role with it, was deleted two statements up.
                ctx.db.prepare(
                    `INSERT OR IGNORE INTO lobby_abandons (lobby_id, user_id)
                     SELECT ?, ? FROM lobbies
                      WHERE id = ? AND status = 'in_game' AND competitive = 1
                        AND (roster_at_start IS NULL
                             OR EXISTS (SELECT 1 FROM json_each(roster_at_start) WHERE value = ?))`,
                ).bind(this.lobbyId, userId, this.lobbyId, userId),
            ]);
        } catch {
            // Best-effort: a transient DB hiccup mustn't crash the close handler.
        }
        // A member left (and possibly the room closed) — refresh the global
        // players panel so they/everyone reflect the new status.
        ctx.globalChat.refreshPlayers();
        if (wasHost) {
            const migrated = await this.reassignHost(ctx, userId);
            if (!migrated) {
                try {
                    await ctx.db.prepare(
                        `UPDATE lobbies SET status='closed', closed_at=datetime('now') WHERE id = ?`,
                    ).bind(this.lobbyId).run();
                } catch { /* best-effort */ }
                finalizeRoom(this.lobbyId);
                // Observers may still be attached, with nobody left to watch and no host: they
                // are told the room closed, as when a host closes it through REST /leave.
                if (this.attached.size > 0) ctx.rooms.close(this.lobbyId);
                ctx.globalChat.refreshPlayers(); // room closed → its members go idle
            }
        }
        // Nobody is attached any more — host or not, this was the last one out. Whatever
        // readings the players sent are all the server will ever hear about the match; ask
        // whether they found one. AFTER the close above, so a closed room's walkouts are
        // judged without a reconnect grace nobody can use. See foundingHook.
        if (this.attached.size === 0) runFoundingHook(this.lobbyId);
    }

    /**
     * Move the host to the next member by JOIN ORDER that is still LIVE
     * (attached). Selecting from lobby_members alone would pick a "ghost" (a
     * crashed member whose row lingers because abrupt closes don't sync the DB);
     * intersecting with the live attached set guarantees the new host actually
     * has an open socket while preserving "the second who joined" order.
     * Idempotent: if the host is already someone other than the leaver, a prior
     * path (the other of REST /leave vs ws close) handled it. Returns false when
     * no live PLAYER remains (caller should close the lobby): the host takes slot 1 of the
     * game and plays, starts the match and reports it, so an observer never inherits a room.
     */
    async reassignHost(ctx: AppContext, leavingUserId: string): Promise<boolean> {
        if (this.hostUserId !== leavingUserId) return true;
        const rows = await ctx.db.prepare(
            `SELECT user_id FROM lobby_members WHERE lobby_id = ? AND role <> 'spectator'
              ORDER BY joined_at ASC`,
        ).bind(this.lobbyId).all<{ user_id: string }>();
        const live = new Set<string>();
        for (const a of this.attached.values()) live.add(a.userId);
        const next = (rows.results ?? [])
            .map((r) => r.user_id)
            .find((id) => id !== leavingUserId && live.has(id));
        if (!next) return false;
        // Commit the DB host BEFORE broadcasting, so a client that re-queries on
        // host_changed doesn't race the stale value.
        await ctx.db.prepare(
            `UPDATE lobbies SET host_user_id = ? WHERE id = ?`,
        ).bind(next, this.lobbyId).run();
        this.hostUserId = next;
        // Nobody asked the new one.
        this.cancelWatchAsks(null);
        this.broadcast({
            type: 'host_changed',
            new_host_user_id: next,
            new_host_login: this.members[next]?.login ?? '',
        }, null);
        return true;
    }

    /** True when at least one socket is still attached (used by REST /leave). */
    hasLiveSockets(): boolean {
        return this.attached.size > 0;
    }

    // ---------- broadcast / send helpers --------------------------

    /**
     * Mirror room-state changes to the Discord announcement (live edit). This
     * is the single choke point every state change passes through, so one hook
     * here covers join/leave (player count) and start/cancel (status). No-op
     * for untracked rooms (private / webhooks off), so it's cheap. Best-effort:
     * notifyRoomChanged only schedules a debounced, self-swallowing edit.
     */
    private reflectToDiscord(frame: object): void {
        const type = (frame as { type?: string }).type;
        // The same four events that change the Discord embed also change a
        // player's status (in a room / in game), so nudge the global players
        // panel here too. refreshPlayers is debounced + best-effort.
        if (type === 'member_joined' || type === 'member_left'
            || type === 'game_countdown' || type === 'game_cancelled') {
            s_globalChat?.refreshPlayers();
        }
        switch (type) {
            case 'member_joined':
            case 'member_left':
                notifyRoomChanged(this.lobbyId, { players: Object.keys(this.members).length });
                break;
            case 'game_countdown':
                notifyRoomChanged(this.lobbyId, { status: 'in_game' });
                break;
            case 'game_cancelled':
                notifyRoomChanged(this.lobbyId, { status: 'open' });
                break;
            case 'room_renamed':
                notifyRoomChanged(this.lobbyId, { title: (frame as { title?: string }).title });
                break;
        }
    }

    private broadcast(frame: object, exclude: WebSocket | null): void {
        this.reflectToDiscord(frame);
        const payload = JSON.stringify(frame);
        const now = Date.now();
        for (const [ws, attached] of this.attached) {
            if (ws === exclude) continue;
            if (ws.readyState !== 1 /* OPEN */) continue;
            try { ws.send(payload); }
            catch { this.attached.delete(ws); }
            // Idle kick: launcher pings every 30s; anything quiet
            // for 90s+ is unresponsive.
            if (now - attached.lastFrameAt > IDLE_KICK_AFTER_MS) {
                try { ws.close(4005, 'idle'); } catch { /* already closing */ }
                this.attached.delete(ws);
            }
        }
    }

    /**
     * Send one frame to everyone in the room, from outside it.
     *
     * The single public door onto <c>broadcast</c>, which stays private. It exists
     * for the match report: POST /matches has to tell the room the result BEFORE it
     * closes the sockets, or the guest — who has no recording of their own — learns
     * nothing and falls back to polling the history.
     *
     * Note that broadcasting also performs the idle kick, so publishing can close a
     * socket that had already gone quiet. Harmless here: this frame is immediately
     * followed by closing the room anyway.
     */
    publish(frame: object): void {
        this.broadcast(frame, null);
    }

    /**
     * Like {@link publish}, but each member gets the frame built FOR HIM. The match report needs
     * it: a player still being placed must not reach the others with his rating
     * (src/elo/placementPrivacy.ts), while he still sees his own. One serialisation per socket —
     * a room holds a handful — and no idle kick: the room is closed right after anyway.
     */
    publishPerUser(build: (userId: string) => object): void {
        for (const [ws, attached] of this.attached) {
            if (ws.readyState !== 1 /* OPEN */) continue;
            try { ws.send(JSON.stringify(build(attached.userId))); }
            catch { this.attached.delete(ws); }
        }
    }

    /**
     * A frame only the launchers that announced `feature` know. Not a broadcast: an older launcher
     * must be told the same thing with the frames it has, and that is the caller's to do first.
     */
    private broadcastTo(feature: string, frame: object): void {
        for (const [ws, attached] of this.attached) {
            if (ws.readyState === 1 /* OPEN */ && attached.features.has(feature)) this.send(ws, frame);
        }
    }

    /** A frame for one person, on every socket of theirs that announced `feature`. */
    private sendTo(userId: string, frame: object, feature = 'room_edit'): void {
        for (const [ws, attached] of this.attached) {
            if (attached.userId === userId && ws.readyState === 1 && attached.features.has(feature)) {
                this.send(ws, frame);
            }
        }
    }

    private send(ws: WebSocket, frame: object): void {
        try { ws.send(JSON.stringify(frame)); }
        catch { /* socket dying */ }
    }

    private sendError(ws: WebSocket, code: string, message: string, details?: object): void {
        this.send(ws, details ? { type: 'error', code, message, details } : { type: 'error', code, message });
    }
}

/**
 * In-process equivalent of the Cloudflare DO namespace. Stores one
 * <c>LobbyRoom</c> per lobby id; idempotent <c>getOrCreate</c> so the
 * REST and WS upgrade paths can both make sure a room exists before
 * routing the user to it. Garbage-collects rooms whose last socket
 * disconnects AND whose D1 row is in <c>closed</c> status (so we
 * don't lose in-flight chat just because the host briefly disconnected).
 */
export class LobbyRoomRegistry {
    private rooms = new Map<string, LobbyRoom>();

    getOrCreate(lobbyId: string, hostUserId: string): LobbyRoom {
        let room = this.rooms.get(lobbyId);
        if (!room) {
            room = new LobbyRoom(lobbyId, hostUserId);
            this.rooms.set(lobbyId, room);
        }
        return room;
    }

    get(lobbyId: string): LobbyRoom | undefined {
        return this.rooms.get(lobbyId);
    }

    /**
     * Forcibly drop a room and close all its sockets. Called from the
     * host's REST /leave path (and from match-report close) so a
     * closed lobby doesn't keep its in-memory state forever.
     */
    /**
     * Broadcast into a room if it is still around. A no-op when it is not — a room
     * whose last socket left has already been garbage-collected, and there is
     * nobody to tell.
     */
    publish(lobbyId: string, frame: object): void {
        this.rooms.get(lobbyId)?.publish(frame);
    }

    /** {@link LobbyRoom.publishPerUser}, if the room is still around. */
    publishPerUser(lobbyId: string, build: (userId: string) => object): void {
        this.rooms.get(lobbyId)?.publishPerUser(build);
    }

    close(lobbyId: string, code = 4006, reason = 'lobby_closed'): void {
        const room = this.rooms.get(lobbyId);
        if (!room) return;
        for (const ws of (room as unknown as { attached: Map<WebSocket, unknown> }).attached.keys()) {
            try { ws.close(code, reason); } catch { /* */ }
        }
        this.rooms.delete(lobbyId);
    }
}

export type { LobbyRoom };
