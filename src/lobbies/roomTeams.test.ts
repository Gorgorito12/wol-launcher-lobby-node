/**
 * Teams in the room: who may move whom, when a competitive room may start, and its odds.
 * Run: `npm test`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    parseTeam, resolveTeamEdit, roomOdds, shuffleStrength, shuffleTeams, SHUFFLE_SLACK, startRefusal, swapRefusal,
    teamActionRefusal, teamCapacity, teamsAtStart, teamsEnforcedFor, teamsFit, validateTeamChange,
    type ShufflePlayer, type TeamNo,
} from './roomTeams';
import { DEFAULT_RATING, DEFAULT_RD, winProbability } from '../elo/glicko2';

const members = {
    host: { team: 1 as const, role: 'player' },
    ana: { team: 1 as const, role: 'player' },
    luis: { team: null, role: 'player' },
    spec: { team: null, role: 'spectator' },
};

test('only 2v2 and 3v3 rooms have teams', () => {
    assert.equal(teamCapacity(2), 0);
    assert.equal(teamCapacity(4), 2);
    assert.equal(teamCapacity(6), 3);
    assert.equal(teamCapacity(5), 0);
});

test('a player picks his own team; the host may move anybody; nobody else may', () => {
    const base = { hostId: 'host', playingSeats: 4, members, inGame: false };
    assert.equal(validateTeamChange({ ...base, actorId: 'luis', targetId: 'luis', team: 2 }), null);
    assert.equal(validateTeamChange({ ...base, actorId: 'host', targetId: 'luis', team: 2 }), null);
    assert.equal(validateTeamChange({ ...base, actorId: 'ana', targetId: 'luis', team: 2 }), 'forbidden');
});

test('refusals: full team, spectators, bad value, mid-game, no teams in a 1v1', () => {
    const base = { hostId: 'host', playingSeats: 4, members, inGame: false };
    assert.equal(validateTeamChange({ ...base, actorId: 'luis', targetId: 'luis', team: 1 }), 'team_full');
    assert.equal(validateTeamChange({ ...base, actorId: 'host', targetId: 'spec', team: 2 }), 'spectator_no_team');
    assert.equal(validateTeamChange({ ...base, actorId: 'luis', targetId: 'luis', team: undefined }), 'bad_team');
    assert.equal(validateTeamChange({ ...base, actorId: 'luis', targetId: 'luis', team: 2, inGame: true }), 'game_in_progress');
    assert.equal(validateTeamChange({ ...base, actorId: 'luis', targetId: 'luis', team: 2, playingSeats: 2 }), 'team_not_supported');
    assert.equal(validateTeamChange({ ...base, actorId: 'host', targetId: 'ghost', team: 2 }), 'not_in_room');
    // Leaving the teams is always allowed.
    assert.equal(validateTeamChange({ ...base, actorId: 'ana', targetId: 'ana', team: null }), null);
});

test('parseTeam accepts 1, 2 and null and nothing else', () => {
    assert.equal(parseTeam(1), 1);
    assert.equal(parseTeam('2'), 2);
    assert.equal(parseTeam(null), null);
    assert.equal(parseTeam(3), undefined);
    assert.equal(parseTeam(undefined), undefined);
});

test('THE ONE THAT MATTERS: start refusals, in order — missing players, no team, uneven', () => {
    const base = { competitive: true, playingSeats: 4, hostUnderstands: true, teamsEnforced: true };
    assert.deepEqual(
        startRefusal({ ...base, players: [{ id: 'a', team: null }, { id: 'b', team: 1 }, { id: 'c', team: 1 }] }),
        { code: 'start_missing_players', have: 3, need: 4 },
        'a room that is not full is refused before anything else');
    assert.deepEqual(
        startRefusal({ ...base, players: [{ id: 'a', team: null }, { id: 'b', team: 1 }, { id: 'c', team: 1 }, { id: 'd', team: 1 }] }),
        { code: 'start_player_without_team', user_ids: ['a'] },
        'then somebody with no team, even though the teams are also uneven');
    assert.deepEqual(
        startRefusal({ ...base, players: [{ id: 'a', team: 1 }, { id: 'b', team: 1 }, { id: 'c', team: 1 }, { id: 'd', team: 2 }] }),
        { code: 'start_uneven_teams', team1: 3, team2: 1 });
    assert.equal(
        startRefusal({ ...base, players: [{ id: 'a', team: 1 }, { id: 'b', team: 2 }, { id: 'c', team: 1 }, { id: 'd', team: 2 }] }),
        null);
});

test('casual rooms start as they always did, uneven or not', () => {
    assert.equal(startRefusal({
        competitive: false, playingSeats: 4, hostUnderstands: true, teamsEnforced: true,
        players: [{ id: 'a', team: 1 }, { id: 'b', team: 1 }, { id: 'c', team: 1 }],
    }), null);
});

test('older launchers are never asked for what they cannot do', () => {
    // A player without room-teams support: the team checks do not apply, only the headcount.
    const players = [{ id: 'a', team: null }, { id: 'b', team: null }, { id: 'c', team: null }, { id: 'd', team: null }];
    assert.equal(startRefusal({ competitive: true, playingSeats: 4, hostUnderstands: true, teamsEnforced: false, players }), null);
    // An old HOST cannot read a refusal at all: nothing is refused.
    assert.equal(startRefusal({ competitive: true, playingSeats: 4, hostUnderstands: false, teamsEnforced: false,
        players: players.slice(0, 2) }), null);
});

test('a competitive 1v1 needs both seats taken', () => {
    assert.deepEqual(
        startRefusal({ competitive: true, playingSeats: 2, hostUnderstands: true, teamsEnforced: true, players: [{ id: 'a' }] }),
        { code: 'start_missing_players', have: 1, need: 2 });
});

test('the odds: per player in a 1v1, per team in a team room, null until both sides exist', () => {
    const one = roomOdds(2, [{ id: 'a', rating: 1700, rd: 80 }, { id: 'b', rating: 1500, rd: 80 }]);
    assert.equal(one.mode, 'default');
    assert.ok(one.players!.a! > 50 && one.players!.a! + one.players!.b! === 100);
    assert.equal(roomOdds(2, [{ id: 'a', rating: 1700, rd: 80 }]).players, null);

    const teams = roomOdds(4, [
        { id: 'a', team: 1, ratingTeam: 1500, rdTeam: 100 },
        { id: 'b', team: 2, ratingTeam: 1500, rdTeam: 100 },
        { id: 'c', team: null, ratingTeam: 2000, rdTeam: 100 },
    ]);
    assert.deepEqual(teams.teams, { '1': 50, '2': 50 }, 'a player with no team does not count');
    assert.equal(roomOdds(4, [{ id: 'a', team: 1, ratingTeam: 1500, rdTeam: 100 }]).teams, null);
});

test('THE ONE THAT MATTERS: no odds while a player is being placed — they would give his rating back', () => {
    // 1v1: Pedro is 3 matches into placement. With Ana's 1610 on screen, 31 % solves for his 1380.
    const one = roomOdds(2, [
        { id: 'ana', rating: 1610, rd: 80, inPlacement: false },
        { id: 'pedro', rating: 1380, rd: 210, inPlacement: true },
    ]);
    assert.equal(one.players, null);
    assert.equal(one.teams, null);
    assert.equal(one.hidden_reason, 'placement');
    assert.ok(!JSON.stringify(one).includes('1380'));

    // Teams: one member placing on the TEAM ladder hides both sides.
    const teams = roomOdds(4, [
        { id: 'a', team: 1, ratingTeam: 1500, rdTeam: 100, inPlacementTeam: false },
        { id: 'b', team: 1, ratingTeam: 1550, rdTeam: 100, inPlacementTeam: true },
        { id: 'c', team: 2, ratingTeam: 1500, rdTeam: 100, inPlacementTeam: false },
        { id: 'd', team: 2, ratingTeam: 1500, rdTeam: 100, inPlacementTeam: false },
    ]);
    assert.equal(teams.teams, null);
    assert.equal(teams.hidden_reason, 'placement');
});

test('the odds are hidden only on purpose: an empty seat is "nothing yet", never "placement"', () => {
    const waiting = roomOdds(2, [{ id: 'pedro', rating: 1380, rd: 210, inPlacement: true }]);
    assert.equal(waiting.players, null);
    assert.equal(waiting.hidden_reason, undefined);
    const emptyTeam = roomOdds(4, [{ id: 'b', team: 1, ratingTeam: 1550, rdTeam: 100, inPlacementTeam: true }]);
    assert.equal(emptyTeam.hidden_reason, undefined);
});

test('placing on the OTHER ladder does not hide a room\'s odds', () => {
    const one = roomOdds(2, [
        { id: 'ana', rating: 1610, rd: 80, inPlacement: false, inPlacementTeam: true },
        { id: 'luis', rating: 1550, rd: 90, inPlacement: false, inPlacementTeam: true },
    ]);
    assert.ok(one.players);
    assert.equal(one.hidden_reason, undefined);
});

test('the teams frozen at Start, or null when the room did not use them', () => {
    assert.deepEqual(teamsAtStart(4, true, [{ id: 'a', team: 1 }, { id: 'b', team: 2 }]), { a: 1, b: 2 });
    assert.equal(teamsAtStart(2, true, [{ id: 'a', team: 1 }, { id: 'b', team: 2 }]), null);
    assert.equal(teamsAtStart(4, false, [{ id: 'a', team: 1 }, { id: 'b', team: 2 }]), null);
    assert.equal(teamsAtStart(4, true, [{ id: 'a', team: 1 }, { id: 'b', team: null }]), null);
});

// ---------------------------------------------------------------- tournament rooms

const bracketSides = { host: 1 as const, ana: 1 as const, luis: 2 as const, pedro: 2 as const };
const tournamentMembers = {
    host: { team: 1 as const, role: 'player' },
    ana: { team: 1 as const, role: 'player' },
    luis: { team: 2 as const, role: 'player' },
    pedro: { team: 2 as const, role: 'player' },
};

test('THE ONE THAT MATTERS: in a tournament room nobody leaves his entrant\'s side, not even moved by the host', () => {
    const base = {
        hostId: 'host', playingSeats: 4, members: tournamentMembers, inGame: false, lockedSides: bracketSides,
    };
    // Crossing to the other entrant's side, by himself or by the host.
    assert.equal(validateTeamChange({ ...base, actorId: 'luis', targetId: 'luis', team: 1 }), 'tournament_side_locked');
    assert.equal(validateTeamChange({ ...base, actorId: 'host', targetId: 'luis', team: 1 }), 'tournament_side_locked');
    assert.equal(validateTeamChange({ ...base, actorId: 'host', targetId: 'host', team: 2 }), 'tournament_side_locked');
    // Leaving the teams is no way out either: a player with no side cannot be counted.
    assert.equal(validateTeamChange({ ...base, actorId: 'ana', targetId: 'ana', team: null }), 'tournament_side_locked');
    // And somebody the bracket does not know has no side to take.
    assert.equal(
        validateTeamChange({
            ...base, members: { ...tournamentMembers, ghost: { team: null, role: 'player' } },
            actorId: 'host', targetId: 'ghost', team: 1,
        }),
        'tournament_side_locked');
});

test('the side the bracket gave is accepted, even when that side is "full" of its own entrant', () => {
    const base = {
        hostId: 'host', playingSeats: 4, members: tournamentMembers, inGame: false, lockedSides: bracketSides,
    };
    assert.equal(validateTeamChange({ ...base, actorId: 'luis', targetId: 'luis', team: 2 }), null);
    assert.equal(validateTeamChange({ ...base, actorId: 'host', targetId: 'pedro', team: 2 }), null);
});

test('a room without a lock behaves exactly as before', () => {
    const base = { hostId: 'host', playingSeats: 4, members, inGame: false };
    for (const lockedSides of [undefined, null]) {
        assert.equal(validateTeamChange({ ...base, lockedSides, actorId: 'luis', targetId: 'luis', team: 2 }), null);
        assert.equal(validateTeamChange({ ...base, lockedSides, actorId: 'ana', targetId: 'ana', team: null }), null);
    }
});

test('an id every object answers to is nobody in the room', () => {
    // members['__proto__'] is truthy on a plain object, and the caller writes `team` on what it gets:
    // on every object in the process.
    const base = { hostId: 'host', playingSeats: 4, members, inGame: false, actorId: 'host', team: 1 as const };
    for (const targetId of ['__proto__', 'constructor', 'toString']) {
        assert.equal(validateTeamChange({ ...base, targetId }), 'not_in_room', targetId);
    }
});

test('a tournament room freezes its teams even with an older launcher present', () => {
    // An older launcher cannot pick a side, so an ordinary room with one in it skips the teams.
    assert.equal(teamsEnforcedFor(false, false), false);
    assert.equal(teamsEnforcedFor(false, true), true);
    // A tournament room seated everybody itself, so its teams count regardless — which is what
    // lets a recording whose sides differ be caught as `teams_mismatch`.
    assert.equal(teamsEnforcedFor(true, false), true);
    const players = Object.entries(bracketSides).map(([id, team]) => ({ id, team }));
    assert.deepEqual(teamsAtStart(4, teamsEnforcedFor(true, false), players), bracketSides);
});

// ---------------------------------------------------------------- shuffling (design 162)

/** Somebody the team ladder has placed. */
const placed = (id: string, rating: number, team: TeamNo | null = null): ShufflePlayer =>
    ({ id, team, ratingTeam: rating, rdTeam: 72, gamesPlayedTeam: 20, inPlacementTeam: false });

