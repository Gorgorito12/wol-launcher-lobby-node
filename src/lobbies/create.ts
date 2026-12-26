/**
 * Creating a room, extracted from `POST /lobbies` so more than one caller can do it.
 *
 * ---------------------------------------------------------------------------
 * Why this moved out of the route
 * ---------------------------------------------------------------------------
 * A tournament match is played in an ordinary competitive room. The alternative to this
 * extraction was a second creation path in the tournaments route, and a second path is
 * how the two come to disagree: this one force-closes the host's previous room, checks
 * the server-wide budget, clamps `competitive` against the ranked-mod list (every mod
 * unless RANKED_MOD_IDS narrows it) AND the 2/4/6 size rule, pre-creates the in-memory room so the host's socket doesn't race, and
 * announces to two different channels. Any of those quietly missing from a tournament
 * room would be a bug nobody sees until a real match.
 *
 * `grep "INSERT INTO lobbies"` over `src/` returns exactly one hit — the one below. That
 * is the property worth keeping, and it is the whole point of this file.
 *
 * ---------------------------------------------------------------------------
 * What it must never import
 * ---------------------------------------------------------------------------
 * Nothing from `src/tournaments/*`. The tournament binding arrives as a plain
 * `tournamentMatchId` parameter and this file never looks a bracket up, which is what
 * keeps `tournaments/rest.ts → create.ts` from becoming a cycle. Same rule the
 * `attachGlobalChat` shim in LobbyRoom.ts exists for.
 *
 * `discordAnnounce` is safe to import (from this directory it imports only `gameRules`,
 * itself a leaf), and the room registry and global chat arrive through `ctx` rather than as
 * value imports, so there is no runtime edge to `LobbyRoom.ts` or `GlobalChatRoom.ts`.
 */
import { resolveGameRules } from './gameRules';
import { Errors, HttpError } from '../lib/errors';
import { shortId, sha256Hex } from '../lib/ids';
import { announceLobbyCreated, finalizeRoom } from './discordAnnounce';
import { noteLobbiesChanged } from '../global/lobbiesChanged';
import { isRankedMod } from '../elo/ratability';
import { announcementFor, resolveFriendsOnly } from './friendsOnly';
import { friendIds } from '../friends/store';
import type { AppContext } from '../context';

/**
 * PLAYING sizes that may be competitive.
 *
 * A competitive room's playing size is what names its format — 2 seats is 1v1, 4 is 2v2, 6
 * is 3v3 — so the launcher reads the format off it instead of sending one. That only holds
 * if no other size can be competitive, and enforcing it is this side's job: the client is
 * exactly what an attacker controls, and a competitive room of 8 would leave a match
 * whose format nothing can name.
 *
 * "Playing" is `max_players - spectator_slots`, because an observer sits in a real map slot
 * and is counted by `max_players` like anyone else. Before that subtraction a 2v2 with one
 * observer was five seats, matched nothing here, and was quietly downgraded to casual — the
 * game was played and the result did not score.
 */
const COMPETITIVE_SIZES = [2, 4, 6];

/**
 * The most seats a room may hand to people who are not playing.
 *
 * Two, which covers a caster and a co-caster. It is a cap and not a policy: every observer
 * still costs a real map slot, so an unbounded count would let a client create a "6v6" that
 * is one player and eleven watchers, and the map script's format detection — which reads
 * team assignments off the first six slots — would place them as if they were playing.
 */
export const MAX_SPECTATOR_SLOTS = 2;

/**
 * How many of a room's seats actually go to watchers, given what the client asked for.
 *
 * Exported and pure so it can be pinned without a database: the rest of `createLobby` needs
 * a connection, a config and an authenticated user, and this arithmetic needs none of them
 * while being the part that can silently cost somebody a rated match.
 *
 * Clamped in three directions, and the third is the one that matters: the room must be left
 * with at least two people PLAYING. Without it a client could ask for two seats and two
 * observers and open a competitive room with nobody in it.
 *
 * `Number.isFinite` is checked FIRST because NaN passes through both `Math.max` and
 * `Math.min` unchanged — it would survive every clamp here and reach the database.
 */
