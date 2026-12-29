import type { WebSocket } from 'ws';
import { randomUUID } from 'node:crypto';
import { verifyJwt } from '../lib/jwt';
import { isBanned } from '../middleware/auth';
import { DEFAULT_RATING, DEFAULT_RD } from '../elo/glicko2';
import { effectiveRatings } from '../elo/ladder';
import { isInPlacement } from '../elo/placement';
import { presenceFor } from '../elo/placementPrivacy';
import type { AppContext } from '../context';
import { ladderRanks } from '../stats/rest';
import type { RivalNotice } from '../tournaments/turns';
import { badgeModes, type BadgeMode } from '../users/badgeMode';
import { MatchesChangedBatcher } from './matchesChanged';
import { forgetLobbyLists, LobbiesChangedBatcher, setLobbiesChangedSink } from './lobbiesChanged';
import type { Matchmaker, MmTransport } from '../matchmaking/Matchmaker';
import { validMentions } from './mentions';
import { replyIn, type ChatReply } from './reply';
import { inviteFacts, inviteRefused } from '../friends/store';
import { rememberHostInvite } from '../lobbies/friendsOnly';

/**
 * Process-wide GLOBAL chat room — a single instance for the whole
 * service, in contrast to the per-lobby <c>LobbyRoom</c>. Any signed-in
 * launcher that opens <c>/global/ws</c> and sends a valid <c>hello</c>
 * (JWT) joins the shared channel, sees every connected player's messages,
 * and gets a live presence count.
 *
 * Deliberately lighter than <c>LobbyRoom</c> and bounded on every axis so
 * it stays cheap on the 1 GB VM (single-digit MB total):
 *   * No DB — membership IS "holds a valid JWT". History is a capped
 *     in-memory ring (lost on restart, by design).
 *   * One socket per user: a second <c>hello</c> for the same user id
 *     closes the older socket, so a client can't multiply its memory
 *     footprint or inflate the presence count.
 *   * Hard capacity cap (<c>config.globalChatMaxConnections</c>) so the
 *     room can never hold more sockets than the service is sized for.
 *   * Per-user send throttle (<c>config.globalChatMsgsPerMin</c>) + a
 *     500-char cap, reusing the <c>LobbyRoom</c> anti-flood approach.
 *
 * Wire protocol (JSON frames):
 *   client → server : hello {token}, chat {body, mentions?, reply_to?}, invite {target_user_id, lobby_id}, ping
 *   server → client, to everybody:
 *                     chat {line}, presence {online, onlineUsers}, lobby_created {lobby},
 *                     matches_changed {matchIds, userIds}, lobbies_changed {}
 *   server → client, to the user concerned:
 *                     global_state {history, online, onlineUsers}, invite {from, lobbyId,
 *                     roomName, modId}, invite_sent {login}, match_rated {...},
 *                     tournament_update {...}, tournament_changed {...}, team_invite {...}, direct_message {message, from},
 *                     friend_update {user, state}, error {code, message}, pong
 *
 * A player who chose to appear offline (users.appear_offline, migration 0038) is in neither
 * `onlineUsers` nor `online`, and an invitation to him answers `invite_target_offline`; he still
 * receives every frame. A friends-only room's `lobby_created` goes to the host's friends only.
 *
 * A token that does not verify (expired, or signed with a key the server no longer has) gets
 * `error invalid_token` and a 4003 close. The launcher signs the player out on it; it used to
 * retry for ever.
 */

interface AttachedSocket {
    userId: string;
    login: string;
    avatarUrl: string | null;
    /** Last frame timestamp, used for idle-kick. */
    lastFrameAt: number;
    /** Counts chat frames inside the current minute window for throttling. */
    chatWindowStart: number;
    chatWindowCount: number;
    /** Timestamp of the last accepted chat message, for slow-mode. */
    lastChatAt: number;
    /** Anti-spam strikes inside the current minute (slow-mode / rate trips). */
    strikes: number;
    strikeWindowStart: number;
    /** Rolling-minute counter for room invites sent (separate rate limit). */
    inviteWindowStart: number;
    inviteCount: number;
    /** What the launcher said it understands in its hello (`features`). */
    features: Set<string>;
    /** Left out of the players list and the count (users.appear_offline). Read at hello and
     *  changed live by POST /social/settings through {@link GlobalChatRoom.setAppearOffline}. */
    appearOffline: boolean;
}

interface ChatLine {
    id: string;
    userId: string;
    login: string;
    avatarUrl: string | null;
    body: string;
    at: number;
    /** Ids the line names with "@"; absent when it names nobody. An older launcher ignores it. */
    mentions?: string[];
    /** The message it answers. Its author is among `mentions`, which is what rings for him. */
    reply?: ChatReply;
}

/** Who somebody is, as the players panel draws him: the part of a presence entry that says
 *  nothing about whether he is connected. */
interface PlayerIdentity {
    userId: string;
    login: string;
    avatarUrl: string | null;
}

interface DescribedPlayer extends PlayerIdentity {
    rating: number | null; rd: number | null; ladderRank?: number;
    ratingTeam: number | null; rdTeam: number | null; ladderRankTeam?: number;
    badgeMode?: string;
    gamesPlayed?: number; gamesPlayedTeam?: number;
    inPlacement?: boolean; inPlacementTeam?: boolean;
}

/** One entry of `onlineUsers`: the same player, and where he is. */
interface OnlinePlayer extends DescribedPlayer {
    status: string;
    lobbyId?: string;
}

const IDLE_KICK_AFTER_MS = 90 * 1000;
const MAX_CHAT_LEN = 500;

/** The line as `userId` gets it when he blocked its author: the same words, not naming him, so
 *  his launcher marks nothing. A copy; the ring keeps the line whole for everybody else. */
