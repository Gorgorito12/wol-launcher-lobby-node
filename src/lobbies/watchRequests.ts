/**
 * Going from playing to observing and back inside an open room (design 172), and asking the host for
 * a seat to observe when there is none: why it is refused, and which questions are waiting.
 *
 * Whoever wanted the other role had to leave the room and come back in, if the room still had a seat
 * of that kind, and a room opened without one could only be closed and opened again. Now a free seat
 * is taken at once, and with none the host is asked to open one, which is one seat more in the room:
 * those for playing are not touched, so the room is still the same kind.
 *
 * One question per person, and the host may have several waiting, which is why it is not the swap's
 * board: there one question takes both. It lasts {@link WATCH_TTL_MS}, and after a "no" the same
 * person waits {@link WATCH_RETRY_MS}.
 *
 * Pure, like swapRequests.ts: no socket, no clock, no timer. In memory only.
 */
import { MAX_SPECTATOR_SLOTS } from './create';

export const WATCH_TTL_MS = 30_000;
export const WATCH_RETRY_MS = 30_000;

export type RoomRole = 'player' | 'spectator';

export function parseRole(raw: unknown): RoomRole | null {
    return raw === 'player' || raw === 'spectator' ? raw : null;
}

/** The room as its rows say, which is what the join counts too. */
export interface RoleRoom {
    /** A tournament's or the quick match's: nobody in it chose its shape. */
    fixed: boolean;
    inGame: boolean;
    maxPlayers: number;
    watchSeats: number;
    watching: number;
    playing: number;
}

export type RoleRefusal =
    'bad_role' | 'room_fixed' | 'game_in_progress' | 'host_plays' | 'no_watch_seat' | 'no_play_seat' | 'team_full';

/** Why this person may not take this role now, or null. Checked in this order. */
export function roleRefusal(role: RoomRole | null, isHost: boolean, room: RoleRoom, teamFull: boolean): RoleRefusal | null {
    if (role === null) return 'bad_role';
    if (room.fixed) return 'room_fixed';
    if (room.inGame) return 'game_in_progress';
    if (role === 'spectator') {
        // Slot 1 of the game is the host's, who starts the match and reports it.
        if (isHost) return 'host_plays';
        return room.watching >= room.watchSeats ? 'no_watch_seat' : null;
    }
    if (room.playing >= room.maxPlayers - room.watchSeats) return 'no_play_seat';
    return teamFull ? 'team_full' : null;
}

export type WatchRefusal =
    | { code: Exclude<RoleRefusal, 'bad_role' | 'no_watch_seat' | 'no_play_seat' | 'team_full'> }
    /** There is one: it is taken with `set_role`, without asking anybody. */
    | { code: 'watch_seat_free' }
    | { code: 'watch_full' }
    | { code: 'room_full_size' }
    /** Somebody inside could not follow the room's seats. */
    | { code: 'members_need_update'; user_ids: string[] }
    /** The host's launcher is older than the question and could never answer it. */
    | { code: 'watch_needs_update' }
    | { code: 'watch_wait'; retry_after: number };

/** Why one more seat to observe cannot be opened, or null. */
export function openSeatRefusal(
    room: RoleRoom, lobbyMaxPlayers: number, notUpdated: readonly string[],
): WatchRefusal | null {
    if (room.watchSeats >= MAX_SPECTATOR_SLOTS) return { code: 'watch_full' };
    if (room.maxPlayers + 1 > lobbyMaxPlayers) return { code: 'room_full_size' };
    return notUpdated.length > 0 ? { code: 'members_need_update', user_ids: [...notUpdated] } : null;
}

export interface WatchRequest {
    readonly from: string;
    /** Who was asked: the host may be another by the time it ends. */
    readonly host: string;
}

export class WatchBoard {
    private waiting: WatchRequest[] = [];
    /** Who was told no → the moment they may ask again. */
    private readonly refused = new Map<string, number>();

    /** Seconds until this person may ask again; 0 when they may. */
    waitFor(from: string, now: number): number {
        const until = this.refused.get(from) ?? 0;
        return until > now ? Math.ceil((until - now) / 1000) : 0;
    }

    ask(from: string, host: string): WatchRequest {
        const request = { from, host };
        this.waiting.push(request);
        return request;
    }

    find(from: string): WatchRequest | undefined {
        return this.waiting.find((r) => r.from === from);
    }

    /** End one request. False when it had already ended, as SwapBoard.take. */
    take(request: WatchRequest): boolean {
        const at = this.waiting.indexOf(request);
        if (at < 0) return false;
        this.waiting.splice(at, 1);
        return true;
    }

    /** Remember a "no", and forget the ones that no longer matter. */
    noteRefusal(request: WatchRequest, now: number): void {
        for (const [id, until] of this.refused) if (until <= now) this.refused.delete(id);
        this.refused.set(request.from, now + WATCH_RETRY_MS);
    }

    /** End this person's request, or every one with null. Returns what ended. */
    drop(from: string | null): WatchRequest[] {
        const gone = this.waiting.filter((r) => from === null || r.from === from);
        this.waiting = this.waiting.filter((r) => !gone.includes(r));
        return gone;
    }
}