export function resolveSpectatorSlots(asked: unknown, maxPlayers: number): number {
    const n = typeof asked === 'number' && Number.isFinite(asked) ? Math.floor(asked) : 0;
    return Math.max(0, Math.min(MAX_SPECTATOR_SLOTS, Math.min(n, maxPlayers - 2)));
}

/**
 * The seats a room's format is read off — everything that is not an observer.
 *
 * The launcher's `RoomFormats.PlayingSeats` is the same subtraction on the other side of the
 * wire, and they have to agree: this side decides whether a room may be competitive, that
 * side decides which format to show and which rules to enforce. Disagreeing by one would
 * mean a room the server rated and the launcher could not name.
 */
export function playingSeatsOf(maxPlayers: number, spectatorSlots: number): number {
    return maxPlayers - (spectatorSlots > 0 ? spectatorSlots : 0);
}

/** What decides a room's shape: the server's limits and the mod everybody entered with. */
export interface RoomShapeLimits {
    lobbyMaxPlayers: number;
    rankedModIds: readonly string[];
    modId: string;
    /** Bound to a bracket slot or to a quick match (gameRules.ts). */
    bound: boolean;
}

/** A room's shape as asked for. Every field is a request; anything malformed counts as not sent. */
export interface RoomShapeAsk {
    maxPlayers?: unknown;
    spectatorSlots?: unknown;
    competitive?: unknown;
    gameRules?: unknown;
}

/** A room's shape as the server grants it. */
export interface RoomShape {
    maxPlayers: number;
    spectatorSlots: number;
    playingSeats: number;
    competitive: boolean;
    gameRules: number;
}

/**
 * The shape a room gets, given what was asked: the ONE rule, used by the room that is being
 * created and by the one the host changes while it is open (`room_settings`, design 162). The
 * reason there is one is the header of this file: two copies is how they come to disagree, and
 * here the disagreement would be a room that counts for the ladder with a shape nothing can rate.
 *
 * Competitive is a PROMISE — only this room's matches score, and the launcher holds the player to
 * it (confirming Record Game, refusing to let the host leave before the result is in). Every mod
 * shares the ladder unless the operator narrowed RANKED_MOD_IDS, and a mod outside that list
 * cannot keep the promise, so the room is casual instead of refused. Both callers echo the
 * EFFECTIVE value, which is how the launcher explains the downgrade without holding a copy of the
 * ranked-mod list — that policy lives here and nowhere else.
 */
export function resolveRoomShape(asked: RoomShapeAsk, limits: RoomShapeLimits): RoomShape {
    const seats = typeof asked.maxPlayers === 'number' && Number.isFinite(asked.maxPlayers)
        ? Math.floor(asked.maxPlayers) : limits.lobbyMaxPlayers;
    const maxPlayers = Math.min(limits.lobbyMaxPlayers, Math.max(2, seats));
    const spectatorSlots = resolveSpectatorSlots(asked.spectatorSlots, maxPlayers);
    const playingSeats = playingSeatsOf(maxPlayers, spectatorSlots);
    const competitive = asked.competitive === true
        && isRankedMod(limits.rankedModIds, limits.modId)
        && COMPETITIVE_SIZES.includes(playingSeats);
    return {
        maxPlayers, spectatorSlots, playingSeats, competitive,
        gameRules: resolveGameRules(asked.gameRules, { competitive, bound: limits.bound }),
    };
}

/** An ordinary room's title limit — what `POST /lobbies` and a rename have always allowed. */
export const ORDINARY_TITLE_MAX = 80;

/** A room's title as it is stored, or null when it is too short. One rule for every path. */
export function cleanRoomTitle(raw: unknown, max: number = ORDINARY_TITLE_MAX): string | null {
    const title = String(raw ?? '').trim().slice(0, max);
    return title.length < 3 ? null : title;
}