export function withoutMention<T extends { mentions?: string[] }>(line: T, userId: string): T {
    if (!line.mentions?.includes(userId)) return line;
    const { mentions, ...rest } = line;
    const left = mentions.filter((id) => id !== userId);
    return (left.length > 0 ? { ...rest, mentions: left } : rest) as T;
}

export class GlobalChatRoom implements MmTransport {
    private chatRing: ChatLine[] = [];
    private attached = new Map<WebSocket, AttachedSocket>();
    /** userId → epoch ms the auto-mute lifts. Keyed by user (not socket) so
     * reconnecting can't shed an active timeout. Entries are pruned lazily
     * when checked after expiry. */
    private mutedUntilByUser = new Map<string, number>();

    /** The shared AppContext (singleton), stashed on the first connection so
     * broadcastPresence / refreshPlayers can query the DB for each connected
     * user's live room status. */
    private ctx: AppContext | null = null;

    /** Debounce timer for refreshPlayers() so a burst of lobby state changes
     * collapses into one presence rebroadcast. */
    private playersRefreshTimer: ReturnType<typeof setTimeout> | null = null;

    /** The quick-match queue, attached once at startup (index.ts). Its frames ride this socket. */
    private matchmaker: Matchmaker | null = null;

    attachMatchmaker(m: Matchmaker): void {
        this.matchmaker = m;
    }

    /** The presence number: authenticated sockets, less whoever appears offline. */
    get onlineCount(): number {
        return this.visible().length;
    }

    /** Whom the players list shows: everybody connected who has not chosen to appear offline. */
    private visible(): AttachedSocket[] {
        return [...this.attached.values()].filter((a) => !a.appearOffline);
    }

    /**
     * A player switched "appear offline" (POST /social/settings): his socket keeps everything,
     * and everybody's players list and count change now rather than at his next reconnect.
     */
    setAppearOffline(userId: string, on: boolean): void {
        let changed = false;
        for (const a of this.attached.values()) {
            if (a.userId !== userId || a.appearOffline === on) continue;
            a.appearOffline = on;
            changed = true;
        }
        if (changed) void this.broadcastPresence().catch(() => { /* swallow */ });
    }

