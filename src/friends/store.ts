/**
 * Friends: the rows, the rules about who may ask whom, and who may reach a player.
 *
 * <p>A LEAF at run time: it imports only types. The messages store asks it whether two players
 * are friends and has it undo a friendship when one blocks the other, and the global room and the
 * join route ask it too, so anything this file imported back would be a cycle.</p>
 *
 * <p>One row per pair (migration 0038): "A asked B" and "B asked A" are the same row, so a
 * request that crosses another one is simply its acceptance.</p>
 */
import type { Db } from '../db';
import type { Person } from '../messages/store';

/** What a launcher says in its hello when it draws `friend_update`. */
export const FRIENDS_FEATURE = 'friends';

export const MAX_FRIENDS = 200;
/** Requests one player may have waiting for an answer at once. */
export const MAX_PENDING_OUT = 50;
/** Requests one player may send in a day; cancelling one does not give it back. */
export const MAX_REQUESTS_PER_DAY = 20;
/** How long a declined player waits before asking the same person again. */
export const DECLINE_WAIT_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;
const WAIT_MS = DECLINE_WAIT_DAYS * DAY_MS;

/** The two seen from one side: `outgoing` is "I asked", `incoming` is "they asked me". */
export type FriendState = 'friends' | 'outgoing' | 'incoming' | 'none';

/** Who may reach a player: everybody, friends only, or nobody. */
export type Reach = 'all' | 'friends' | 'none';
export const REACH: readonly Reach[] = ['all', 'friends', 'none'];

export interface SocialSettings {
    messages_from: Reach;
    invites_from: Reach;
    appear_offline: boolean;
}

/** Why a request was not made. The launcher has a sentence for each. */
export type FriendRefusal =
    | 'not_found'              // nobody by that id, or banned
    | 'self'
    | 'friend_refused'         // a block, either way: deliberately not told apart
    | 'friend_limit'
    | 'friend_pending_limit'
    | 'friend_daily_limit'
    | 'friend_wait';

// The same columns as the messages store's Person, repeated rather than imported to keep this
// file a leaf (see the header).
const PERSON = `u.id AS user_id, u.discord_username AS login, u.display_name AS display_name, u.avatar_url AS avatar_url`;

interface PairRow {
    user_a: string;
    user_b: string;
    asked_by: string;
    status: 'pending' | 'accepted';
}

/** The pair in the stored order. */
export const pairOf = (x: string, y: string): [string, string] => (x < y ? [x, y] : [y, x]);

async function pairRow(db: Db, x: string, y: string): Promise<PairRow | undefined> {
    const [a, b] = pairOf(x, y);
    return db.prepare(`SELECT user_a, user_b, asked_by, status FROM friendships WHERE user_a = ? AND user_b = ?`)
        .bind(a, b).first<PairRow>();
}

function stateOf(row: PairRow | undefined, me: string): FriendState {
    if (!row) return 'none';
    if (row.status === 'accepted') return 'friends';
    return row.asked_by === me ? 'outgoing' : 'incoming';
}

/** The two as `me` sees them. */
export async function stateBetween(db: Db, me: string, other: string): Promise<FriendState> {
    return stateOf(await pairRow(db, me, other), me);
}

export async function areFriends(db: Db, x: string, y: string): Promise<boolean> {
    return (await pairRow(db, x, y))?.status === 'accepted';
}

/** The ids of everybody this player is friends with. */
export async function friendIds(db: Db, me: string): Promise<Set<string>> {
    const rows = (await db.prepare(
        `SELECT CASE WHEN user_a = ? THEN user_b ELSE user_a END AS id
           FROM friendships WHERE (user_a = ? OR user_b = ?) AND status = 'accepted'`,
    ).bind(me, me, me).all<{ id: string }>()).results;
    return new Set(rows.map((r) => r.id));
}

/** Friends by name, and the requests both ways, the newest first. Banned players are left out. */
export async function lists(db: Db, me: string): Promise<{ friends: Person[]; incoming: Person[]; outgoing: Person[] }> {
    const rows = (await db.prepare(
        `SELECT ${PERSON}, f.status AS status, f.asked_by AS asked_by
           FROM friendships f
           JOIN users u ON u.id = CASE WHEN f.user_a = ? THEN f.user_b ELSE f.user_a END
          WHERE (f.user_a = ? OR f.user_b = ?) AND u.is_banned = 0
          ORDER BY CASE WHEN f.status = 'accepted' THEN lower(COALESCE(u.display_name, u.discord_username)) END,
                   f.asked_at DESC`,
    ).bind(me, me, me).all<Person & { status: string; asked_by: string }>()).results;
    const person = (r: Person): Person => ({
        user_id: r.user_id, login: r.login, display_name: r.display_name, avatar_url: r.avatar_url,
    });
    return {
        friends: rows.filter((r) => r.status === 'accepted').map(person),
        incoming: rows.filter((r) => r.status === 'pending' && r.asked_by !== me).map(person),
        outgoing: rows.filter((r) => r.status === 'pending' && r.asked_by === me).map(person),
    };
}