export interface CreateLobbyInput {
    title: string;
    /**
     * The longest title this room may carry. Absent means the ordinary 80; only the
     * tournament route passes more, because its title is composed by the SERVER from the
     * tournament, the round and both entrants, and cutting it at 80 cut the second entrant's
     * name (src/tournaments/roomTitle.ts).
     */
    titleMax?: number;
    modId: string;
    modCombinedHash: string;
    maxPlayers?: number;
    /**
     * Seats reserved for watchers, INCLUDED in `maxPlayers` rather than added to it.
     *
     * A request, not a decision: clamped to at most MAX_SPECTATOR_SLOTS and to leaving at
     * least two people playing, then echoed back. Absent means 0, which is what every
     * existing client sends and what every existing room has.
     */
    spectatorSlots?: number;
    password?: string;
    /**
     * Only the host's friends and whoever the host invites may enter (./friendsOnly.ts). A
     * request: a bound room is never friends-only. Absent = open to everybody, which is what
     * every older launcher sends.
     */
    friendsOnly?: boolean;
    /** A request, not a decision. Clamped below; the result is echoed back. */
    askedCompetitive?: boolean;
    /**
     * The Game Rules the host's game opens with (gameRules.ts). A request: a competitive or
     * bound room is always Standard, and the effective value is echoed back. Absent = Standard,
     * which is what every older launcher sends.
     */
    gameRules?: unknown;
    /**
     * The bracket slot this room plays out, or null for an ordinary room.
     *
     * Only `POST /tournaments/:id/matches/:mid/lobby` passes this. It is written to the
     * row so `POST /matches` can read it off the LOBBY rather than off the report — the
     * same rule as `competitive`, and for the same reason: the client must not be able to
     * claim that whatever it just played was a tournament match.
     */
    tournamentMatchId?: string | null;
    /**
     * The quick-match proposal this room plays out, or null. Only the Matchmaker passes it
     * (src/matchmaking/store.ts). Like the tournament binding, it makes the join admit only
     * the matched players.
     */
    matchmakingMatchId?: string | null;
    /**
     * Whether to tell anybody. False for tournament rooms.
     *
     * It suppresses BOTH channels — the in-app `lobby_created` toast that every connected
     * launcher receives, and the Discord webhook. A round that opens eight rooms at once
     * would otherwise fire eight role-pinged embeds and eight toasts, which is the single
     * thing that would make raising MAX_ACTIVE_GAMES unpleasant rather than harmless.
     *
     * The room is still listed by `GET /lobbies` with its tournament chip; this is about
     * push, not visibility.
     */
    announce?: boolean;
}

/** Exactly the body `POST /lobbies` has always returned with its 201. */
export interface CreatedLobby {
    id: string;
    title: string;
    mod_id: string;
    mod_combined_hash: string;
    max_players: number;
    /**
     * How many of `max_players` are watching rather than playing. The EFFECTIVE value after
     * clamping, which is how the launcher learns that its request was cut down without
     * holding a copy of the rule.
     */
    spectator_slots: number;
    current_players: number;
    is_private: boolean;
    status: 'open';
    competitive: boolean;
    /** Null for an ordinary room. Additive: old launchers ignore it. */
    tournament_match_id: string | null;
    /** Null for an ordinary room. Additive: old launchers ignore it. */
    matchmaking: boolean;
    /** The EFFECTIVE Game Rules after clamping (gameRules.ts). Additive. */
    game_rules: number;
    /** Whether the room is for the host's friends, as STORED: the launcher's room says what the
     *  server decided rather than what it asked for. Additive. */
    friends_only: boolean;
}