/** The favourite's percentage of a split, worked out apart from the code under test. */
function favouriteOf(players: readonly ShufflePlayer[], teams: Readonly<Record<string, TeamNo>>): number {
    const side = (t: TeamNo) => players.filter((p) => teams[p.id] === t).map(shuffleStrength);
    const p = winProbability(side(1), side(2))!;
    return Math.max(p.a, p.b);
}

/** Every way to seat them, both numberings included. */
function everySplit(players: readonly ShufflePlayer[]): Record<string, TeamNo>[] {
    const out: Record<string, TeamNo>[] = [];
    for (let bits = 0; bits < 2 ** players.length; bits++) {
        const teams = Object.fromEntries(players.map((p, i) => [p.id, ((bits >> i) & 1) + 1])) as Record<string, TeamNo>;
        if (Object.values(teams).filter((t) => t === 1).length === players.length / 2) out.push(teams);
    }
    return out;
}

const four = [placed('a', 1480), placed('b', 1700), placed('c', 1560), placed('d', 1300)];
const sit = (players: readonly ShufflePlayer[], teams: Readonly<Record<string, TeamNo>>) =>
    players.map((p) => ({ ...p, team: teams[p.id] }));

test('THE ONE THAT MATTERS: the shuffle gives the even split, by the numbers of the design', () => {
    // 1480 + 1560 against 1700 + 1300 is 53 to 47; the other two are 71 and 79 for the favourite.
    assert.deepEqual(everySplit(four).filter((t) => t.a === 1).map((t) => favouriteOf(four, t)).sort(), [53, 71, 79]);
    for (let i = 0; i < 20; i++) {
        assert.deepEqual(shuffleTeams(4, four, 'a'), { teams: { a: 1, b: 2, c: 1, d: 2 }, same: false });
    }
});