    /**
     * Wire an incoming WebSocket into the global room. Same listen-for-
     * message/close/error shape as <c>LobbyRoom.handleConnection</c>;
     * auth happens lazily on the first <c>hello</c> frame.
     */
    handleConnection(ws: WebSocket, ctx: AppContext): void {
        this.ctx = ctx; // singleton AppContext; stash for DB-backed presence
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
            const attached = this.attached.get(ws);
            this.attached.delete(ws);
            // A socket REPLACED by a newer one for the same user is not the user going away.
            if (attached && ![...this.attached.values()].some((a) => a.userId === attached.userId)) {
                try { this.matchmaker?.socketGone(attached.userId); } catch { /* never break a close */ }
            }
            // Only re-broadcast presence if this socket had actually
            // joined (passed hello) — an unauthenticated socket closing
            // never changed the count.
            if (attached) void this.broadcastPresence();
        });

        ws.on('error', () => {
            this.attached.delete(ws);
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
            case 'invite':
                await this.handleInvite(ws, ctx, attached, f);
                break;
            case 'ping':
                this.send(ws, { type: 'pong' });
                break;
            case 'mm_join':
            case 'mm_leave':
            case 'mm_ping':
            case 'mm_accept':
            case 'mm_decline':
            case 'mm_challenge':
                await this.handleMatchmaking(ws, attached, f);
                break;
            default:
                this.sendError(ws, 'unknown_type', `Unknown frame type: ${f.type}`);
        }
    }

    /**
     * Route a room invite: player A (a member of lobby X) invites player B to it.
     * The sender is validated to actually be in that lobby (so a client can't spam
     * arbitrary invites), rate-limited per minute, and the invite is delivered to
     * B's one socket if they're online. Best-effort — errors surface to the sender
     * as an `error` frame, never throw.
     */
    private async handleInvite(
        ws: WebSocket,
        ctx: AppContext,
        attached: AttachedSocket,
        frame: { type: string } & Record<string, unknown>,
    ): Promise<void> {
        const targetUserId = typeof frame.target_user_id === 'string' ? frame.target_user_id : '';
        const lobbyId = typeof frame.lobby_id === 'string' ? frame.lobby_id : '';
        if (!targetUserId || !lobbyId) {
            this.sendError(ws, 'invite_bad', 'invite needs target_user_id and lobby_id');
            return;
        }
        if (targetUserId === attached.userId) return;   // can't invite yourself

        // Rate limit (rolling minute).
        const now = Date.now();
        if (now - attached.inviteWindowStart > 60_000) {
            attached.inviteWindowStart = now;
            attached.inviteCount = 0;
        }
        attached.inviteCount += 1;
        if (attached.inviteCount > ctx.config.globalChatInvitesPerMin) {
            this.sendError(ws, 'invite_rate_limited', 'Too many invites — slow down');
            return;
        }

        // The sender must actually be in that (still-active) lobby.
        let room: { title: string; mod_id: string; host_user_id: string } | null = null;
        try {
            room = (await ctx.db.prepare(
                `SELECT l.title AS title, l.mod_id AS mod_id, l.host_user_id AS host_user_id
                 FROM lobbies l JOIN lobby_members lm ON lm.lobby_id = l.id
                 WHERE l.id = ? AND lm.user_id = ? AND l.status IN ('open','locked','in_game')`,
            ).bind(lobbyId, attached.userId).first<{ title: string; mod_id: string; host_user_id: string }>()) ?? null;
        } catch {
            room = null;
        }
        if (!room) {
            this.sendError(ws, 'invite_not_in_room', 'You are not in that room');
            return;
        }

        // Find the target's live socket (one per user). Somebody appearing offline is offline
        // here too, in the same words: an invitation must not be a way to find him.
        let targetWs: WebSocket | null = null;
        let targetLogin = '';
        for (const [otherWs, other] of this.attached) {
            if (other.userId === targetUserId && !other.appearOffline) { targetWs = otherWs; targetLogin = other.login; break; }
        }
        if (!targetWs) {
            this.sendError(ws, 'invite_target_offline', 'That player is offline');
            return;
        }

        // The target's own choice (users.invites_from) or a block of the sender: one code for
        // the three, so nobody learns he was blocked. A failed read refuses rather than rings.
        let refused = true;
        try {
            refused = inviteRefused(await inviteFacts(ctx.db, attached.userId, targetUserId));
        } catch { /* refused stays true */ }
        if (refused) {
            this.sendError(ws, 'invite_refused', 'That player is not taking invitations from you');
            return;
        }

        // The host's word opens a friends-only room to the one he invited (src/lobbies/friendsOnly.ts).
        // Remembered whatever the room is: the join asks only for a friends-only one, and the
        // entry costs less than the read that would tell them apart.
        if (room.host_user_id === attached.userId) rememberHostInvite(lobbyId, targetUserId, now);

        this.send(targetWs, {
            type: 'invite',
            from: { userId: attached.userId, login: attached.login, avatarUrl: attached.avatarUrl },
            lobbyId,
            roomName: room.title,
            modId: room.mod_id,
        });
        this.send(ws, { type: 'invite_sent', login: targetLogin });
    }

    private async handleMatchmaking(
        ws: WebSocket,
        attached: AttachedSocket,
        f: { type: string } & Record<string, unknown>,
    ): Promise<void> {
        const mm = this.matchmaker;
        if (!mm) {
            this.send(ws, { type: 'mm_error', code: 'not_supported', message: 'Quick match queue is off.' });
            return;
        }
        try {
            switch (f.type) {
                case 'mm_join': await mm.join(attached.userId, f); break;
                case 'mm_leave': mm.leave(attached.userId, 'left'); break;
                case 'mm_ping': mm.ping(attached.userId); break;
                case 'mm_accept': await mm.accept(attached.userId, f); break;
                case 'mm_decline': mm.decline(attached.userId, f); break;
                case 'mm_challenge': await mm.challenge(attached.userId, f); break;
            }
        } catch {
            this.send(ws, { type: 'mm_error', code: 'internal', message: 'Quick match failed on the server.' });
        }
    }

    /** MmTransport: the user's one socket. */
    sendTo(userId: string, frame: object): boolean {
        for (const [ws, a] of this.attached) {
            if (a.userId !== userId || ws.readyState !== 1) continue;
            this.send(ws, frame);
            return true;
        }
        return false;
    }

    /**
     * The user's one socket, only when his launcher said in its hello that it speaks `feature`.
     * An older launcher would show an unknown frame as nothing at best; this is how a new frame
     * reaches only the launchers that draw it. Returns whether it was sent.
     */
    sendToFeature(userId: string, feature: string, frame: object): boolean {
        for (const [ws, a] of this.attached) {
            if (a.userId !== userId || ws.readyState !== 1 || !a.features.has(feature)) continue;
            this.send(ws, frame);
            return true;
        }
        return false;
    }

    /** MmTransport: every launcher that said it speaks quick match. */
    broadcastFeature(frame: object): void {
        const payload = JSON.stringify(frame);
        for (const [ws, a] of this.attached) {
            if (!a.features.has('matchmaking') || ws.readyState !== 1) continue;
            try { ws.send(payload); } catch { /* socket dying */ }
        }
    }

    /** Whether this user's launcher speaks quick match (for tests and the REST status). */
    speaksMatchmaking(userId: string): boolean {
        for (const a of this.attached.values()) if (a.userId === userId) return a.features.has('matchmaking');
        return false;
    }

    /**
     * Broadcast a "new room" announcement to every connected launcher so it can
     * show a small in-app toast. The client filters (not-own, mod-installed) and
     * dedups. Called from POST /lobbies for NON-private rooms only. Best-effort.
     *
     * A friends-only room passes `onlyTo` (the host and his friends): everybody else would be
     * toasted a room that refuses him.
     */
    announceLobbyCreated(lobby: {
        id: string;
        title: string;
        modId: string;
        maxPlayers: number;
        hostUserId: string;
        hostName: string;
        hostAvatar: string | null;
        competitive: boolean;
        /** The room's Game Rules; absent on a caller that does not know them (= Standard). */
        gameRules?: number;
        /** For the host's friends only; absent = false. */
        friendsOnly?: boolean;
        /** The only users told, or null/absent for everybody. */
        onlyTo?: ReadonlySet<string> | null;
    }): void {
        try {
            const frame = {
                type: 'lobby_created',
                lobby: {
                    id: lobby.id,
                    title: lobby.title,
                    modId: lobby.modId,
                    maxPlayers: lobby.maxPlayers,
                    competitive: lobby.competitive,
                    gameRules: lobby.gameRules ?? 0,
                    // camelCase like the rest of this frame. Additive.
                    friendsOnly: lobby.friendsOnly === true,
                    host: { userId: lobby.hostUserId, login: lobby.hostName, avatarUrl: lobby.hostAvatar },
                },
            };
            const only = lobby.onlyTo;
            if (!only) {
                this.broadcast(frame, null);
                return;
            }
            for (const [ws, a] of this.attached) {
                if (only.has(a.userId) && ws.readyState === 1) this.send(ws, frame);
            }
        } catch { /* never break room creation on a broadcast hiccup */ }
    }

    /** Collects `matches_changed` notes for a second and sends them as one frame. */
    private readonly matchesChanged = new MatchesChangedBatcher((frame) => this.broadcast(frame, null));

    /**
     * `lobbies_changed`, at once and then once a second at most: the rooms code calls `noteLobbiesChanged()` on every
     * change a room list shows, and this room is the sink it lands in.
     */
    private readonly lobbiesChanged = new LobbiesChangedBatcher((frame) => {
        forgetLobbyLists();
        this.broadcast(frame, null);
    });

    constructor() {
        setLobbiesChangedSink(() => this.lobbiesChanged.note());
    }

    /**
     * Tell EVERY launcher that a match was stored or its result or rating changed, so the pages
     * built from the community's matches refresh now instead of on their next minute — or, for
     * most of them, the next time the player switched tabs. Batched (see MatchesChangedBatcher),
     * best-effort, never throws.
     */
    announceMatchesChanged(matchId: string, userIds: readonly string[]): void {
        try { this.matchesChanged.add(matchId, userIds); }
        catch { /* never break a report on an announcement */ }
    }

    /**
     * Tell the players of one match that it ended up rated after all.
     *
     * <p>Directed at the two participants rather than broadcast: it is nobody else's
     * business, and the payload carries their rating change. It rides THIS socket and not
     * the room's because by the time a correction exists the room has been closed for
     * minutes — there is nowhere else for it to land, which is exactly why the match used
     * to be corrected in silence and only discovered by someone who happened to open their
     * History.</p>
     *
     * <p>Best-effort, like every other announcement here: a player who is offline simply
     * sees it in their History instead. Never awaited, never allowed to throw.</p>
     */
    announceMatchRated(notice: {
        matchId: string;
        lobbyId: string;
        modId: string;
        mapName: string | null;
        perUser: ReadonlyMap<string, {
            result: number; before: number | null; after: number | null;
            /** Per-player extras: rd_before/after, placement_played/required/completed, entered_rank. */
            extra?: Record<string, unknown>;
        }>;
        /** Set when the announcement is that the match STOPPED counting — a verified crash
         *  voided it. The launcher then says so instead of painting a result. */
        unratedReason?: string | null;
        /** Fields every recipient gets: elo_factor, farm_streak, rating_mode, tournament. */
        extra?: Record<string, unknown>;
    }): void {
        try {
            for (const [ws, attached] of this.attached) {
                const mine = notice.perUser.get(attached.userId);
                if (!mine) continue;
                this.send(ws, {
                    // The extras first, so the fields every launcher already reads can never be
                    // overwritten by one of them.
                    ...(notice.extra ?? {}),
                    ...(mine.extra ?? {}),
                    type: 'match_rated',
                    match_id: notice.matchId,
                    lobby_id: notice.lobbyId,
                    mod_id: notice.modId,
                    map_name: notice.mapName,
                    result: mine.result,
                    rating_before: mine.before,
                    rating_after: mine.after,
                    unrated_reason: notice.unratedReason ?? null,
                });
            }
        } catch { /* a correction that cannot be announced is still a correction */ }
    }

    /**
     * Tell the people in a tournament match that something moved.
     *
     * <p>Directed at a named set of users rather than broadcast, like
     * {@link announceMatchRated} beside it: a bracket is public but a "your match is
     * ready" is not everybody's business, and broadcasting it to two hundred sockets to
     * reach four people is the kind of thing that makes a 1 GB box unhappy.</p>
     *
     * <p>It rides THIS socket and not the room's for the same reason the rating
     * correction does: by the time a bracket advances the room has been closed for
     * minutes, so there is nowhere else for it to land.</p>
     *
     * <p>Best-effort. Somebody offline simply sees the change when they next open the
     * tab — there is no notification table and deliberately so. Never awaited, never
     * allowed to throw.</p>
     */
    announceTournamentUpdate(notice: {
        kind: 'match_ready' | 'room_opened' | 'match_done' | 'match_replay'
            | 'entry_accepted' | 'entry_promoted';
        tournamentId: string;
        tournamentName: string;
        tournamentMatchId?: string | null;
        round?: number | null;
        roundsTotal?: number | null;
        lobbyId?: string | null;
        /**
         * Who to tell. Per user: whether they won, who they play (`match_ready`, `room_opened`) and
         * whether it was the rival who opened the room, and not somebody of their own team. Null
         * when it does not apply.
         */
        perUser: ReadonlyMap<string, {
            youWon: boolean | null;
            rival?: RivalNotice;
            openedByRival?: boolean;
        }>;
    }): void {
        try {
            for (const [ws, attached] of this.attached) {
                const mine = notice.perUser.get(attached.userId);
                if (!mine) continue;
                this.send(ws, {
                    type: 'tournament_update',
                    kind: notice.kind,
                    tournament_id: notice.tournamentId,
                    tournament_name: notice.tournamentName,
                    tournament_match_id: notice.tournamentMatchId ?? null,
                    round: notice.round ?? null,
                    rounds_total: notice.roundsTotal ?? null,
                    lobby_id: notice.lobbyId ?? null,
                    you_won: mine.youWon,
                    rival: mine.rival ?? null,
                    opened_by_rival: mine.openedByRival ?? null,
                });
            }
        } catch { /* a bracket that cannot be announced has still advanced */ }
    }

    /**
     * A tournament changed in a way there is nothing to say about (its organiser cancelled it): the
     * players' launchers read it again, in silence. A frame of its own, and not a new `kind` of the
     * one above: an installed launcher shows a card for any kind, and ignores a type it doesn't know.
     */
    announceTournamentChanged(tournamentId: string, userIds: readonly string[]): void {
        try {
            const them = new Set(userIds);
            for (const [ws, attached] of this.attached) {
                if (them.has(attached.userId)) this.send(ws, { type: 'tournament_changed', tournament_id: tournamentId });
            }
        } catch { /* they see it the next time they look */ }
    }

    /**
     * Deliver a team invitation to its target, if they happen to be connected.
     *
     * <p>Unlike the ROOM invite beside it, this is a convenience and not the delivery
     * mechanism: the invitation is a row in `team_invites` and is waiting in the tab
     * whether or not this ever reaches anybody. Inviting somebody who is offline is the
     * normal case for a team, which is exactly why the row exists.</p>
     */
    announceTeamInvite(notice: {
        inviteId: string;
        teamId: string;
        teamName: string;
        fromUserId: string;
        toUserId: string;
    }): void {
        try {
            for (const [ws, attached] of this.attached) {
                if (attached.userId !== notice.toUserId) continue;
                this.send(ws, {
                    type: 'team_invite',
                    invite_id: notice.inviteId,
                    team_id: notice.teamId,
                    team_name: notice.teamName,
                    from_user_id: notice.fromUserId,
                });
            }
        } catch { /* the row is the invitation; this was only the doorbell */ }
    }

    private async handleHello(
        ws: WebSocket,
        ctx: AppContext,
        frame: { type: string } & Record<string, unknown>,
    ): Promise<void> {
        const token = typeof frame.token === 'string' ? frame.token : null;
        if (!token) {
            this.sendError(ws, 'unauthenticated', 'hello frame needs a token');
            ws.close(4001, 'unauthenticated');
            return;
        }

        const payload = await verifyJwt(token, ctx.config.jwtSigningKey);
        if (!payload) {
            this.sendError(ws, 'invalid_token', 'JWT invalid');
            ws.close(4003, 'invalid_token');
            return;
        }
        const userId = payload.sub;
        const login = payload.du ?? '';

        // A valid token is not the same as a welcome one: the JWT lives seven days and says
        // nothing about a ban applied since it was issued.
        if (await isBanned(ctx, userId)) {
            this.sendError(ws, 'user_banned', 'This account is banned from multiplayer.');
            ws.close(4009, 'banned');
            return;
        }

        // The JWT carries no avatar, so do ONE cheap indexed read here (per
        // connection, not per message) to show real Discord avatars in chat.
        // Cosmetic — a DB hiccup mustn't block joining the chat.
        //
        // The same read says whether he appears offline. A failed read hides him: shown by
        // mistake breaks what he asked for, hidden by mistake lasts until his next reconnect.
        let avatarUrl: string | null = null;
        let appearOffline = true;
        try {
            const u = await ctx.db.prepare(
                `SELECT avatar_url, appear_offline FROM users WHERE id = ?`,
            ).bind(userId).first<{ avatar_url: string | null; appear_offline: number }>();
            avatarUrl = u?.avatar_url ?? null;
            appearOffline = u?.appear_offline === 1;
        } catch { /* leave null → client falls back to the monogram */ }

        // The authors he blocked, for the history below. Best-effort like the avatar.
        let blockedAuthors = new Set<string>();
        try { blockedAuthors = await this.blockedBy(ctx, userId); } catch { /* none known */ }

        // One socket per user: drop any previous socket this user holds so
        // they can't multiply connections or double-count presence. Done
        // BEFORE the capacity check so a reconnect (which frees the old
        // slot) never bounces off a full room.
        for (const [otherWs, other] of this.attached) {
            if (other.userId === userId && otherWs !== ws) {
                try { otherWs.close(4007, 'replaced'); } catch { /* already closing */ }
                this.attached.delete(otherWs);
            }
        }

        // Capacity cap — refuse a genuinely new user past the budget.
        if (this.attached.size >= ctx.config.globalChatMaxConnections) {
            this.sendError(ws, 'global_full', 'Global chat is at capacity');
            ws.close(4008, 'global_full');
            return;
        }

        const now = Date.now();
        this.attached.set(ws, {
            userId,
            login,
            avatarUrl,
            lastFrameAt: now,
            chatWindowStart: now,
            chatWindowCount: 0,
            lastChatAt: 0,
            strikes: 0,
            strikeWindowStart: now,
            inviteWindowStart: now,
            inviteCount: 0,
            features: new Set(
                Array.isArray(frame.features)
                    ? (frame.features as unknown[]).filter((x): x is string => typeof x === 'string').slice(0, 32)
                    : [],
            ),
            appearOffline,
        });

        // Hand the joiner the recent history + current presence in one
        // frame, then tell everyone the count ticked up. A line by somebody he blocked does not
        // mention him here either, as it did not when it was said (handleChat).
        const { onlineUsers, authors } = await this.playersAndAuthors();
        this.send(ws, {
            type: 'global_state',
            history: this.chatRing.map((l) => (blockedAuthors.has(l.userId) ? withoutMention(l, userId) : l)),
            online: this.onlineCount,
            onlineUsers,
            // Whoever wrote and left: his badge, which the launcher used to find in the list above
            // and only there. Absent when it could not be read; an older launcher ignores it.
            ...(authors ? { authors } : {}),
            // This server takes `reply_to`: a launcher that does not see it draws no "Reply".
            chat_reply: true,
        });
        await this.broadcastPresence();
        // A search survives a reconnect: tell him he is still queued, and who else is.
        try {
            this.matchmaker?.socketBack(userId);
            if (this.matchmaker && this.speaksMatchmaking(userId)) {
                this.send(ws, { type: 'mm_searchers_changed', searchers: this.matchmaker.searchers() });
            }
        } catch { /* never break a hello */ }
    }

    private async handleChat(
        ws: WebSocket,
        ctx: AppContext,
        attached: AttachedSocket,
        frame: { type: string } & Record<string, unknown>,
    ): Promise<void> {
        const now = Date.now();

        // Auto-timeout: while muted, every message is dropped with the
        // remaining seconds. Keyed by USER id so a reconnect can't shed it.
        // No new strike here — already punished.
        const mutedUntil = this.mutedUntilByUser.get(attached.userId) ?? 0;
        if (mutedUntil > now) {
            const secs = Math.ceil((mutedUntil - now) / 1000);
            this.sendError(ws, 'chat_muted', `Muted ${secs}s`);
            return;
        }
        if (mutedUntil !== 0) this.mutedUntilByUser.delete(attached.userId);   // expired — prune

        const body = typeof frame.body === 'string' ? frame.body.trim() : '';
        if (!body) return;
        if (body.length > MAX_CHAT_LEN) {
            this.sendError(ws, 'chat_too_long', `Max ${MAX_CHAT_LEN} chars per message`);
            return;
        }

        // Slow mode: enforce a minimum gap between messages. A violation is
        // a strike (and drops the message) but is NOT counted toward the
        // per-minute cap below — we bail before incrementing it.
        if (now - attached.lastChatAt < ctx.config.globalChatMinIntervalMs) {
            this.registerViolation(ws, ctx, attached, now, 'chat_slow_mode', 'Slow down between messages');
            return;
        }

        // Per-minute cap (sliding window).
        if (now - attached.chatWindowStart > 60_000) {
            attached.chatWindowStart = now;
            attached.chatWindowCount = 0;
        }
        attached.chatWindowCount += 1;
        if (attached.chatWindowCount > ctx.config.globalChatMsgsPerMin) {
            this.registerViolation(ws, ctx, attached, now, 'chat_rate_limited', 'Too many messages — slow down');
            return;
        }

        attached.lastChatAt = now;
        const line: ChatLine = {
            id: randomUUID(),
            userId: attached.userId,
            login: attached.login,
            avatarUrl: attached.avatarUrl,
            body,
            at: now,
        };
        const mentions = validMentions(frame.mentions, body, (id) => this.loginOf(id));
        // Answering somebody tells him as naming him does, and an older launcher, which draws no
        // quote, still marks the line. Below, a block silences both alike.
        const reply = replyIn(this.chatRing, frame.reply_to);
        if (reply) {
            line.reply = reply;
            if (reply.userId !== attached.userId && !mentions.includes(reply.userId)) mentions.unshift(reply.userId);
        }
        if (mentions.length > 0) line.mentions = mentions;

        // Whoever was mentioned but blocked the author gets the line without his own mention, so
        // no notice rings for it; everybody else, the author included, gets it whole, so the
        // author cannot see the block either. A failed read drops every mention: a missing
        // highlight is a smaller fault than ringing for somebody who asked not to hear him.
        const quiet = new Map<string, object>();
        if (mentions.length > 0) {
            try {
                const ids = mentions.map(() => '?').join(', ');
                const blockers = (await ctx.db.prepare(
                    `SELECT blocker_id FROM user_blocks WHERE blocked_id = ? AND blocker_id IN (${ids})`,
                ).bind(attached.userId, ...mentions).all<{ blocker_id: string }>()).results;
                for (const b of blockers) quiet.set(b.blocker_id, { type: 'chat', line: withoutMention(line, b.blocker_id) });
            } catch {
                delete line.mentions;
            }
        }

        // Somebody appearing offline is in nobody's list, so the line itself says what badge he
        // wears. Never with a room or a status: writing shows he is here, and no more than that.
        let author: { author?: DescribedPlayer } = {};
        if (attached.appearOffline) {
            const about = await this.describe([attached]);
            if (about.known && about.players[0]) author = { author: about.players[0] };
            for (const [id, frame] of quiet) quiet.set(id, { ...frame, ...author });
        }

        this.chatRing.push(line);
        const max = ctx.config.globalChatHistory;
        while (this.chatRing.length > max) this.chatRing.shift();
        this.broadcast({ type: 'chat', line, ...author }, null, quiet);
    }

    /** Ids of the players `userId` blocked: their lines never mention him (handleHello). */
    private async blockedBy(ctx: AppContext, userId: string): Promise<Set<string>> {
        const rows = (await ctx.db.prepare(`SELECT blocked_id FROM user_blocks WHERE blocker_id = ?`)
            .bind(userId).all<{ blocked_id: string }>()).results;
        return new Set(rows.map((r) => r.blocked_id));
    }

    /**
     * The name of somebody who is here or wrote lately; nobody else can be mentioned. Somebody
     * appearing offline counts as away, or a mention that sticks would say he is here.
     */
    private loginOf(userId: string): string | undefined {
        for (const a of this.attached.values()) if (a.userId === userId && !a.appearOffline) return a.login;
        return this.chatRing.find((l) => l.userId === userId)?.login;
    }

    /** Whether this player is timed out for spamming. Private messages ask it too. */
    isMuted(userId: string): boolean {
        return (this.mutedUntilByUser.get(userId) ?? 0) > Date.now();
    }

    /**
     * Count an anti-spam violation (slow-mode or per-minute trip). Strikes
     * accumulate inside a rolling minute; cross <c>globalChatTimeoutStrikes</c>
     * and the user is auto-muted for <c>globalChatTimeoutMs</c>. Otherwise we
     * just surface the specific reason so the client can show a hint.
     */
    private registerViolation(
        ws: WebSocket,
        ctx: AppContext,
        attached: AttachedSocket,
        now: number,
        code: string,
        message: string,
    ): void {
        if (now - attached.strikeWindowStart > 60_000) {
            attached.strikeWindowStart = now;
            attached.strikes = 0;
        }
        attached.strikes += 1;
        if (attached.strikes >= ctx.config.globalChatTimeoutStrikes) {
            this.mutedUntilByUser.set(attached.userId, now + ctx.config.globalChatTimeoutMs);
            attached.strikes = 0;
            const secs = Math.ceil(ctx.config.globalChatTimeoutMs / 1000);
            this.sendError(ws, 'chat_timeout', `Muted ${secs}s for spamming`);
        } else {
            this.sendError(ws, code, message);
        }
    }

    // ---------- broadcast / send helpers --------------------------

    private async broadcastPresence(): Promise<void> {
        const onlineUsers = await this.onlineUsers();
        this.broadcast({ type: 'presence', online: this.onlineCount, onlineUsers }, null);
    }

    /**
     * Rebroadcast presence (which now carries each player's live room status)
     * to everyone. The lobby paths call this whenever a room's membership or
     * status changes, so the launcher's players panel updates live. Debounced
     * (~1.5s) so a burst of lobby events is ONE rebroadcast, and best-effort
     * (never throws into the lobby flow).
     */
    refreshPlayers(): void {
        if (this.playersRefreshTimer) return;
        this.playersRefreshTimer = setTimeout(() => {
            this.playersRefreshTimer = null;
            void this.broadcastPresence().catch(() => { /* swallow */ });
        }, 1500);
    }

    /**
     * The connected users' public identities PLUS each one's live room status,
     * for the client's players panel. `login`/`avatarUrl` come from the cached
     * `attached` entries (no per-user DB read); the status comes from ONE bounded
     * query over active lobbies (≤ maxActiveGames × lobbyMaxPlayers rows, on the
     * indexed `lobby_members(user_id)` + `lobbies` PK). `in_game` → in a match,
     * `open`/`locked` → in a room/waiting, absent → `idle` (in the launcher).
     * Sent ALONGSIDE the `online` count so old clients that read only the count
     * still work; an old client also just ignores the `status` field.
     */
    private async onlineUsers(): Promise<OnlinePlayer[]> {
        const shown = this.visible();
        return this.placed(shown, (await this.describe(shown)).players);
    }

    /**
     * What a joiner is handed: the same list, plus who wrote the chat's history and is not in it.
     * ONE read for both, so a busy chat costs no query per author.
     */
    private async playersAndAuthors(): Promise<{ onlineUsers: OnlinePlayer[]; authors?: DescribedPlayer[] }> {
        const shown = this.visible();
        const absent = await this.absentAuthors(new Set(shown.map((a) => a.userId)));
        const about = await this.describe([...shown, ...absent]);
        return {
            onlineUsers: await this.placed(shown, about.players.slice(0, shown.length)),
            // Present and empty is an answer ("nobody is missing"); a failed read is not one.
            ...(about.known ? { authors: about.players.slice(shown.length) } : {}),
        };
    }

    /** Each author of the history who is not in the list, once, by the name he has now. */
    private async absentAuthors(listed: ReadonlySet<string>): Promise<PlayerIdentity[]> {
        const ids = [...new Set(this.chatRing.map((l) => l.userId))].filter((id) => !listed.has(id));
        if (!this.ctx || ids.length === 0) return [];
        try {
            const marks = ids.map(() => '?').join(', ');
            const rows = await this.ctx.db.prepare(
                `SELECT id, discord_username, avatar_url FROM users WHERE id IN (${marks})`,
            ).bind(...ids).all<{ id: string; discord_username: string; avatar_url: string | null }>();
            return (rows.results ?? []).map((r) => ({ userId: r.id, login: r.discord_username, avatarUrl: r.avatar_url }));
        } catch {
            return [];
        }
    }

    /** The described players with their status and room added, in the order they came. */
    private async placed(shown: readonly AttachedSocket[], players: DescribedPlayer[]): Promise<OnlinePlayer[]> {
        if (shown.length === 0) return [];
        const statusByUser = new Map<string, string>();
        // The room each player is in, so a friend can follow him there. Never a tournament
        // room's: a private tournament's room is nobody else's business, and no tournament room
        // lets a stranger in anyway.
        const lobbyByUser = new Map<string, string>();
        try {
            if (this.ctx) {
                const rows = await this.ctx.db
                    .prepare(
                        `SELECT lm.user_id AS userId, l.status AS status, l.id AS lobbyId,
                                l.tournament_match_id AS tournamentMatchId
                         FROM lobby_members lm JOIN lobbies l ON l.id = lm.lobby_id
                         WHERE l.status IN ('open','locked','in_game')`,
                    )
                    .bind()
                    .all<{ userId: string; status: string; lobbyId: string; tournamentMatchId: string | null }>();
                for (const r of rows.results) {
                    statusByUser.set(r.userId, r.status === 'in_game' ? 'in_game' : 'in_room');
                    if (r.tournamentMatchId) lobbyByUser.delete(r.userId);
                    else lobbyByUser.set(r.userId, r.lobbyId);
                }
            }
        } catch {
            // Best-effort: on a query failure everyone falls back to 'idle'
            // (still listed, just uncategorised).
        }
        return players.map((p) => ({
            ...p,
            status: statusByUser.get(p.userId) ?? 'idle',
            // Omitted, not null, outside a room or in a tournament room. Additive.
            lobbyId: lobbyByUser.get(p.userId),
        }));
    }

    /**
     * Rating, place and badge of these players, in the order given: everything about them that
     * does not depend on being connected. A constant number of queries for the whole group.
     * `known` is false when the ratings could not be read, which leaves every number null.
     */
    private async describe(people: readonly PlayerIdentity[]): Promise<{ players: DescribedPlayer[]; known: boolean }> {
        const ratingByUser = new Map<string, number>();
        // Ratings for whoever is connected. Queried here rather than cached on the
        // socket at connect time so it cannot go stale after a match — and this runs
        // only when somebody joins or leaves, never on a timer, so it is not a hot path.
        //
        // `ratingsKnown` is the whole point of this being best-effort rather than fatal,
        // and it is what keeps the two cases apart. A user MISSING from the map once the
        // query succeeded has no rating row, and that means unrated, which is the starting
        // rating — so it is filled in. A query that THREW tells us nothing about anyone,
        // so everybody stays null and the panel simply shows no number. Collapsing the two
        // would either hide every rating (what happened after the reset) or invent one for
        // a player we failed to look up.
        let ratingsKnown = false;
        const rdByUser = new Map<string, number>();
        // The TEAM ladder's pair (design handoff 51): the panel's number follows the badge it
        // draws, so a player showing the team badge shows the team rating. Same query, both
        // modes, keyed apart.
        const ratingTeamByUser = new Map<string, number>();
        const rdTeamByUser = new Map<string, number>();
        // Rated matches on each ladder, so the launcher can write "in placement 3/10" where a
        // placing player's number used to be, and tell a never-played 1500 from an earned one.
        const gamesByUser = new Map<string, number>();
        const gamesTeamByUser = new Map<string, number>();
        try {
            const ids = [...new Set(people.map((a) => a.userId))];
            if (this.ctx && ids.length > 0) {
                // Through the same helper the engine reads, the deviation grown to now. Every id
                // comes back, the defaults standing for "unrated".
                const [solo, team] = await Promise.all([
                    effectiveRatings(this.ctx.db, ids, 'default'),
                    effectiveRatings(this.ctx.db, ids, 'team'),
                ]);
                for (const [id, r] of solo) {
                    ratingByUser.set(id, r.rating);
                    // The deviation goes with the rating, and without it the number is
                    // ambiguous: the client could not tell a 1500 nobody has played for from
                    // one somebody landed on, so the panel showed both the same.
                    rdByUser.set(id, r.rd);
                    gamesByUser.set(id, r.games_played);
                }
                for (const [id, r] of team) {
                    ratingTeamByUser.set(id, r.rating);
                    rdTeamByUser.set(id, r.rd);
                    gamesTeamByUser.set(id, r.games_played);
                }
                // Set only here: without a ctx no query ran at all, and an empty
                // roster has nobody to report either way.
                ratingsKnown = true;
            }
        } catch {
            // See above.
        }

        // Each player's place on the 1v1 ladder, for the rank badge in the launcher's players
        // panel: ONE query for everybody asked about, through the same helper the rooms list and
        // the room use, so the three surfaces cannot disagree about who is 3rd. 0 = not on the
        // ladder (the Discovery badge); a user missing from the map — the helper failed — is
        // sent WITHOUT the field, which the launcher reads as "unknown" and draws no badge.
        const askedIds = people.map((a) => a.userId);
        const ranks = this.ctx
            ? await ladderRanks(this.ctx, askedIds, 'default')
            : new Map<string, number>();
        // The team ladder and the badge preference, for the badge each player CHOSE (design
        // handoff 51b-51c). Read here rather than cached on the socket for the reason the
        // ratings are: a preference changed mid-session must show on the next broadcast, and
        // POST /me/badge-mode calls refreshPlayers() to cause one.
        const teamRanks = this.ctx
            ? await ladderRanks(this.ctx, askedIds, 'team')
            : new Map<string, number>();
        const modes = this.ctx
            ? await badgeModes(this.ctx, askedIds)
            : new Map<string, BadgeMode>();

        const out: DescribedPlayer[] = [];
        for (const a of people) {
            // A player still being PLACED is listed without that ladder's number: presence is ONE
            // payload for everybody, so it goes to nobody, and his own launcher takes it from his
            // standing (src/elo/placementPrivacy.ts). The progress beside it stays.
            out.push(presenceFor({
                userId: a.userId,
                login: a.login,
                avatarUrl: a.avatarUrl,
                rating: ratingsKnown ? (ratingByUser.get(a.userId) ?? DEFAULT_RATING) : null,
                // Same null rule as the rating: a query that threw says nothing about anyone,
                // and no row means unrated, which is exactly what the default deviation means.
                rd: ratingsKnown ? (rdByUser.get(a.userId) ?? DEFAULT_RD) : null,
                ladderRank: ranks.get(a.userId),
                ratingTeam: ratingsKnown ? (ratingTeamByUser.get(a.userId) ?? DEFAULT_RATING) : null,
                rdTeam: ratingsKnown ? (rdTeamByUser.get(a.userId) ?? DEFAULT_RD) : null,
                ladderRankTeam: teamRanks.get(a.userId),
                badgeMode: modes.get(a.userId),
                gamesPlayed: ratingsKnown ? (gamesByUser.get(a.userId) ?? 0) : undefined,
                gamesPlayedTeam: ratingsKnown ? (gamesTeamByUser.get(a.userId) ?? 0) : undefined,
                inPlacement: ratingsKnown
                    ? isInPlacement(gamesByUser.get(a.userId) ?? 0, 'default') : undefined,
                inPlacementTeam: ratingsKnown
                    ? isInPlacement(gamesTeamByUser.get(a.userId) ?? 0, 'team') : undefined,
            }));
        }
        return { players: out, known: ratingsKnown };
    }

    /** `instead` gives some users their own copy of the frame (userId → frame), for the
     *  mentions a block must silence (handleChat). */
    private broadcast(frame: object, exclude: WebSocket | null, instead?: ReadonlyMap<string, object>): void {
        const payload = JSON.stringify(frame);
        const now = Date.now();
        for (const [ws, attached] of this.attached) {
            if (ws === exclude) continue;
            if (ws.readyState !== 1 /* OPEN */) continue;
            const own = instead?.get(attached.userId);
            try { ws.send(own ? JSON.stringify(own) : payload); }
            catch { this.attached.delete(ws); }
            // Idle kick: the launcher pings every 30 s, so anything quiet
            // for 90 s+ is a dead socket the OS hasn't reaped yet.
            if (now - attached.lastFrameAt > IDLE_KICK_AFTER_MS) {
                try { ws.close(4005, 'idle'); } catch { /* already closing */ }
                this.attached.delete(ws);
            }
        }
    }

    private send(ws: WebSocket, frame: object): void {
        try { ws.send(JSON.stringify(frame)); }
        catch { /* socket dying */ }
    }

    private sendError(ws: WebSocket, code: string, message: string): void {
        this.send(ws, { type: 'error', code, message });
    }
}
