/**
 * Private messages: the rows, and the rules about who may write to whom.
 *
 * <p>A row and not only a socket frame, for the reason a team invitation is one
 * (src/teams/rest.ts): with a handful of players online at a time, the person you want to write
 * to is usually away. The frame is the doorbell; the row is the message.</p>
 *
 * <p>Nothing older than {@link KEEP_DAYS} is ever read, whether or not the purge has run yet, so
 * the promise in the launcher's privacy text does not depend on a timer.</p>
 */
import type { Db } from '../db';
import { areFriends, dropBetween } from '../friends/store';
import { quoted } from '../global/reply';

export const KEEP_DAYS = 30;
export const MAX_BODY = 500;
/** Messages one player may leave unread with another before waiting for them to look. */
export const MAX_UNREAD_WITH_ONE = 20;
/** People one player may write to for the first time in a day. Answering somebody, and writing
 *  to a friend, is free. */
export const MAX_NEW_PEOPLE_PER_DAY = 10;
export const PAGE = 50;
const MAX_CONVERSATIONS = 100;

const DAY_MS = 24 * 60 * 60 * 1000;
export const cutoff = (now: number): number => now - KEEP_DAYS * DAY_MS;

export interface Person {
    user_id: string;
    login: string;
    display_name: string | null;
    avatar_url: string | null;
}

export interface MessageRow {
    id: number;
    from_id: string;
    to_id: string;
    body: string;
    created_at: number;
    /** The message it answers, while that one is kept. */
    reply?: MessageReply;
}

export interface MessageReply {
    id: number;
    from_id: string;
    body: string;
}

export interface Conversation extends Person {
    last_id: number;
    last_from: string;
    last_body: string;
    last_at: number;
    unread: number;
}

/** Why a message was not taken. The launcher has a sentence for each. */
export type Refusal =
    | 'not_found'       // nobody by that id, or banned
    | 'you_blocked'     // the sender blocked them; unblock first
    | 'you_are_off'     // the sender receives none, so nobody could answer
    | 'refused'         // they receive none, friends' only, or none from this player: not told apart
    | 'waiting'         // MAX_UNREAD_WITH_ONE already waiting
    | 'too_many_people';

const PERSON = `u.id AS user_id, u.discord_username AS login, u.display_name AS display_name, u.avatar_url AS avatar_url`;

export async function person(db: Db, id: string): Promise<Person | undefined> {
    return db.prepare(`SELECT ${PERSON} FROM users u WHERE u.id = ?`).bind(id).first<Person>();
}

/**
 * Null when `from` may write to `to` now.
 *
 * <p>Reads `messages_from` (migration 0038); `messages_off` is still written for a rollback but
 * never read. A target taking messages from friends only refuses everybody else in the same word
 * as a block, so nobody learns which of the three it was.</p>
 */
