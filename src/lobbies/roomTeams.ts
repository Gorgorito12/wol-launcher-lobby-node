/**
 * Teams chosen in the room, for 2v2 and 3v3: who may put whom on which side, when a competitive
 * room may start, and the odds the room shows.
 *
 * <p><b>Why teams moved into the room.</b> Sides used to exist only inside Age of Empires III and
 * were read back from the recording afterwards, so nothing could tell players before the match
 * who was meant to be with whom, and a competitive 2v2 could start lopsided. Now each player picks
 * Team 1 or Team 2 (the host may move anybody), a competitive room cannot start until the teams are
 * complete and even, and a recording whose sides differ from the room's is stored unrated
 * (`teams_mismatch`, src/matches/teamsMismatch.ts).</p>
 *
 * <p><b>Older launchers.</b> A launcher that does not announce the `room_teams` feature cannot
 * pick a team, so the team checks only apply when EVERY player in the room announced it; the
 * missing-players check applies whenever the HOST announced it, since the host is the one who
 * reads the refusal. Without either, the room behaves exactly as before.</p>
 *
 * <p><b>Tournament rooms.</b> In a room bound to a bracket slot the sides are not a choice: they
 * ARE the two entrants. The server seats every player on his entrant's side when he arrives
 * (entrant 1 → Team 1, entrant 2 → Team 2) and refuses any change, the host's included
 * (`tournament_side_locked`), and the teams are frozen at Start even with an older launcher
 * in the room. Free choice there used to let the sides cross the entrants — the match then
 * rated on the team ladder while the bracket could not tell who had won.</p>
 *
 * <p><b>The host's tools (design 162).</b> He may shuffle the players into two even teams, move
 * several at once, and swap places with anybody; a guest asks another player to swap
 * (./swapRequests.ts). The rules of each are below. They are not for tournament or quick-match
 * rooms, whose teams are not his to arrange ({@link teamActionRefusal}).</p>
 *
 * <p>Pure; LobbyRoom does the I/O and the broadcasts.</p>
 */
import { randomInt } from 'node:crypto';
import { DEFAULT_RATING, DEFAULT_RD, winProbability } from '../elo/glicko2';
import { isRanked } from '../elo/placement';
import { anyPlacing } from '../elo/placementPrivacy';
import { isRatingPrivate } from '../elo/ratingPrivacy';

export type TeamNo = 1 | 2;

/** Seats per team for a room's PLAYING seats; 0 means the room has no teams (a 1v1, or anything odd). */
export function teamCapacity(playingSeats: number): number {
    return playingSeats === 4 ? 2 : playingSeats === 6 ? 3 : 0;
}

export function parseTeam(raw: unknown): TeamNo | null | undefined {
    if (raw === null) return null;
    if (raw === 1 || raw === '1') return 1;
    if (raw === 2 || raw === '2') return 2;
    return undefined;
}

export interface TeamMember {
    team?: TeamNo | null;
    role?: string;
}

export type TeamChangeError =
    | 'team_not_supported'
    | 'game_in_progress'
    | 'forbidden'
    | 'not_in_room'
    | 'spectator_no_team'
    | 'bad_team'
    | 'team_full'
    /** A tournament room: everybody plays on his entrant's side, and nobody moves him. */
    | 'tournament_side_locked';

export interface TeamChange {
    actorId: string;
    hostId: string;
    targetId: string;
    /** 1, 2, or null to leave the teams. `undefined` is a malformed value. */
    team: TeamNo | null | undefined;
    playingSeats: number;
    members: Readonly<Record<string, TeamMember>>;
    inGame: boolean;
    /**
     * The sides of a TOURNAMENT room — each entrant member's side, from the bracket. Null or
     * absent for an ordinary room, which keeps the free choice.
     */
    lockedSides?: Readonly<Record<string, TeamNo>> | null;
}

/** Why a team change is refused, or null when it may go through. Checked in this order. */
export function validateTeamChange(c: TeamChange): TeamChangeError | null {
    const capacity = teamCapacity(c.playingSeats);
    if (capacity === 0) return 'team_not_supported';
    if (c.inGame) return 'game_in_progress';
    if (c.actorId !== c.targetId && c.actorId !== c.hostId) return 'forbidden';
    // hasOwn, not a plain read: the id comes from the frame, and "__proto__" or "constructor"
    // would otherwise answer with something every object has, and the caller would write on it.
    const target = Object.hasOwn(c.members, c.targetId) ? c.members[c.targetId] : undefined;
    if (!target) return 'not_in_room';
    if (target.role === 'spectator') return 'spectator_no_team';
    if (c.team === undefined) return 'bad_team';
    // In a tournament room the only accepted side is the one the bracket gave him — never
    // another, never none — whoever asks.
    if (c.lockedSides) {
        return c.team !== null && c.lockedSides[c.targetId] === c.team ? null : 'tournament_side_locked';
    }
    if (c.team === null) return null;
    const taken = Object.entries(c.members)
        .filter(([id, m]) => id !== c.targetId && m.role !== 'spectator' && m.team === c.team)
        .length;
    return taken >= capacity ? 'team_full' : null;
}