async function blockedEitherWay(db: Db, x: string, y: string): Promise<boolean> {
    const row = await db.prepare(
        `SELECT 1 AS hit FROM user_blocks
          WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?) LIMIT 1`,
    ).bind(x, y, y, x).first<{ hit: number }>();
    return !!row;
}

async function friendCount(db: Db, me: string): Promise<number> {
    return (await db.prepare(
        `SELECT COUNT(*) AS n FROM friendships WHERE (user_a = ? OR user_b = ?) AND status = 'accepted'`,
    ).bind(me, me).first<{ n: number }>())?.n ?? 0;
}

/** What a POST /friends/:id did: the state the caller now sees, and whether anything changed. */
export interface RequestOutcome {
    state: FriendState;
    changed: boolean;
}

/**
 * `me` asks `other`, or accepts what `other` asked. Already friends, or already asked, is an
 * answer and not an error, so a double click costs nothing.
 *
 * <p>The limits are checked only for a NEW request. Accepting one adds a friend on both sides,
 * so both are held to {@link MAX_FRIENDS}; `details.side` says whose list is full.</p>
 */
export async function request(
    db: Db, me: string, other: string, now: number,
): Promise<RequestOutcome | { refusal: FriendRefusal; details?: Record<string, unknown> }> {
    if (other === me) return { refusal: 'self' };
    const target = await db.prepare(`SELECT is_banned FROM users WHERE id = ?`).bind(other).first<{ is_banned: number }>();
    if (!target || target.is_banned === 1) return { refusal: 'not_found' };
    if (await blockedEitherWay(db, me, other)) return { refusal: 'friend_refused' };

    const row = await pairRow(db, me, other);
    const state = stateOf(row, me);
    if (state === 'friends' || state === 'outgoing') return { state, changed: false };

    if (state === 'incoming') {
        if (await friendCount(db, me) >= MAX_FRIENDS) {
            return { refusal: 'friend_limit', details: { limit: MAX_FRIENDS, side: 'mine' } };
        }
        if (await friendCount(db, other) >= MAX_FRIENDS) {
            return { refusal: 'friend_limit', details: { limit: MAX_FRIENDS, side: 'theirs' } };
        }
        const [a, b] = pairOf(me, other);
        await db.batch([
            db.prepare(`UPDATE friendships SET status = 'accepted', accepted_at = ? WHERE user_a = ? AND user_b = ?`)
                .bind(now, a, b),
            // A decline between them is over: they are friends now, whoever declined whom before.
            db.prepare(`DELETE FROM friend_declines
                         WHERE (decliner_id = ? AND asker_id = ?) OR (decliner_id = ? AND asker_id = ?)`)
                .bind(me, other, other, me),
        ]);
        return { state: 'friends', changed: true };
    }

    // A new request. The wait first: it is about this one person, and saying "you asked too many
    // people today" to somebody who was told no by this one would hide the real reason.
    const declined = await db.prepare(
        `SELECT declined_at FROM friend_declines WHERE decliner_id = ? AND asker_id = ? AND declined_at > ?`,
    ).bind(other, me, now - WAIT_MS).first<{ declined_at: number }>();
    if (declined) {
        return { refusal: 'friend_wait', details: { retry_after: Math.ceil((declined.declined_at + WAIT_MS - now) / 1000) } };
    }
    if (await friendCount(db, me) >= MAX_FRIENDS) {
        return { refusal: 'friend_limit', details: { limit: MAX_FRIENDS, side: 'mine' } };
    }
    const pending = await db.prepare(
        `SELECT COUNT(*) AS n FROM friendships WHERE (user_a = ? OR user_b = ?) AND status = 'pending' AND asked_by = ?`,
    ).bind(me, me, me).first<{ n: number }>();
    if ((pending?.n ?? 0) >= MAX_PENDING_OUT) return { refusal: 'friend_pending_limit', details: { limit: MAX_PENDING_OUT } };
    const today = await db.prepare(
        `SELECT COUNT(*) AS n FROM friend_requests_sent WHERE from_id = ? AND sent_at > ?`,
    ).bind(me, now - DAY_MS).first<{ n: number }>();
    if ((today?.n ?? 0) >= MAX_REQUESTS_PER_DAY) return { refusal: 'friend_daily_limit', details: { limit: MAX_REQUESTS_PER_DAY } };

    const [a, b] = pairOf(me, other);
    await db.batch([
        db.prepare(`INSERT INTO friendships (user_a, user_b, asked_by, status, asked_at) VALUES (?, ?, ?, 'pending', ?)`)
            .bind(a, b, me, now),
        db.prepare(`INSERT INTO friend_requests_sent (from_id, to_id, sent_at) VALUES (?, ?, ?)`).bind(me, other, now),
        // Whatever is past its day or its wait is never read again; dropped here rather than on a
        // timer, since only a new request can make either table grow.
        db.prepare(`DELETE FROM friend_requests_sent WHERE sent_at <= ?`).bind(now - DAY_MS),
        db.prepare(`DELETE FROM friend_declines WHERE declined_at <= ?`).bind(now - WAIT_MS),
    ]);
    return { state: 'outgoing', changed: true };
}