test('with one even split already on, nothing moves and it says so, however often it is asked', () => {
    const on = sit(four, { a: 1, b: 2, c: 1, d: 2 });
    for (let i = 0; i < 20; i++) {
        assert.deepEqual(shuffleTeams(4, on, 'a'), { teams: { a: 1, b: 2, c: 1, d: 2 }, same: true });
    }
    // With the lopsided one on, it is replaced.
    assert.equal(shuffleTeams(4, sit(four, { a: 1, b: 1, c: 2, d: 2 }), 'a')!.same, false);
});

test('never a split more than five points from the most even, whoever is in the room and whatever is drawn', () => {
    let seed = 7;
    const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    for (let round = 0; round < 300; round++) {
        const size = round % 2 === 0 ? 4 : 6;
        const players = Array.from({ length: size }, (_, i) => placed(`p${i}`, 1000 + Math.floor(next() * 1000)));
        const seated = round % 3 === 0 ? players : sit(players, everySplit(players)[Math.floor(next() * 6)]!);
        const best = Math.min(...everySplit(players).map((t) => favouriteOf(players, t)));
        for (const draw of [0, 0.5, 0.999]) {
            const r = shuffleTeams(size, seated, 'p0', (n) => Math.floor(draw * n))!;
            assert.ok(favouriteOf(players, r.teams) <= best + SHUFFLE_SLACK, `round ${round}`);
            const moved = seated.some((p) => p.team !== r.teams[p.id]);
            assert.equal(moved, !r.same, 'the one already on comes back only as `same`');
            assert.equal(Object.values(r.teams).filter((t) => t === 1).length, size / 2);
        }
    }
});