// ---------------------------------------------------------------- the host's tools (design 162)

export interface TeamAction {
    actorId: string;
    hostId: string;
    /** Shuffling, editing and previewing are the host's; a swap is anybody's. */
    hostOnly: boolean;
    inGame: boolean;
    playingSeats: number;
    /** A room bound to a bracket slot: its sides are the entrants. */
    tournament: boolean;
    /** A room the quick match opened: nobody in it chose its shape. */
    quickMatch: boolean;
}

/** What refuses the four new team frames before looking at who goes where. Checked in this order. */
export function teamActionRefusal(a: TeamAction): TeamChangeError | null {
    if (a.hostOnly && a.actorId !== a.hostId) return 'forbidden';
    if (a.inGame) return 'game_in_progress';
    if (teamCapacity(a.playingSeats) === 0 || a.quickMatch) return 'team_not_supported';
    if (a.tournament) return 'tournament_side_locked';
    return null;
}

/** Every player's side, null for one who has none. Watchers are never in it. */
export type TeamMap = Record<string, TeamNo | null>;

function playersOf(members: Readonly<Record<string, TeamMember>>): [string, TeamMember][] {
    return Object.entries(members).filter(([, m]) => m.role !== 'spectator');
}

function countOn(teams: Readonly<TeamMap>, team: TeamNo): number {
    return Object.values(teams).filter((t) => t === team).length;
}

/**
 * The teams a `set_teams` / `preview_teams` frame would leave, or why it cannot: all of it goes in
 * or none of it does. Judged on the RESULT and not move by move, so two players can trade places
 * between full teams. Somebody the frame does not name stays where he is.
 */
export function resolveTeamEdit(
    asked: unknown,
    members: Readonly<Record<string, TeamMember>>,
    playingSeats: number,
): { teams: TeamMap } | { error: TeamChangeError } {
    if (!asked || typeof asked !== 'object' || Array.isArray(asked)) return { error: 'bad_team' };
    const teams: TeamMap = {};
    for (const [id, m] of playersOf(members)) teams[id] = m.team ?? null;
    for (const [id, raw] of Object.entries(asked)) {
        if (!Object.hasOwn(members, id)) return { error: 'not_in_room' };
        if (members[id]!.role === 'spectator') return { error: 'spectator_no_team' };
        const team = parseTeam(raw);
        if (team === undefined) return { error: 'bad_team' };
        teams[id] = team;
    }
    const capacity = teamCapacity(playingSeats);
    if (countOn(teams, 1) > capacity || countOn(teams, 2) > capacity) return { error: 'team_full' };
    return { teams };
}

/**
 * Why these two may not swap, or null. Only somebody with a team has a place to give, and only a
 * player of the OTHER team has a different one.
 */
export function swapRefusal(
    actorId: string, targetId: string, members: Readonly<Record<string, TeamMember>>,
): TeamChangeError | null {
    const actor = Object.hasOwn(members, actorId) ? members[actorId] : undefined;
    if (!actor?.team) return 'forbidden';
    const target = Object.hasOwn(members, targetId) ? members[targetId] : undefined;
    if (!target) return 'not_in_room';
    if (target.role === 'spectator') return 'spectator_no_team';
    if (!target.team || target.team === actor.team) return 'bad_team';
    return null;
}

/**
 * Whether the teams survive a change of size: the room still has teams and both of them fit.
 * Growing from 2v2 to 3v3 keeps them; three on one side of a room that shrinks to 2v2 does not,
 * and then everybody picks again, because the server cannot say which of the three goes.
 */
export function teamsFit(playingSeats: number, players: readonly { team?: TeamNo | null }[]): boolean {
    const capacity = teamCapacity(playingSeats);
    if (capacity === 0) return false;
    return players.filter((p) => p.team === 1).length <= capacity
        && players.filter((p) => p.team === 2).length <= capacity;
}

/** How far from the most even split another one may be, in points of the favourite's percentage. */
export const SHUFFLE_SLACK = 5;

/** What the shuffle reads about a player: the room's own record, hidden ratings included. */
export interface ShufflePlayer {
    id: string;
    team?: TeamNo | null;
    rating?: number;
    rd?: number;
    ratingTeam?: number;
    rdTeam?: number;
    gamesPlayedTeam?: number;
    inPlacementTeam?: boolean;
}