/**
 * `me` says no: declines what `other` asked (which starts the wait), cancels what `me` asked, or
 * ends a friendship. Returns what `me` saw before, so the caller knows whether to tell `other`.
 */
export async function remove(db: Db, me: string, other: string, now: number): Promise<FriendState> {
    const row = await pairRow(db, me, other);
    const before = stateOf(row, me);
    if (before === 'none') return before;
    const [a, b] = pairOf(me, other);
    const steps = [db.prepare(`DELETE FROM friendships WHERE user_a = ? AND user_b = ?`).bind(a, b)];
    if (before === 'incoming') {
        steps.push(db.prepare(
            `INSERT INTO friend_declines (decliner_id, asker_id, declined_at) VALUES (?, ?, ?)
             ON CONFLICT (decliner_id, asker_id) DO UPDATE SET declined_at = excluded.declined_at`,
        ).bind(me, other, now));
    }
    await db.batch(steps);
    return before;
}

/**
 * Undoes a friendship or a request between the two, either way, for a block. No wait starts: a
 * blocked player cannot ask anyway, and the one who blocked may want to ask later. Returns
 * whether there was anything to undo.
 */
export async function dropBetween(db: Db, x: string, y: string): Promise<boolean> {
    const [a, b] = pairOf(x, y);
    return (await db.prepare(`DELETE FROM friendships WHERE user_a = ? AND user_b = ?`).bind(a, b).run()).changes > 0;
}

export async function settings(db: Db, me: string): Promise<SocialSettings> {
    const row = await db.prepare(
        `SELECT messages_from, invites_from, appear_offline FROM users WHERE id = ?`,
    ).bind(me).first<{ messages_from: string; invites_from: string; appear_offline: number }>();
    return {
        messages_from: asReach(row?.messages_from),
        invites_from: asReach(row?.invites_from),
        appear_offline: row?.appear_offline === 1,
    };
}

const asReach = (v: unknown): Reach => (REACH.includes(v as Reach) ? v as Reach : 'all');

/**
 * The part of a settings body that changes something, or the reason it is refused. Absent and
 * null both mean "leave it": the launcher sends null for what it does not touch.
 */
export function parseSettings(body: unknown): Partial<SocialSettings> | { error: string } {
    const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const out: Partial<SocialSettings> = {};
    for (const key of ['messages_from', 'invites_from'] as const) {
        const v = b[key];
        if (v === undefined || v === null) continue;
        if (!REACH.includes(v as Reach)) return { error: `${key} must be 'all', 'friends' or 'none'.` };
        out[key] = v as Reach;
    }
    const off = b.appear_offline;
    if (off !== undefined && off !== null) {
        if (typeof off !== 'boolean') return { error: 'appear_offline must be true or false.' };
        out.appear_offline = off;
    }
    return out;
}

export async function saveSettings(db: Db, me: string, patch: Partial<SocialSettings>): Promise<SocialSettings> {
    const steps = [];
    if (patch.messages_from) {
        // messages_off is written too, so a server rolled back to before 0038 still knows all
        // from none (it has no word for friends, which it reads as all).
        steps.push(db.prepare(`UPDATE users SET messages_from = ?, messages_off = ? WHERE id = ?`)
            .bind(patch.messages_from, patch.messages_from === 'none' ? 1 : 0, me));
    }
    if (patch.invites_from) {
        steps.push(db.prepare(`UPDATE users SET invites_from = ? WHERE id = ?`).bind(patch.invites_from, me));
    }
    if (patch.appear_offline !== undefined) {
        steps.push(db.prepare(`UPDATE users SET appear_offline = ? WHERE id = ?`).bind(patch.appear_offline ? 1 : 0, me));
    }
    if (steps.length > 0) await db.batch(steps);
    return settings(db, me);
}

/**
 * Whether `from` may invite `to` to a room, by `to`'s choice: `to` blocked `from`, invites from
 * nobody, or from friends only and they are not friends. One answer for the three, so an
 * invitation never tells anybody he was blocked. Pure; the room asks it.
 */
export function inviteRefused(target: { blockedInviter: boolean; invitesFrom: Reach; friends: boolean }): boolean {
    if (target.blockedInviter) return true;
    if (target.invitesFrom === 'none') return true;
    return target.invitesFrom === 'friends' && !target.friends;
}

/** The facts {@link inviteRefused} needs about one target, in one place. */
export async function inviteFacts(
    db: Db, from: string, to: string,
): Promise<{ blockedInviter: boolean; invitesFrom: Reach; friends: boolean }> {
    const [row, blocked, friends] = await Promise.all([
        db.prepare(`SELECT invites_from FROM users WHERE id = ?`).bind(to).first<{ invites_from: string }>(),
        db.prepare(`SELECT 1 AS hit FROM user_blocks WHERE blocker_id = ? AND blocked_id = ?`)
            .bind(to, from).first<{ hit: number }>(),
        areFriends(db, from, to),
    ]);
    return { blockedInviter: !!blocked, invitesFrom: asReach(row?.invites_from), friends };
}