export async function refusalFor(db: Db, from: string, to: string, now: number): Promise<Refusal | null> {
    const users = (await db.prepare(
        `SELECT id, is_banned, messages_from FROM users WHERE id IN (?, ?)`,
    ).bind(from, to).all<{ id: string; is_banned: number; messages_from: string }>()).results;
    const target = users.find((u) => u.id === to);
    if (!target || target.is_banned === 1) return 'not_found';
    if (users.find((u) => u.id === from)?.messages_from === 'none') return 'you_are_off';

    const blocks = (await db.prepare(
        `SELECT blocker_id FROM user_blocks
          WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?)`,
    ).bind(from, to, to, from).all<{ blocker_id: string }>()).results;
    if (blocks.some((b) => b.blocker_id === from)) return 'you_blocked';
    if (blocks.length > 0 || target.messages_from === 'none') return 'refused';
    const friends = await areFriends(db, from, to);
    if (target.messages_from === 'friends' && !friends) return 'refused';

    const pair = await db.prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN from_id = ? AND read_at IS NULL THEN 1 ELSE 0 END) AS waiting
           FROM direct_messages
          WHERE ((from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)) AND created_at > ?`,
    ).bind(from, from, to, to, from, cutoff(now)).first<{ total: number; waiting: number | null }>();
    if ((pair?.waiting ?? 0) >= MAX_UNREAD_WITH_ONE) return 'waiting';
    if ((pair?.total ?? 0) > 0 || friends) return null;

    // A friend written to first today is not one of the new people either: the cap is against
    // somebody writing round to strangers, and a friend accepted them.
    const fresh = await db.prepare(
        `SELECT COUNT(*) AS n
           FROM (SELECT to_id, MIN(id) AS first_id, MIN(created_at) AS first_at
                   FROM direct_messages WHERE from_id = ? GROUP BY to_id) s
          WHERE s.first_at > ?
            AND NOT EXISTS (SELECT 1 FROM direct_messages o
                             WHERE o.from_id = s.to_id AND o.to_id = ? AND o.id < s.first_id)
            AND NOT EXISTS (SELECT 1 FROM friendships f
                             WHERE f.status = 'accepted'
                               AND ((f.user_a = ? AND f.user_b = s.to_id) OR (f.user_a = s.to_id AND f.user_b = ?)))`,
    ).bind(from, now - DAY_MS, from, from, from).first<{ n: number }>();
    return (fresh?.n ?? 0) >= MAX_NEW_PEOPLE_PER_DAY ? 'too_many_people' : null;
}

export async function insertMessage(
    db: Db, from: string, to: string, body: string, now: number, replyTo: number | null = null,
): Promise<MessageRow> {
    // Only a message of these two: an id of somebody else's conversation would read it out.
    const said = replyTo === null ? undefined : await db.prepare(
        `SELECT id, from_id, body FROM direct_messages
          WHERE id = ? AND created_at > ? AND ((from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?))`,
    ).bind(replyTo, cutoff(now), from, to, to, from).first<MessageReply>();
    const r = await db.prepare(
        `INSERT INTO direct_messages (from_id, to_id, body, created_at, reply_to) VALUES (?, ?, ?, ?, ?)`,
    ).bind(from, to, body, now, said?.id ?? null).run();
    return {
        id: Number(r.lastInsertRowid), from_id: from, to_id: to, body, created_at: now,
        ...(said ? { reply: { ...said, body: quoted(said.body) } } : {}),
    };
}

/** Everybody this player has a conversation with, the latest first. */
export async function conversations(db: Db, me: string, now: number): Promise<Conversation[]> {
    return (await db.prepare(
        `WITH mine AS (
             SELECT id, from_id, body, created_at,
                    CASE WHEN from_id = ? THEN to_id ELSE from_id END AS other,
                    CASE WHEN to_id = ? AND read_at IS NULL THEN 1 ELSE 0 END AS is_unread
               FROM direct_messages
              WHERE (from_id = ? OR to_id = ?) AND created_at > ?
         ), per AS (
             SELECT other, MAX(id) AS last_id, SUM(is_unread) AS unread FROM mine GROUP BY other
         )
         SELECT ${PERSON}, per.last_id AS last_id, m.from_id AS last_from, m.body AS last_body,
                m.created_at AS last_at, per.unread AS unread
           FROM per JOIN mine m ON m.id = per.last_id JOIN users u ON u.id = per.other
          ORDER BY per.last_id DESC LIMIT ${MAX_CONVERSATIONS}`,
    ).bind(me, me, me, me, cutoff(now)).all<Conversation>()).results;
}

/** One page, oldest first; `before` is the oldest id already shown. */
export async function page(
    db: Db, me: string, other: string, before: number | null, now: number,
): Promise<{ messages: MessageRow[]; more: boolean }> {
    const rows = (await db.prepare(
        `SELECT m.id, m.from_id, m.to_id, m.body, m.created_at,
                r.id AS reply_id, r.from_id AS reply_from, r.body AS reply_body
           FROM direct_messages m
           LEFT JOIN direct_messages r ON r.id = m.reply_to AND r.created_at > ?
          WHERE ((m.from_id = ? AND m.to_id = ?) OR (m.from_id = ? AND m.to_id = ?))
            AND m.created_at > ? AND m.id < ?
          ORDER BY m.id DESC LIMIT ${PAGE + 1}`,
    ).bind(cutoff(now), me, other, other, me, cutoff(now), before ?? Number.MAX_SAFE_INTEGER)
        .all<MessageRow & { reply_id: number | null; reply_from: string; reply_body: string }>()).results;
    const more = rows.length > PAGE;
    const messages = rows.slice(0, PAGE).reverse().map(({ reply_id, reply_from, reply_body, ...m }): MessageRow =>
        reply_id === null ? m : { ...m, reply: { id: reply_id, from_id: reply_from, body: quoted(reply_body) } });
    return { messages, more };
}

/** Marks what `other` wrote to `me`, up to one message, so one that lands meanwhile stays unread. */
export async function markRead(db: Db, me: string, other: string, upTo: number, now: number): Promise<number> {
    return (await db.prepare(
        `UPDATE direct_messages SET read_at = ?
          WHERE to_id = ? AND from_id = ? AND id <= ? AND read_at IS NULL`,
    ).bind(now, me, other, upTo).run()).changes;
}

export async function blockedBy(db: Db, me: string): Promise<Person[]> {
    return (await db.prepare(
        `SELECT ${PERSON} FROM user_blocks b JOIN users u ON u.id = b.blocked_id
          WHERE b.blocker_id = ? ORDER BY b.created_at DESC`,
    ).bind(me).all<Person>()).results;
}

/**
 * Blocking also clears what was waiting: a count for somebody you silenced would never go away.
 * It ends a friendship or a request between the two as well, either way; the answer says whether
 * there was one, so the caller can tell the other launcher to drop it.
 */
export async function block(db: Db, me: string, other: string, now: number): Promise<{ unfriended: boolean }> {
    const unfriended = await dropBetween(db, me, other);
    await db.batch([
        db.prepare(`INSERT OR IGNORE INTO user_blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)`)
            .bind(me, other, now),
        db.prepare(`UPDATE direct_messages SET read_at = ? WHERE to_id = ? AND from_id = ? AND read_at IS NULL`)
            .bind(now, me, other),
    ]);
    return { unfriended };
}

export async function unblock(db: Db, me: string, other: string): Promise<void> {
    await db.prepare(`DELETE FROM user_blocks WHERE blocker_id = ? AND blocked_id = ?`).bind(me, other).run();
}

/** The old switch's view of `messages_from`: friends only still receives. */
export async function receives(db: Db, me: string): Promise<boolean> {
    const row = await db.prepare(`SELECT messages_from FROM users WHERE id = ?`).bind(me).first<{ messages_from: string }>();
    return row?.messages_from !== 'none';
}

/** The old switch (POST /me/messages): on is everybody, off is nobody. messages_off is kept in
 *  step for a server rolled back to before migration 0038. */
export async function setReceives(db: Db, me: string, on: boolean): Promise<void> {
    await db.prepare(`UPDATE users SET messages_from = ?, messages_off = ? WHERE id = ?`)
        .bind(on ? 'all' : 'none', on ? 0 : 1, me).run();
}

export async function purge(db: Db, now: number): Promise<number> {
    return (await db.prepare(`DELETE FROM direct_messages WHERE created_at <= ?`).bind(cutoff(now)).run()).changes;
}