export async function createLobby(
    ctx: AppContext,
    userId: string,
    input: CreateLobbyInput,
): Promise<CreatedLobby> {
    const cfg = ctx.config;

    if (!input.title || !input.modId || !input.modCombinedHash) {
        throw Errors.BadRequest('title, mod_id and mod_combined_hash are required');
    }
    const title = cleanRoomTitle(input.title, Math.max(3, input.titleMax ?? ORDINARY_TITLE_MAX));
    if (title === null) throw Errors.BadRequest('title too short');

    const tournamentMatchId = input.tournamentMatchId ?? null;
    const matchmakingMatchId = input.matchmakingMatchId ?? null;
    const bound = tournamentMatchId !== null || matchmakingMatchId !== null;
    const { maxPlayers, spectatorSlots, competitive, gameRules } = resolveRoomShape(
        {
            maxPlayers: input.maxPlayers, spectatorSlots: input.spectatorSlots,
            competitive: input.askedCompetitive, gameRules: input.gameRules,
        },
        { lobbyMaxPlayers: cfg.lobbyMaxPlayers, rankedModIds: cfg.rankedModIds, modId: input.modId, bound },
    );

    await closePreviousRooms(ctx, userId);

    const active = await ctx.db.prepare(
        `SELECT COUNT(*) AS n FROM lobbies WHERE status IN ('open','locked','in_game')`,
    ).bind().first<{ n: number }>();
    if ((active?.n ?? 0) >= cfg.maxActiveGames) {
        // Its own code (2026-11-18) so a launcher can say it in words; the message is unchanged,
        // so an older launcher prints what it always printed.
        throw new HttpError(409, 'server_full', 'Server full — max concurrent lobbies reached.',
            { max_active_games: cfg.maxActiveGames });
    }

    const lobbyId = shortId(8);
    const passwordHash = input.password ? await sha256Hex(input.password) : null;
    const isPrivate = passwordHash ? 1 : 0;
    const friendsOnly = resolveFriendsOnly(input.friendsOnly, { bound });

    await ctx.db.batch([
        ctx.db.prepare(
            // created_by is written once and never updated — that is the whole point of
            // it. host_user_id moves to whoever inherits the room, so it is the only
            // record of who actually opened it, which is what the Discord embed names.
            `INSERT INTO lobbies (id, host_user_id, created_by, title, mod_id, mod_combined_hash,
                                  max_players, current_players, is_private, password_hash,
                                  status, competitive, tournament_match_id, spectator_slots,
                                  matchmaking_match_id, game_rules, friends_only)
             VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 'open', ?, ?, ?, ?, ?, ?)`,
        ).bind(
            lobbyId, userId, userId, title, input.modId, input.modCombinedHash,
            maxPlayers, isPrivate, passwordHash, competitive ? 1 : 0, tournamentMatchId, spectatorSlots,
            matchmakingMatchId, gameRules, friendsOnly ? 1 : 0,
        ),
        ctx.db.prepare(
            `INSERT INTO lobby_members (lobby_id, user_id, role) VALUES (?, ?, 'player')`,
        ).bind(lobbyId, userId),
    ]);

    // Pre-create the in-memory room so the host's WS upgrade doesn't race against an
    // empty registry.
    ctx.rooms.getOrCreate(lobbyId, userId);

    // The creator is now "in a room" — refresh the global players panel.
    ctx.globalChat.refreshPlayers();

    // Announce the new room — both to the in-app global toast (every connected launcher)
    // and to Discord (only if a webhook is configured). BOTH skip private rooms, and both
    // skip rooms created with `announce: false`. A friends-only room is toasted to the
    // host's friends alone and never posted (see announcementFor). Best-effort: the Discord
    // one is never awaited so it can't add latency, and each swallows its own errors internally.
    // The launchers' room lists, private rooms included (the frame carries nothing).
    noteLobbiesChanged();

    const announcement = announcementFor({
        isPrivate: isPrivate === 1, friendsOnly, announce: input.announce !== false,
    });
    if (announcement.toast !== 'nobody') {
        const host = await ctx.db.prepare(
            `SELECT display_name, discord_username, avatar_url FROM users WHERE id = ?`,
        ).bind(userId).first<{
            display_name: string;
            discord_username: string;
            avatar_url: string | null;
        }>();
        const hostName = host?.display_name || host?.discord_username || 'Unknown';
        const hostAvatar = host?.avatar_url ?? null;

        // For a friends-only room, the host's friends. A failed read tells nobody rather than
        // everybody: the toast is a courtesy, the room is still in the list.
        let onlyTo: Set<string> | null | undefined = null;
        if (announcement.toast === 'friends') {
            try { onlyTo = new Set([...await friendIds(ctx.db, userId), userId]); }
            catch { onlyTo = undefined; }
        }
        if (onlyTo !== undefined) {
            ctx.globalChat.announceLobbyCreated({
                id: lobbyId, title, modId: input.modId, maxPlayers,
                hostUserId: userId, hostName, hostAvatar,
                competitive,
                gameRules,
                friendsOnly,
                onlyTo,
            });
        }

        if (announcement.discord && cfg.discordWebhookUrls.length > 0) {
            void announceLobbyCreated({
                id: lobbyId, title, modId: input.modId, maxPlayers,
                isPrivate: false, hostName, hostAvatar,
                competitive,
                gameRules,
            });
        }
    }

    return {
        id: lobbyId,
        title,
        mod_id: input.modId,
        mod_combined_hash: input.modCombinedHash,
        max_players: maxPlayers,
        spectator_slots: spectatorSlots,
        current_players: 1,
        is_private: isPrivate === 1,
        status: 'open',
        competitive,
        tournament_match_id: tournamentMatchId,
        matchmaking: matchmakingMatchId !== null,
        game_rules: gameRules,
        friends_only: friendsOnly,
    };
}