test('a 3v3 of equals varies, and never repeats the one before', () => {
    let players = Array.from({ length: 6 }, (_, i) => placed(`p${i}`, 1500));
    const seen = new Set<string>();
    for (let i = 0; i < 60; i++) {
        const r = shuffleTeams(6, players, 'p0')!;
        assert.equal(r.same, false);
        seen.add(JSON.stringify(r.teams));
        players = sit(players, r.teams);
    }
    assert.ok(seen.size > 5, `only ${seen.size} different line-ups in 60 shuffles`);
});

test('whoever the team ladder has not placed counts with his 1v1', () => {
    const solo = { rating: 1700, rd: 72 };
    // Three team matches: his team rating is on the move and hidden, so it is not what he is.
    assert.deepEqual(shuffleStrength({ id: 'b', ...solo, ratingTeam: 1200, rdTeam: 300, gamesPlayedTeam: 3, inPlacementTeam: true }), solo);
    // None at all: 1500 is where everybody starts, not something he played to.
    assert.deepEqual(shuffleStrength({ id: 'b', ...solo, ratingTeam: 1500, rdTeam: 500, gamesPlayedTeam: 0, inPlacementTeam: false }), solo);
    assert.deepEqual(shuffleStrength({ id: 'b', ...solo, ratingTeam: 1200, rdTeam: 80, gamesPlayedTeam: 5, inPlacementTeam: false }),
        { rating: 1200, rd: 80 }, 'placed: his team rating');
    assert.deepEqual(shuffleStrength({ id: 'b' }), { rating: DEFAULT_RATING, rd: DEFAULT_RD }, 'nothing known');
    // And it is what decides: with 1200 for b the even split would be another one.
    const b = { ...placed('b', 1200), ...solo, gamesPlayedTeam: 3, inPlacementTeam: true };
    assert.deepEqual(shuffleTeams(4, [four[0]!, b, four[2]!, four[3]!], 'a')!.teams, { a: 1, b: 2, c: 1, d: 2 });
});

