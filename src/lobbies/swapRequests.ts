/**
 * Asking another player to swap teams (design 162): who may ask whom right now, and what is waiting.
 *
 * With both teams full nobody can move: the server answers `team_full` to everybody but the host.
 * So a player asks somebody on the other team, that one says yes or no, and the server moves both
 * at once. The host does not ask, since he may move anybody anyway.
 *
 * One request per person, whether he asked or was asked: two questions at once about where he will
 * sit cannot both be answered yes. It lasts {@link SWAP_TTL_MS}. After a "no" the same person waits
 * {@link SWAP_RETRY_MS} before asking the same one again, so a refusal is not the start of a siege.
 *
 * This file keeps the board and knows no socket, clock or timer: LobbyRoom starts the timer, sends
 * the frames, and tells the board what ended. In memory only; a request does not outlive its room.
 */

export const SWAP_TTL_MS = 30_000;
export const SWAP_RETRY_MS = 30_000;

export interface SwapRequest {
    readonly from: string;
    readonly to: string;
}

export type SwapAskRefusal =
    | { code: 'swap_busy' }
    /** He was just told no by this same person. */
    | { code: 'swap_wait'; retry_after: number }
    /** The other launcher is older than the question and could never answer it. */
    | { code: 'swap_needs_update' };

export class SwapBoard {
    private waiting: SwapRequest[] = [];
    /** "from to" → the moment he may ask that person again. */
    private readonly refused = new Map<string, number>();

    /** Why this request may not be made now, or null. */
    refusalFor(from: string, to: string, targetUnderstands: boolean, now: number): SwapAskRefusal | null {
        if (this.waiting.some((r) => involves(r, from) || involves(r, to))) return { code: 'swap_busy' };
        const until = this.refused.get(pair(from, to)) ?? 0;
        if (until > now) return { code: 'swap_wait', retry_after: Math.ceil((until - now) / 1000) };
        return targetUnderstands ? null : { code: 'swap_needs_update' };
    }

    ask(from: string, to: string): SwapRequest {
        const request = { from, to };
        this.waiting.push(request);
        return request;
    }

    find(from: string, to: string): SwapRequest | undefined {
        return this.waiting.find((r) => r.from === from && r.to === to);
    }

    askedBy(from: string): SwapRequest | undefined {
        return this.waiting.find((r) => r.from === from);
    }

    /**
     * End one request. False when it had already ended, which is how a timer that fires late learns
     * it has nothing to say: it holds the request itself, so a newer one between the same two is not
     * mistaken for it.
     */
    take(request: SwapRequest): boolean {
        const at = this.waiting.indexOf(request);
        if (at < 0) return false;
        this.waiting.splice(at, 1);
        return true;
    }

    /** Remember a "no", and forget the ones that no longer matter. */
    noteRefusal(request: SwapRequest, now: number): void {
        for (const [key, until] of this.refused) if (until <= now) this.refused.delete(key);
        this.refused.set(pair(request.from, request.to), now + SWAP_RETRY_MS);
    }

    /** End every request `userId` is part of, or every one of them with null. Returns what ended. */
    drop(userId: string | null): SwapRequest[] {
        const gone = this.waiting.filter((r) => userId === null || involves(r, userId));
        this.waiting = this.waiting.filter((r) => !gone.includes(r));
        return gone;
    }
}

function involves(r: SwapRequest, userId: string): boolean {
    return r.from === userId || r.to === userId;
}

function pair(from: string, to: string): string {
    return `${from} ${to}`;
}
