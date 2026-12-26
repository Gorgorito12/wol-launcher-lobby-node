/**
 * Changing a room while it is open (`room_settings`, design 162): what a request would leave, and
 * why it is refused.
 *
 * The host used to close the room and open another one to turn a 2v2 into a 3v3, and everybody had
 * to come back in. Now he changes the name, the kind, the seats, the rules and who may enter, and
 * nobody leaves. What cannot change is the mod: everybody was let in by its fingerprint.
 *
 * Three things make it safe, and all three are decided here:
 *
 *  - the shape comes from the same rule that creates a room (create.ts, resolveRoomShape), so a
 *    change cannot produce a room that creating one could not;
 *  - nobody is put out of the room: a shape the people inside do not fit in is refused;
 *  - a change of kind, seats or rules needs every launcher in the room to announce `room_edit`. An
 *    older one read those when it entered and has no frame to learn them again, so its player would
 *    be in a room that counts for the ladder while his window says casual. The name and who may
 *    enter change nothing about the game and are always allowed.
 *
 * Pure; LobbyRoom reads the row, writes the change and tells everybody.
 */
import { MIN_DURATION_SECONDS } from '../elo/ratability';
import { cleanRoomTitle, resolveRoomShape } from './create';
import { resolveFriendsOnly } from './friendsOnly';

/** What a room is right now, as stored. */
export interface RoomSettings {
    title: string;
    maxPlayers: number;
    spectatorSlots: number;
    competitive: boolean;
    gameRules: number;
    friendsOnly: boolean;
    /** SHA-256 of the password, or null for a room without one. It never leaves the server. */
    passwordHash: string | null;
}

/** The names `changed` uses: the request's own fields. */
export type SettingsField =
    'title' | 'max_players' | 'spectator_slots' | 'competitive' | 'game_rules' | 'friends_only' | 'password';

export type SettingsRefusal =
    | { code: 'bad_title' }
    /** `have` people of that role are inside and the new shape has `need` seats for them. */
    | { code: 'room_too_small'; have: number; need: number; role: 'player' | 'spectator' }
    | { code: 'members_need_update'; user_ids: string[] };

export interface SettingsPlan {
    next: RoomSettings;
    playingSeats: number;
    changed: SettingsField[];
    /** The kind, the seats or the rules change: everybody has to say "ready" again. */
    shapeChanged: boolean;
}

export interface SettingsAsk {
    /** The frame. Every field is optional and one that is missing, or malformed, is not touched. */
    asked: Readonly<Record<string, unknown>>;
    /** The new password's hash, null to take the password off, undefined to leave it alone. */
    passwordHash: string | null | undefined;
    now: RoomSettings;
    limits: { lobbyMaxPlayers: number; rankedModIds: readonly string[]; modId: string };
    /** Seats taken, from lobby_members: the join counts those rows, so a member whose socket has
     *  not arrived yet already has his. */
    inside: { playing: number; watching: number };
    /** Who is in the room with a launcher that did not announce `room_edit`. */
    notUpdated: readonly string[];
}

const SHAPE_FIELDS = ['max_players', 'spectator_slots', 'competitive', 'game_rules'] as const;

export function planRoomSettings(input: SettingsAsk): { plan: SettingsPlan } | { refusal: SettingsRefusal } {
    const { asked, now, inside } = input;

    let title = now.title;
    if (asked.title !== undefined && asked.title !== null) {
        const cleaned = cleanRoomTitle(asked.title);
        if (cleaned === null) return { refusal: { code: 'bad_title' } };
        title = cleaned;
    }

    // Only when a field of the shape was asked for: running the rule over a plain rename could
    // still move something, a room made competitive before the operator narrowed the ranked mods.
    const seatsNow = now.maxPlayers - now.spectatorSlots;
    const shape = SHAPE_FIELDS.some((f) => asked[f] !== undefined && asked[f] !== null)
        ? resolveRoomShape(
            {
                maxPlayers: numberOr(asked.max_players, now.maxPlayers),
                spectatorSlots: numberOr(asked.spectator_slots, now.spectatorSlots),
                competitive: typeof asked.competitive === 'boolean' ? asked.competitive : now.competitive,
                gameRules: numberOr(asked.game_rules, now.gameRules),
            },
            { ...input.limits, bound: false })
        : { ...now, playingSeats: seatsNow };

    const next: RoomSettings = {
        title,
        maxPlayers: shape.maxPlayers,
        spectatorSlots: shape.spectatorSlots,
        competitive: shape.competitive,
        gameRules: shape.gameRules,
        friendsOnly: typeof asked.friends_only === 'boolean'
            ? resolveFriendsOnly(asked.friends_only, { bound: false }) : now.friendsOnly,
        passwordHash: input.passwordHash === undefined ? now.passwordHash : input.passwordHash,
    };

    const changed: SettingsField[] = [];
    if (next.title !== now.title) changed.push('title');
    if (next.maxPlayers !== now.maxPlayers) changed.push('max_players');
    if (next.spectatorSlots !== now.spectatorSlots) changed.push('spectator_slots');
    if (next.competitive !== now.competitive) changed.push('competitive');
    if (next.gameRules !== now.gameRules) changed.push('game_rules');
    if (next.friendsOnly !== now.friendsOnly) changed.push('friends_only');
    if (next.passwordHash !== now.passwordHash) changed.push('password');
    const shapeChanged = SHAPE_FIELDS.some((f) => changed.includes(f));

    // Judged on the EFFECTIVE shape: asking for competitive in a room whose mod does not rank
    // changes nothing, so it needs nothing from anybody.
    if (shape.playingSeats !== seatsNow && inside.playing > shape.playingSeats) {
        return { refusal: { code: 'room_too_small', have: inside.playing, need: shape.playingSeats, role: 'player' } };
    }
    if (next.spectatorSlots !== now.spectatorSlots && inside.watching > next.spectatorSlots) {
        return { refusal: { code: 'room_too_small', have: inside.watching, need: next.spectatorSlots, role: 'spectator' } };
    }
    if (shapeChanged && input.notUpdated.length > 0) {
        return { refusal: { code: 'members_need_update', user_ids: [...input.notUpdated] } };
    }
    return { plan: { next, playingSeats: shape.playingSeats, changed, shapeChanged } };
}

function numberOr(raw: unknown, otherwise: number): number {
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : otherwise;
}

/**
 * Whether the room's last competitive game is still waiting for its result: it lasted long enough
 * to be a match and nobody reported it. The server may yet decide it from what the players' own
 * launchers read (matches/rest.ts), and it asks the ROOM whether it counted. So until then the room
 * may not stop being competitive, or the host who has just lost would only have to change it to
 * casual. A Start cancelled in its first seconds is not a match and blocks nothing.
 */
export function awaitsResult(
    last: { startedAtMs: number | null; endedAtMs: number | null; reported: boolean }, nowMs: number,
): boolean {
    if (last.startedAtMs === null || last.reported) return false;
    return (last.endedAtMs ?? nowMs) - last.startedAtMs >= MIN_DURATION_SECONDS * 1000;
}