/**
 * How strong a player counts when the teams are shuffled: his TEAM rating once that ladder has
 * placed him, his 1v1 rating until then, and the starting one when neither is known. Nobody with
 * no team match counts as placed: his 1500 is where everybody starts, not something he played to,
 * and most players of a first 2v2 are in exactly that case.
 */
export function shuffleStrength(p: ShufflePlayer): { rating: number; rd: number } {
    const placed = typeof p.gamesPlayedTeam === 'number'
        ? isRanked(p.gamesPlayedTeam, 'team')
        : p.inPlacementTeam !== true;
    if (placed && p.ratingTeam !== undefined && p.rdTeam !== undefined) {
        return { rating: p.ratingTeam, rd: p.rdTeam };
    }
    if (p.rating !== undefined && p.rd !== undefined) return { rating: p.rating, rd: p.rd };
    return { rating: DEFAULT_RATING, rd: DEFAULT_RD };
}

/** Every way to choose `n` of `items`, in their order. */
function choose<T>(items: readonly T[], n: number): T[][] {
    if (n === 0) return [[]];
    return items.flatMap((x, i) => choose(items.slice(i + 1), n - 1).map((rest) => [x, ...rest]));
}

/**
 * Shuffle a full room into two even teams, or null when it is not full or has no teams. The server
 * does it because it is the only one that knows the ratings nobody is shown.
 *
 * <p>Of every split (3 in a 2v2, 10 in a 3v3) the ones within {@link SHUFFLE_SLACK} points of the
 * most even are good, and one of them is drawn at random, never the one already on. When the only
 * good one is already on, nothing moves and `same` says so. It never gives a worse one instead: a
 * host who could shuffle until a lopsided one came out would do exactly that.</p>
 *
 * <p>The host keeps the side he has (1 when he has none), so his own card does not jump at each
 * press. When he is only watching, the first player stands in for him.</p>
 */
export function shuffleTeams(
    playingSeats: number,
    players: readonly ShufflePlayer[],
    hostId: string,
    pick: (n: number) => number = (n) => randomInt(n),
): { teams: Record<string, TeamNo>; same: boolean } | null {
    const capacity = teamCapacity(playingSeats);
    if (capacity === 0 || players.length !== playingSeats) return null;

    const anchor = players.find((p) => p.id === hostId) ?? players[0]!;
    const own: TeamNo = anchor.team === 2 ? 2 : 1;
    const other: TeamNo = own === 1 ? 2 : 1;
    const rest = players.filter((p) => p !== anchor);

    const splits = choose(rest, capacity - 1).map((mates) => {
        const withAnchor = [anchor, ...mates];
        const against = rest.filter((p) => !mates.includes(p));
        const odds = winProbability(withAnchor.map(shuffleStrength), against.map(shuffleStrength))!;
        const teams: Record<string, TeamNo> = {};
        for (const p of players) teams[p.id] = withAnchor.includes(p) ? own : other;
        return { teams, favourite: Math.max(odds.a, odds.b) };
    });

    const best = Math.min(...splits.map((s) => s.favourite));
    const isOn = (teams: Record<string, TeamNo>) => players.every((p) => p.team === teams[p.id]);
    const good = splits.filter((s) => s.favourite <= best + SHUFFLE_SLACK && !isOn(s.teams));
    // Empty only when the one good split is the one already on.
    if (good.length === 0) return { teams: splits.find((s) => isOn(s.teams))!.teams, same: true };
    return { teams: good[pick(good.length)]!.teams, same: false };
}

export type StartRefusal =
    | { code: 'start_missing_players'; have: number; need: number }
    | { code: 'start_player_without_team'; user_ids: string[] }
    | { code: 'start_uneven_teams'; team1: number; team2: number };

export interface StartCheck {
    competitive: boolean;
    playingSeats: number;
    players: readonly { id: string; team?: TeamNo | null }[];
    /** The host announced `room_teams`: he can read a refusal. */
    hostUnderstands: boolean;
    /** Every player announced `room_teams`: they can all pick a side. */
    teamsEnforced: boolean;
}

/**
 * Why a competitive room may not start yet, or null. In THIS order, and the launcher shows the
 * same one: a room that is not full cannot be judged on its teams; a player with no team cannot be
 * counted on either side.
 */