test('the host stays on his side; without one he takes the first', () => {
    const equals = ['a', 'b', 'c', 'd'].map((id) => placed(id, 1500));
    for (let i = 0; i < 20; i++) {
        assert.equal(shuffleTeams(4, sit(equals, { a: 2, b: 1, c: 1, d: 2 }), 'a')!.teams.a, 2);
        assert.equal(shuffleTeams(4, equals, 'c')!.teams.c, 1);
        // The host is only watching: the first player stands in, so the numbers do not flip either.
        assert.equal(shuffleTeams(4, sit(equals, { a: 2, b: 1, c: 1, d: 2 }), 'caster')!.teams.a, 2);
    }
});

test('no shuffle without a full room, or without teams', () => {
    assert.equal(shuffleTeams(4, four.slice(0, 3), 'a'), null);
    assert.equal(shuffleTeams(6, four, 'a'), null);
    assert.equal(shuffleTeams(2, four.slice(0, 2), 'a'), null);
});

// ---------------------------------------------------------------- moving several, swapping

const seated = {
    host: { team: 1 as const, role: 'player' },
    ana: { team: 1 as const, role: 'player' },
    luis: { team: 2 as const, role: 'player' },
    sara: { team: 2 as const, role: 'player' },
    spec: { team: null, role: 'spectator' },
};

