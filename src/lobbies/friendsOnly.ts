/**
 * Rooms for the host's friends (migration 0038, `lobbies.friends_only`): who may enter one, who
 * hears that it opened, and whom the host invited.
 *
 * <p>A LEAF: no imports at all. The join route, the creation path, the global room and the
 * Discord module's close all reach it, and each of them already imports the others' neighbours.</p>
 *
 * <p>The invitations are kept in memory only. They are the host's word for one room's life, which
 * a restart ends for the room's sockets too; a row would outlive every room it named.</p>
 */

/** How long a host's invitation opens his friends-only room to somebody who is not a friend. */
export const HOST_INVITE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Whether the joiner may enter a friends-only room: the host himself, a friend of the host, or
 * somebody the host invited. A friend of another member is not enough; the room is the host's.
 * Pure, so the rule can be pinned without a database.
 */
export function mayEnterFriendsRoom(facts: {
    joinerId: string;
    hostId: string;
    friendOfHost: boolean;
    invitedByHost: boolean;
}): boolean {
    return facts.joinerId === facts.hostId || facts.friendOfHost || facts.invitedByHost;
}

/**
 * Whether a room may be friends-only. A room bound to a bracket slot or to a quick match already
 * admits only its own players, and the queue must never be able to place anybody in a room that
 * would then refuse him, so for those the flag is always off.
 */
export function resolveFriendsOnly(asked: unknown, opts: { bound: boolean }): boolean {
    return asked === true && !opts.bound;
}

/** Who hears that a room opened: the global toast and the Discord post. */
export interface Announcement {
    toast: 'everybody' | 'friends' | 'nobody';
    discord: boolean;
}

/**
 * A password room and a room created with `announce: false` (tournament rooms) tell nobody, as
 * before. A friends-only room tells the host's friends in the launcher and never Discord: a post
 * there would invite a whole server to a room that refuses them.
 */
export function announcementFor(room: { isPrivate: boolean; friendsOnly: boolean; announce: boolean }): Announcement {
    if (room.isPrivate || !room.announce) return { toast: 'nobody', discord: false };
    if (room.friendsOnly) return { toast: 'friends', discord: false };
    return { toast: 'everybody', discord: true };
}

/** lobbyId → (invited user → when). */
const invites = new Map<string, Map<string, number>>();

/** The HOST of `lobbyId` invited `userId`. Anything past its day is dropped on the way. */
export function rememberHostInvite(lobbyId: string, userId: string, now: number): void {
    for (const [id, people] of invites) {
        for (const [who, at] of people) if (now - at > HOST_INVITE_TTL_MS) people.delete(who);
        if (people.size === 0) invites.delete(id);
    }
    let people = invites.get(lobbyId);
    if (!people) invites.set(lobbyId, people = new Map());
    people.set(userId, now);
}

export function invitedByHost(lobbyId: string, userId: string, now: number): boolean {
    const at = invites.get(lobbyId)?.get(userId);
    return at !== undefined && now - at <= HOST_INVITE_TTL_MS;
}

/** The room ended: its invitations go with it. */
export function forgetRoomInvites(lobbyId: string): void {
    invites.delete(lobbyId);
}