export function startRefusal(c: StartCheck): StartRefusal | null {
    if (!c.competitive || !c.hostUnderstands) return null;
    if (c.players.length < c.playingSeats) {
        return { code: 'start_missing_players', have: c.players.length, need: c.playingSeats };
    }
    if (teamCapacity(c.playingSeats) === 0 || !c.teamsEnforced) return null;
    const without = c.players.filter((p) => p.team !== 1 && p.team !== 2).map((p) => p.id);
    if (without.length > 0) return { code: 'start_player_without_team', user_ids: without };
    const t1 = c.players.filter((p) => p.team === 1).length;
    const t2 = c.players.filter((p) => p.team === 2).length;
    if (t1 !== t2) return { code: 'start_uneven_teams', team1: t1, team2: t2 };
    return null;
}

export interface OddsPlayer {
    id: string;
    team?: TeamNo | null;
    rating?: number;
    rd?: number;
    ratingTeam?: number;
    rdTeam?: number;
    /** Still being placed on the 1v1 / team ladder (src/elo/placement.ts); absent when unknown. */
    inPlacement?: boolean;
    inPlacementTeam?: boolean;
}

export interface RoomOdds {
    mode: 'default' | 'team';
    /** Team rooms: the chance of each team, whole percent; null while a team is empty. */
    teams: { '1': number; '2': number } | null;
    /** 1v1 rooms: each player's chance; null until both seats are taken. */
    players: Record<string, number> | null;
    /**
     * Why odds that would otherwise exist are not sent: `'placement'` — a player in the room is
     * still being placed on its ladder, and the odds would give his hidden rating back
     * (src/elo/placementPrivacy.ts). Absent whenever the odds are simply not computable yet (an
     * empty seat or team), so a launcher can tell "nothing to show yet" from "not shown on
     * purpose". A launcher older than the key just sees no odds, as it would for an empty seat.
     */
    hidden_reason?: 'placement' | 'private';
}

/**
 * The win probability a room shows, from Glicko (src/elo/glicko2.ts, winProbability). A player
 * whose rating is unknown is left out rather than counted as 1500: the odds would be invented.
 *
 * <p>Odds that exist are withheld when anybody in the room is still being placed on its ladder:
 * with two ratings on screen, the percentage solves for the third.</p>
 */
export function roomOdds(playingSeats: number, players: readonly OddsPlayer[]): RoomOdds {
    if (teamCapacity(playingSeats) > 0) {
        const side = (t: TeamNo) => players
            .filter((p) => p.team === t && p.ratingTeam !== undefined && p.rdTeam !== undefined)
            .map((p) => ({ rating: p.ratingTeam!, rd: p.rdTeam! }));
        const p = winProbability(side(1), side(2));
        if (p && players.some((x) => isRatingPrivate(x.id))) {
            return { mode: 'team', teams: null, players: null, hidden_reason: 'private' };
        }
        if (p && anyPlacing(players, 'team')) {
            return { mode: 'team', teams: null, players: null, hidden_reason: 'placement' };
        }
        return { mode: 'team', teams: p ? { '1': p.a, '2': p.b } : null, players: null };
    }
    const rated = players.filter((p) => p.rating !== undefined && p.rd !== undefined);
    if (playingSeats !== 2 || rated.length !== 2 || players.length !== 2) {
        return { mode: 'default', teams: null, players: null };
    }
    const [a, b] = rated as [OddsPlayer, OddsPlayer];
    const p = winProbability([{ rating: a.rating!, rd: a.rd! }], [{ rating: b.rating!, rd: b.rd! }]);
    // Two numbers and a percentage solve for the third: a private rating hides the odds too.
    if (p && players.some((x) => isRatingPrivate(x.id))) {
        return { mode: 'default', teams: null, players: null, hidden_reason: 'private' };
    }
    if (p && anyPlacing(players, 'default')) {
        return { mode: 'default', teams: null, players: null, hidden_reason: 'placement' };
    }
    return { mode: 'default', teams: null, players: p ? { [a.id]: p.a, [b.id]: p.b } : null };
}

/**
 * Whether the room's teams count at Start. Normally only when every player's launcher can pick
 * a side; in a tournament room ALWAYS, because the server seated everybody itself — so the
 * teams are frozen (and a recording that disagrees is `teams_mismatch`) even when an older
 * launcher is in the room.
 */
export function teamsEnforcedFor(sidesLocked: boolean, everyoneUnderstands: boolean): boolean {
    return sidesLocked || everyoneUnderstands;
}

/** The teams to freeze at Start, or null when the room did not use room teams. */
export function teamsAtStart(
    playingSeats: number,
    teamsEnforced: boolean,
    players: readonly { id: string; team?: TeamNo | null }[],
): Record<string, TeamNo> | null {
    if (teamCapacity(playingSeats) === 0 || !teamsEnforced) return null;
    const out: Record<string, TeamNo> = {};
    for (const p of players) {
        if (p.team !== 1 && p.team !== 2) return null;
        out[p.id] = p.team;
    }
    return out;
}
