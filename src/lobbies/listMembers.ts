/**
 * Who is inside every listed room, for the faces on its row (design "Salas v8", 2026-12-23).
 *
 * <p>One query for the whole page. It says no more than `GET /lobbies/:id` already says about each
 * room, and the room of a private tournament never reaches this list, so its players do not either
 * (LOBBY_LIST_SQL). No rating join, for the reason given there: a player with no rating row would
 * vanish from his own room.</p>
 */
import type { Db } from '../db';

export interface ListedMember {
    lobby_id: string;
    user_id: string;
    role: 'player' | 'spectator';
    team: number | null;
    login: string;
    name: string;
    avatar: string | null;
    badge_mode: string | null;
}

/** By room and then in the order they joined, which is the order a host change follows. */
export const listMembersSql = (rooms: number): string =>
    `SELECT lm.lobby_id, lm.user_id, lm.role, lm.team, u.discord_username AS login, u.display_name AS name,
            u.avatar_url AS avatar, u.badge_mode
       FROM lobby_members lm JOIN users u ON u.id = lm.user_id
      WHERE lm.lobby_id IN (${Array.from({ length: rooms }, () => '?').join(', ')})
      ORDER BY lm.lobby_id, lm.joined_at, lm.user_id`;

/** Null when it could not be read: the list then says nothing about who is inside, and the
 *  launcher draws what it already knew. Never an empty room. */
export async function membersByRoom(db: Db, lobbyIds: readonly string[]): Promise<Map<string, ListedMember[]> | null> {
    const out = new Map<string, ListedMember[]>();
    if (lobbyIds.length === 0) return out;
    try {
        const rows = await db.prepare(listMembersSql(lobbyIds.length)).bind(...lobbyIds).all<ListedMember>();
        for (const row of rows.results ?? []) {
            const room = out.get(row.lobby_id);
            if (room) room.push(row); else out.set(row.lobby_id, [row]);
        }
        return out;
    } catch {
        return null;
    }
}