test('several at once: all of it or none, judged by where everybody ends up', () => {
    // Two full teams trade a player: no single move of this could go through by itself.
    assert.deepEqual(resolveTeamEdit({ ana: 2, luis: 1 }, seated, 4), { teams: { host: 1, ana: 2, luis: 1, sara: 2 } });
    assert.deepEqual(resolveTeamEdit({ ana: 2 }, seated, 4), { error: 'team_full' });
    assert.deepEqual(resolveTeamEdit({ ana: null }, seated, 4), { teams: { host: 1, ana: null, luis: 2, sara: 2 } });
    assert.deepEqual(resolveTeamEdit({ ana: 2, luis: 1, gone: 1 }, seated, 4), { error: 'not_in_room' });
    assert.deepEqual(resolveTeamEdit({ spec: 1 }, seated, 4), { error: 'spectator_no_team' });
    assert.deepEqual(resolveTeamEdit({ ana: 3 }, seated, 4), { error: 'bad_team' });
    for (const bad of [null, undefined, 'x', [1, 2]]) assert.deepEqual(resolveTeamEdit(bad, seated, 4), { error: 'bad_team' });
    assert.deepEqual(resolveTeamEdit(JSON.parse('{"__proto__": 1}'), seated, 4), { error: 'not_in_room' });
});

test('a swap is between two players of different teams', () => {
    const withLoose = { ...seated, loose: { team: null, role: 'player' } };
    assert.equal(swapRefusal('ana', 'luis', withLoose), null);
    assert.equal(swapRefusal('ana', 'host', withLoose), 'bad_team', 'same team');
    assert.equal(swapRefusal('ana', 'ana', withLoose), 'bad_team');
    assert.equal(swapRefusal('ana', 'loose', withLoose), 'bad_team', 'he has no place to give');
    assert.equal(swapRefusal('loose', 'luis', withLoose), 'forbidden');
    assert.equal(swapRefusal('ana', 'spec', withLoose), 'spectator_no_team');
    assert.equal(swapRefusal('ana', 'gone', withLoose), 'not_in_room');
});

test('what the new team frames share is refused in this order', () => {
    const fine = { actorId: 'h', hostId: 'h', hostOnly: true, inGame: false, playingSeats: 4, tournament: false, quickMatch: false };
    assert.equal(teamActionRefusal(fine), null);
    assert.equal(teamActionRefusal({ ...fine, actorId: 'x', hostOnly: false }), null, 'a swap is anybody\'s');
    assert.equal(teamActionRefusal({ ...fine, actorId: 'x', inGame: true, playingSeats: 2, tournament: true }), 'forbidden');
    assert.equal(teamActionRefusal({ ...fine, inGame: true, playingSeats: 2, tournament: true }), 'game_in_progress');
    assert.equal(teamActionRefusal({ ...fine, playingSeats: 2, tournament: true }), 'team_not_supported');
    assert.equal(teamActionRefusal({ ...fine, tournament: true }), 'tournament_side_locked');
    assert.equal(teamActionRefusal({ ...fine, quickMatch: true }), 'team_not_supported');
});

test('the teams survive a change of size while both fit in it', () => {
    const two = [{ team: 1 as const }, { team: 1 as const }, { team: 2 as const }, { team: 2 as const }];
    const three = [{ team: 1 as const }, { team: 1 as const }, { team: 1 as const }, { team: 2 as const }];
    assert.equal(teamsFit(6, two), true, '2v2 to 3v3');
    assert.equal(teamsFit(4, three), false, 'three on one side of a 2v2');
    assert.equal(teamsFit(4, two), true);
    assert.equal(teamsFit(2, two), false, 'a 1v1 has no teams');
    assert.equal(teamsFit(8, two), false);
});
