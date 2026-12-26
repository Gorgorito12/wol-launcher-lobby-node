/**
 * Whether a member's game enters the room's LAN game by itself (the launcher's LAN helper, or a
 * mod that ships things-new's lanAutoStart). Announced by each launcher about ITSELF with
 * `set_lan_auto`, relayed to the room as `member_lan_auto` and carried in `room_state` as
 * `lanAuto`, so the host can see who will have to enter by hand.
 *
 * Relayed, never interpreted: the server cannot check it and nothing is decided on it. A launcher
 * older than the frame never sends it, and the key stays absent — which the launcher shows as no
 * mark at all, never as "by hand".
 *
 * The same frame says, in `team`, whether that game also puts its player on his team by itself
 * (design 162). It is relayed the same way, as `lan_team` and `lanTeam`, and absent stays absent.
 */

/** The flag a `set_lan_auto` frame carries, or null when it carries none a launcher would send. */
export function readLanAuto(frame: Readonly<Record<string, unknown>>): boolean | null {
    return typeof frame.auto === 'boolean' ? frame.auto : null;
}

/** The `team` of the same frame, or undefined when it says nothing about it. */
export function readLanTeam(frame: Readonly<Record<string, unknown>>): boolean | undefined {
    return typeof frame.team === 'boolean' ? frame.team : undefined;
}

/**
 * Writes both flags on the member; true when either changed (and so is worth a broadcast). Each
 * frame is the whole statement: one that says nothing about the team takes back what an earlier
 * one said, since nobody knows any more.
 */
export function applyLanAuto(
    member: { lanAuto?: boolean; lanTeam?: boolean } | undefined, auto: boolean, team?: boolean,
): boolean {
    if (!member || (member.lanAuto === auto && member.lanTeam === team)) return false;
    member.lanAuto = auto;
    member.lanTeam = team;
    return true;
}