/**
 * Force-close whatever this user was hosting — "create new = implicit leave previous".
 *
 * Runs BEFORE the server-wide capacity check, and that order is load-bearing: a host
 * recreating a room must not have their own dying room counted against the budget.
 *
 * ---------------------------------------------------------------------------
 * The tournament exception
 * ---------------------------------------------------------------------------
 * This loop is unconditional and silent: it closes rooms that are mid-GAME and evicts
 * every member, with no error surfacing to anybody. That is tolerable for a casual room
 * whose host wandered off and clicked Create again. It is not tolerable for a tournament
 * match, where it would destroy a game two people are playing and leave the bracket
 * waiting for a result that can never arrive.
 *
 * So a room bound to a bracket slot that is STILL PENDING refuses instead, and the caller
 * gets a 409 naming it.
 *
 * **The `pending` half of that condition is what stops this becoming a permanent
 * lockout.** Once the bracket slot is decided the room is just a leftover and is closed
 * like any other. Without that, one stale binding would bar the player from creating any
 * room ever again — which is precisely the failure that stale `lobby_members` rows already
 * cause on the join path, and the reason `player:unstick` had to be invented.
 *
 * Protecting is not making immortal. Three other paths still close these rooms and none
 * of them changes: the startup orphan sweep, the close when no live socket remains, and
 * the automatic close when the match is reported.
 */
async function closePreviousRooms(ctx: AppContext, userId: string): Promise<void> {
    // Keys on host_user_id rather than created_by, so a room this user INHERITED through
    // host migration is closed too. That is deliberate and predates tournaments.
    const stale = await ctx.db.prepare(
        `SELECT l.id, l.title, l.tournament_match_id, tm.status AS tournament_match_status
           FROM lobbies l
           LEFT JOIN tournament_matches tm ON tm.id = l.tournament_match_id
          WHERE l.host_user_id = ? AND l.status IN ('open','locked','in_game')`,
    ).bind(userId).all<{
        id: string;
        title: string;
        tournament_match_id: string | null;
        tournament_match_status: string | null;
    }>();

    for (const row of stale.results ?? []) {
        if (row.tournament_match_id && row.tournament_match_status === 'pending') {
            // Names the room, because a 409 that only says "conflict" is indistinguishable
            // from being stuck. Leaving the room is the way out and the launcher has that
            // button already.
            throw Errors.Conflict(
                `You still have a tournament match room open ("${row.title}"). `
                + 'Finish or leave it before creating another room.',
            );
        }

        await ctx.db.batch([
            ctx.db.prepare(
                `UPDATE lobbies SET status='closed', closed_at=datetime('now') WHERE id = ?`,
            ).bind(row.id),
            ctx.db.prepare(
                `DELETE FROM lobby_members WHERE lobby_id = ?`,
            ).bind(row.id),
        ]);
        ctx.rooms.close(row.id);
        finalizeRoom(row.id);
    }
}
