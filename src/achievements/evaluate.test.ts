/**
 * The medal rules, pure (design 121). Run: `npm test`.
 *
 * Most cases are refusals: a medal handed out wrongly cannot be taken back by the code (they are
 * never lost), so what must NOT count is the part that matters — another game's wins, a farmed
 * rival, a crash void, a placement number, a tiny ladder.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, type EvalInput, type MatchRow } from './evaluate';
import { GENERAL_KEY, isGeneral, TAD_KEY } from './catalog';
import { AGE_FLOORS } from '../elo/ages';

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 9, 1);

let seq = 0;
function match(p: Partial<MatchRow> & { opp?: string; oppCiv?: string; oppRating?: number }): MatchRow {
    seq += 1;
    const { opp, oppCiv, oppRating, ...rest } = p;
    return {
        matchId: `m${seq}`,
        atMs: T0 + seq * 60_000,
        modKey: 'wol',
        mapName: 'amazonia',
        durationSeconds: 1500,
        rated: 0,
        unratedReason: 'not_competitive',
        decidedBy: null,
        ratingMode: 'default',
        eloFactor: null,
        lobbyId: `l${seq}`,
        gameRules: 0,
        rosterOk: true,
        team: 0,
        civ: 'British',
        result: 1,
        ratingBefore: null,
        ratingAfter: null,
        others: [{ userId: opp ?? `u${seq}`, team: 0, civ: oppCiv ?? 'Danes', result: 0, ratingBefore: oppRating ?? null }],
        ...rest,
    };
}

function input(matches: MatchRow[], extra: Partial<EvalInput> = {}): EvalInput {
    return {
        userId: 'me', nowMs: T0 + 400 * DAY, matches, hostedRooms: [], championOf: [], organiserOf: [],
        gamesPlayed: { default: 0, team: 0 }, ...extra,
    };
}

/** A medal where it is held: the general list, or the mod's when it is one of the mod's own (design 169). */
const item = (r: ReturnType<typeof evaluate>, mod: string, id: string) => r.get(isGeneral(id) ? GENERAL_KEY : mod)!.get(id)!;
const earned = (r: ReturnType<typeof evaluate>, mod: string, id: string) =>
    (r.get(isGeneral(id) ? GENERAL_KEY : mod)?.get(id)?.earned ?? []).length > 0;

test('the first match and the first win earn their medals', () => {
    const r = evaluate(input([match({})]));
    assert.ok(earned(r, 'wol', 'baptism_of_fire'));
    assert.ok(earned(r, 'wol', 'first_blood'));
    assert.ok(!earned(r, 'wol', 'veteran'));
    assert.equal(item(r, 'wol', 'veteran').value, 1);
});

test("THE_ONE_THAT_MATTERS: Wars of Liberty's wins count for nothing in TAD", () => {
    const rows = Array.from({ length: 12 }, () => match({}));
    const r = evaluate(input(rows));
    assert.equal(item(r, 'wol', 'mod_banner').value, 12);
    assert.ok(!r.has(TAD_KEY));
    const both = evaluate(input([...rows, match({ modKey: TAD_KEY })]));
    assert.equal(item(both, TAD_KEY, 'mod_banner').value, 1);
    // What does not ask for a mod adds them up, and is in neither.
    assert.equal(item(both, 'wol', 'conqueror').value, 13);
    assert.ok(!both.get('wol')!.has('conqueror') && !both.get(TAD_KEY)!.has('conqueror'));
});

test('a match that is not countable earns nothing', () => {
    const refused = [
        match({ lobbyId: null }),
        match({ durationSeconds: 120 }),
        match({ rosterOk: false }),
        match({ unratedReason: 'game_crashed' }),
        match({ unratedReason: 'duplicate_recording' }),
        match({ unratedReason: 'implausible_timing' }),
        match({ unratedReason: 'new_account_short' }),
        match({ unratedReason: 'contradicted_founding' }),
    ];
    const r = evaluate(input(refused));
    assert.ok(!earned(r, 'wol', 'baptism_of_fire'));
    assert.ok(!earned(r, 'wol', 'first_blood'));
});

test('at most three wins a day against the same rival count', () => {
    const rows = Array.from({ length: 6 }, () => match({ opp: 'friend' }));
    const r = evaluate(input(rows));
    assert.equal(item(r, 'wol', 'conqueror').value, 3);
    // Another day, three more.
    const next = Array.from({ length: 3 }, (_, i) => match({ opp: 'friend', atMs: T0 + DAY + i * 60_000 }));
    const r2 = evaluate(input([...rows, ...next]));
    assert.equal(item(r2, 'wol', 'conqueror').value, 6);
});

test('a rated win the ELO discounted below half earns no medal and breaks no streak', () => {
    const rows = [
        ...Array.from({ length: 4 }, () => match({})),
        match({ rated: 1, unratedReason: null, eloFactor: 0.4 }),
        match({}),
    ];
    const r = evaluate(input(rows));
    assert.equal(item(r, 'wol', 'conqueror').value, 5);
    assert.ok(earned(r, 'wol', 'unstoppable'));
});

test('a loss breaks the streak', () => {
    const rows = [match({}), match({}), match({}), match({}), match({ result: 0 }), match({})];
    assert.ok(!earned(evaluate(input(rows)), 'wol', 'unstoppable'));
});

test('Phoenix: a win right after three losses', () => {
    const rows = [match({ result: 0 }), match({ result: 0 }), match({ result: 0 }), match({})];
    assert.ok(earned(evaluate(input(rows)), 'wol', 'phoenix'));
    const notYet = [match({ result: 0 }), match({ result: 0 }), match({})];
    assert.ok(!earned(evaluate(input(notYet)), 'wol', 'phoenix'));
});

function rated(i: number, p: Partial<MatchRow> & { opp?: string; oppRating?: number } = {}): MatchRow {
    return match({ rated: 1, unratedReason: null, ratingAfter: 1500 + i, ratingBefore: 1500 + i - 1, ...p });
}

test('the ELO medals are locked while being placed', () => {
    const rows = Array.from({ length: 5 }, (_, i) => rated(i, { ratingAfter: 1900 }));
    const r = evaluate(input(rows, { gamesPlayed: { default: 5, team: 0 } }));
    const contender = item(r, 'wol', 'contender');
    assert.equal(contender.locked, 'placement');
    assert.equal(contender.value, undefined);
    assert.ok(!earned(r, 'wol', 'contender'));
});

test('reaching 1600 needs a WIN past placement', () => {
    const rows = [
        ...Array.from({ length: 10 }, (_, i) => rated(i)),
        rated(11, { result: 0, ratingAfter: 1650 }),
    ];
    const r = evaluate(input(rows, { gamesPlayed: { default: 11, team: 0 } }));
    assert.ok(!earned(r, 'wol', 'contender'));
    assert.equal(item(r, 'wol', 'contender').value, 1650);
    const won = evaluate(input([...rows, rated(12, { ratingAfter: 1610 })], { gamesPlayed: { default: 12, team: 0 } }));
    assert.ok(earned(won, 'wol', 'contender'));
    assert.ok(earned(won, 'wol', 'elite'), 'Industrial (1400) is below Imperial');
    assert.ok(!earned(won, 'wol', 'legend'));
});

test('a rank medal asks for the ELO at which the badge changes', () => {
    const floors = new Map<string, number>(AGE_FLOORS);
    const medals: Array<[string, string]> = [
        ['elite', 'industrial'], ['contender', 'imperial'], ['legend', 'sovereign'],
        ['old_guard', 'industrial'], ['vanguard', 'imperial'], ['high_command', 'sovereign'],
    ];
    const defs = evaluate(input([match({})])).get(GENERAL_KEY);
    for (const [id, age] of medals) assert.equal(defs?.get(id)?.goal, floors.get(age), id);
});

test('a rating reached in placement does not count', () => {
    const rows = [rated(1, { ratingAfter: 1700 }), ...Array.from({ length: 9 }, (_, i) => rated(i + 2, { ratingAfter: 1550 }))];
    const r = evaluate(input(rows, { gamesPlayed: { default: 10, team: 0 } }));
    assert.ok(!earned(r, 'wol', 'contender'));
});

test('Graduate is one placement across the mods, and is held once', () => {
    const rows = [
        ...Array.from({ length: 9 }, (_, i) => rated(i, { modKey: TAD_KEY })),
        rated(10, { modKey: 'wol' }),
    ];
    const r = evaluate(input(rows));
    assert.ok(earned(r, 'wol', 'graduate'));
    assert.ok(!r.get('wol')!.has('graduate') && !r.get(TAD_KEY)!.has('graduate'));
    assert.ok(!earned(evaluate(input(rows.slice(1))), 'wol', 'graduate'), 'nine are not a placement');
});

test('Giant Slayer: beating someone 200 above, never in placement', () => {
    const placed = Array.from({ length: 10 }, (_, i) => rated(i));
    const slay = rated(11, { ratingBefore: 1500, others: [{ userId: 'big', team: 0, civ: 'French', result: 0, ratingBefore: 1720 }] });
    assert.ok(earned(evaluate(input([...placed, slay])), 'wol', 'giant_slayer'));
    const early = rated(1, { ratingBefore: 1500, others: [{ userId: 'big', team: 0, civ: 'French', result: 0, ratingBefore: 1720 }] });
    assert.ok(!earned(evaluate(input([early])), 'wol', 'giant_slayer'));
});

test('Promotion and On Top need a table of ten', () => {
    const rows = [rated(1)];
    const small = evaluate(input(rows, { position: { default: { rank: 1, size: 4, rating: 1850 } } }));
    assert.equal(item(small, 'wol', 'promotion').earned.length, 0);
    assert.ok(!earned(small, 'wol', 'on_top'));
    const big = evaluate(input(rows, { position: { default: { rank: 1, size: 20, rating: 1850 } } }));
    assert.equal(item(big, 'wol', 'promotion').earned.length, 5);
    assert.ok(earned(big, 'wol', 'on_top'));
});

test('Promotion is cumulative: an industrial player holds colonial and fortress too', () => {
    const r = evaluate(input([rated(1)], { position: { default: { rank: 8, size: 20, rating: 1500 } } }));
    const tiers = item(r, 'wol', 'promotion').earned.map((e) => e.tier);
    assert.deepEqual(tiers, [1, 2, 3]);
});

test('Promotion follows the ELO, not the place: first with 1650 is Imperial, not Sovereign', () => {
    const r = evaluate(input([rated(1)], { position: { default: { rank: 1, size: 20, rating: 1650 } } }));
    assert.equal(item(r, 'wol', 'promotion').earned.length, 4);
});

test('a place on the ladder counts whatever the mod of the latest rated match', () => {
    const rows = [rated(1, { modKey: 'wol' }), rated(2, { modKey: TAD_KEY })];
    const r = evaluate(input(rows, { position: { default: { rank: 1, size: 20, rating: 1850 } } }));
    assert.equal(item(r, TAD_KEY, 'promotion').earned.length, 5);
    assert.ok(earned(r, TAD_KEY, 'on_top'));
    assert.ok(!r.get('wol')!.has('promotion') && !r.get(TAD_KEY)!.has('promotion'));
});

test("TAD's family medals and rivalries", () => {
    const rows = [
        match({ modKey: TAD_KEY, civ: 'Chinos', oppCiv: 'Japoneses' }),
        match({ modKey: TAD_KEY, civ: 'Japanese', oppCiv: 'British' }),
        match({ modKey: TAD_KEY, civ: 'Indians', oppCiv: 'Indians' }),
    ];
    const r = evaluate(input(rows));
    assert.ok(earned(r, TAD_KEY, 'asian_dynasties'));
    assert.ok(earned(r, TAD_KEY, 'duel_of_dynasties'));
    assert.ok(earned(r, TAD_KEY, 'clash_of_civilizations'));
    assert.ok(earned(r, TAD_KEY, 'mirror'));
    assert.ok(!earned(r, TAD_KEY, 'native_resistance'));
    assert.equal(item(r, TAD_KEY, 'complete_empire').value, 3);
});

test('the room rules decide the rule medals', () => {
    const r = evaluate(input([
        match({ modKey: TAD_KEY, gameRules: 5 }),
        match({ modKey: TAD_KEY, gameRules: 1 }),
    ]));
    assert.ok(earned(r, TAD_KEY, 'non_aggression_pact'));
    assert.ok(earned(r, TAD_KEY, 'long_treaty'));
    assert.ok(earned(r, TAD_KEY, 'classic'));
    assert.ok(!earned(r, TAD_KEY, 'king_of_the_hill'));
});

test('a match decided without its game finishing earns no duration medal', () => {
    const r = evaluate(input([match({ durationSeconds: 600, decidedBy: 'abandon' })]));
    assert.ok(!earned(r, 'wol', 'lightning_war'));
    assert.ok(earned(evaluate(input([match({ durationSeconds: 600 })])), 'wol', 'lightning_war'));
});

test('a team win is a win with a teammate', () => {
    const team = match({
        team: 1,
        others: [
            { userId: 'mate', team: 1, civ: 'Dutch', result: 1, ratingBefore: null },
            { userId: 'x', team: 2, civ: 'French', result: 0, ratingBefore: null },
            { userId: 'y', team: 2, civ: 'Spanish', result: 0, ratingBefore: null },
        ],
    });
    const r = evaluate(input([team]));
    assert.equal(item(r, 'wol', 'brothers_in_arms').value, 1);
    assert.equal(item(r, 'wol', 'diplomat').value, 2);
});

test('Host counts the rooms he opened, of every mod', () => {
    const rooms = Array.from({ length: 20 }, (_, i) => ({ modKey: 'wol', atMs: T0 + i, lobbyId: `r${i}` }));
    const r = evaluate(input([match({})], { hostedRooms: rooms }));
    assert.ok(earned(r, 'wol', 'host'));
    const half = evaluate(input([match({})], { hostedRooms: rooms.map((x, i) => (i % 2 ? { ...x, modKey: TAD_KEY } : x)) }));
    assert.ok(earned(half, 'wol', 'host'));
    // The mod of a room is free text: one that names the general list itself is no room of it.
    const claimed = evaluate(input([match({})], { hostedRooms: rooms.map((x, i) => (i ? x : { ...x, modKey: GENERAL_KEY })) }));
    assert.equal(item(claimed, 'wol', 'host').value, 19);
});

test('evaluating twice gives the same answer', () => {
    const rows = Array.from({ length: 8 }, () => match({}));
    const a = evaluate(input(rows));
    const b = evaluate(input(rows));
    const flat = (m: ReturnType<typeof evaluate>) => JSON.stringify([...m].map(([mod, list]) => [mod, [...list].map(([k, v]) => [k, v.earned])]));
    assert.equal(flat(a), flat(b));
});

// ---------------------------------------------------------------- the medals added on 2026-11-26

const side = (mine: boolean, n: number, prefix: string) => Array.from({ length: n }, (_, i) => ({
    userId: `${prefix}${i}`, team: mine ? 1 : 2, civ: 'French', result: mine ? 1 : 0, ratingBefore: null,
}));

test('Steadfast counts days, not matches', () => {
    const sameDay = Array.from({ length: 40 }, (_, i) => match({ atMs: T0 + i * 60_000, opp: `o${i}` }));
    assert.equal(item(evaluate(input(sameDay)), 'wol', 'steadfast').value, 1);
    const days = Array.from({ length: 30 }, (_, i) => match({ atMs: T0 + i * DAY }));
    assert.ok(earned(evaluate(input(days)), 'wol', 'steadfast'));
});

test('Invincible needs ten counted wins in a row', () => {
    const nine = Array.from({ length: 9 }, () => match({}));
    assert.ok(!earned(evaluate(input(nine)), 'wol', 'invincible'));
    assert.ok(earned(evaluate(input([...nine, match({})])), 'wol', 'invincible'));
});

test('Revenge: a 1v1 win against the player who beat you the last time', () => {
    assert.ok(earned(evaluate(input([match({ opp: 'r', result: 0 }), match({ opp: 'r' })])), 'wol', 'revenge'));
    // A win against someone else, or against a rival you had beaten: neither.
    assert.ok(!earned(evaluate(input([match({ opp: 'r', result: 0 }), match({ opp: 'other' })])), 'wol', 'revenge'));
    assert.ok(!earned(evaluate(input([match({ opp: 'r' }), match({ opp: 'r' })])), 'wol', 'revenge'));
    // A loss in a match that does not count is no grudge.
    assert.ok(!earned(evaluate(input([match({ opp: 'r', result: 0, durationSeconds: 60 }), match({ opp: 'r' })])), 'wol', 'revenge'));
});

test('Revenge is a 1v1 medal', () => {
    const others = [...side(true, 1, 'm'), ...side(false, 2, 'r')];
    const lost = match({ team: 1, result: 0, others: others.map((o) => ({ ...o, result: o.team === 1 ? 0 : 1 })) });
    const won = match({ team: 1, others });
    assert.ok(!earned(evaluate(input([lost, won])), 'wol', 'revenge'));
});

test('All-Rounder: a win in each of 1v1, 2v2 and 3v3', () => {
    const v2 = match({ team: 1, others: [...side(true, 1, 'a'), ...side(false, 2, 'b')] });
    const v3 = match({ team: 1, others: [...side(true, 2, 'c'), ...side(false, 3, 'd')] });
    const uneven = match({ team: 1, others: [...side(true, 1, 'e'), ...side(false, 3, 'f')] });
    assert.equal(item(evaluate(input([match({}), v2, uneven])), 'wol', 'all_rounder').value, 2);
    assert.ok(earned(evaluate(input([match({}), v2, v3])), 'wol', 'all_rounder'));
});

test('only matches the quick-match queue made count as quick matches', () => {
    const r = evaluate(input([match({}), match({ quickMatch: true })]));
    assert.ok(earned(r, 'wol', 'ready_for_battle'));
    assert.equal(item(r, 'wol', 'skirmisher').value, 1);
    assert.ok(!earned(evaluate(input([match({}), match({ quickMatch: true, result: 0 })])), 'wol', 'ready_for_battle'));
});

test('a continent needs a win with each of its civilizations', () => {
    const africa = ['Ethiopians', 'Egyptians', 'Zulu', 'Australians'].map((civ) => match({ civ }));
    assert.equal(item(evaluate(input(africa)), 'wol', 'africa_oceania').value, 4);
    assert.ok(earned(evaluate(input([...africa, match({ civ: 'Maori' })])), 'wol', 'africa_oceania'));
});

test('a historical war is won from either side, and only against the other', () => {
    const war = (civ: string, oppCiv: string, result = 1) => evaluate(input([match({ civ, oppCiv, result })]));
    assert.ok(earned(war('Paraguayans', 'Brazilians'), 'wol', 'war_triple_alliance'));
    assert.ok(earned(war('Uruguayans', 'Paraguayans'), 'wol', 'war_triple_alliance'));
    assert.ok(!earned(war('Argentines', 'Brazilians'), 'wol', 'war_triple_alliance'));
    assert.ok(!earned(war('Paraguayans', 'Brazilians', 0), 'wol', 'war_triple_alliance'));
    assert.ok(earned(war('Spanish', 'Mexicans'), 'wol', 'war_independence'));
    assert.ok(!earned(war('Spanish', 'Brazilians'), 'wol', 'war_independence'));
});

test('the tournament medals come from their events, of any mod', () => {
    const ev = [{ modKey: 'wol', atMs: T0, tournamentId: 't1' }];
    const r = evaluate(input([], { tournamentsPlayed: ev, finalistOf: ev }));
    assert.ok(earned(r, 'wol', 'in_the_bracket'));
    assert.ok(earned(r, 'wol', 'finalist'));
    assert.ok(!earned(r, 'wol', 'champion'));
    const other = evaluate(input([match({})], { tournamentsPlayed: ev.map((e) => ({ ...e, modKey: TAD_KEY })) }));
    assert.ok(earned(other, TAD_KEY, 'in_the_bracket'));
    assert.ok(!earned(other, TAD_KEY, 'finalist'));
});

// ---------------------------------------------------------------- the feats (platinum, 2026-11-26)

test('Number One is the first place of a table of ten, never the second or a small table', () => {
    const rows = [rated(1)];
    assert.ok(earned(evaluate(input(rows, { position: { default: { rank: 1, size: 12, rating: 1500 } } })), 'wol', 'number_one'));
    assert.ok(!earned(evaluate(input(rows, { position: { default: { rank: 2, size: 12, rating: 1500 } } })), 'wol', 'number_one'));
    assert.ok(!earned(evaluate(input(rows, { position: { default: { rank: 1, size: 9, rating: 1500 } } })), 'wol', 'number_one'));
    // Second place is still On Top.
    assert.ok(earned(evaluate(input(rows, { position: { default: { rank: 2, size: 12, rating: 1500 } } })), 'wol', 'on_top'));
});

test('Iron Streak counts competitive 1v1 wins only; a casual match neither adds nor breaks it', () => {
    const ten = Array.from({ length: 10 }, (_, i) => rated(i, { opp: `r${i}` }));
    const withCasuals = ten.flatMap((m, i) => (i === 4 ? [m, match({ result: 0 }), match({})] : [m]));
    const r = evaluate(input(withCasuals));
    assert.ok(earned(r, 'wol', 'iron_streak'));
    const nineAndCasual = [...ten.slice(0, 9), match({})];
    assert.equal(item(evaluate(input(nineAndCasual)), 'wol', 'iron_streak').value, 9);
    const broken = [...ten.slice(0, 5), rated(20, { result: 0 }), ...ten.slice(5)];
    assert.ok(!earned(evaluate(input(broken)), 'wol', 'iron_streak'));
});

test('a team win does not feed the 1v1 streak', () => {
    const rows = Array.from({ length: 10 }, (_, i) => rated(i, { ratingMode: 'team', opp: `t${i}` }));
    assert.ok(!earned(evaluate(input(rows)), 'wol', 'iron_streak'));
});

test('Triple Crown is the third tournament won, whatever its mod', () => {
    const ev = (n: number, mod = 'wol') => Array.from({ length: n }, (_, i) => ({ modKey: mod, atMs: T0 + i, tournamentId: `t${i}` }));
    const two = evaluate(input([match({})], { championOf: ev(2) }));
    assert.ok(earned(two, 'wol', 'champion'));
    assert.ok(!earned(two, 'wol', 'triple_crown'));
    assert.equal(item(two, 'wol', 'triple_crown').value, 2);
    const three = evaluate(input([match({})], { championOf: ev(3) }));
    assert.equal(item(three, 'wol', 'triple_crown').earned[0]!.tournamentId, 't2');
    assert.ok(earned(evaluate(input([match({})], { championOf: [...ev(2), ...ev(1, TAD_KEY)] })), 'wol', 'triple_crown'));
});

test('Living Legend counts the stored medals too, and never itself', () => {
    const goal = item(evaluate(input([match({})])), 'wol', 'living_legend').goal!;
    assert.equal(goal, 50);
    // One match earns two general medals; 48 stored ones bring it to 50.
    const stored = Array.from({ length: 48 }, (_, i) => `stored_${i}|0`);
    assert.ok(earned(evaluate(input([match({})], { held: { [GENERAL_KEY]: stored } })), 'wol', 'living_legend'));
    // Its own stored row does not count toward it.
    const withItself = [...stored.slice(0, 47), 'living_legend|0'];
    assert.ok(!earned(evaluate(input([match({})], { held: { [GENERAL_KEY]: withItself } })), 'wol', 'living_legend'));
    // A medal of a mod does not count: it asks for the general ones.
    assert.ok(!earned(evaluate(input([match({})], { held: { wol: stored } })), 'wol', 'living_legend'));
});

// ---------------------------------------------------------------- the medals of 2026-12-21 («Logros nuevos»)

const itemOf = (rows: MatchRow[], id: string, extra: Partial<EvalInput> = {}) => item(evaluate(input(rows, extra)), 'wol', id);
const times = (n: number, p: (i: number) => MatchRow): MatchRow[] => Array.from({ length: n }, (_, i) => p(i));

test('every new war is won by either side, and by nobody else', () => {
    const wars: Array<[string, string, string]> = [
        ['war_napoleonic', 'French', 'Spanish'], ['war_haitian_revolution', 'Haitians', 'French'],
        ['war_1812', 'United States', 'Canadians'], ['war_cisplatine', 'Argentines', 'Brazilians'],
        ['war_opium', 'French', 'Chinese'], ['war_french_intervention', 'French', 'Mexicans'],
        ['war_sino_japanese', 'Chinese', 'Japanese'], ['war_spanish_american', 'Spanish', 'United States'],
    ];
    for (const [id, one, other] of wars) {
        assert.ok(itemOf([match({ civ: one, oppCiv: other })], id).earned.length, id);
        assert.ok(itemOf([match({ civ: other, oppCiv: one })], id).earned.length, `${id}, the other side`);
        assert.ok(!itemOf([match({ civ: one, oppCiv: 'Danes' })], id).earned.length, id);
        assert.ok(!itemOf([match({ civ: one, oppCiv: other, result: 0 })], id).earned.length, `${id}, lost`);
    }
});

test('Historian asks every war of the group, stored ones included, and dates by the last', () => {
    const wars = ['war_triple_alliance', 'war_pacific', 'war_independence', 'war_crimean', 'war_mexican_american',
        'war_franco_prussian', 'war_anglo_zulu', 'war_russo_japanese', 'war_haitian_revolution', 'war_1812',
        'war_cisplatine', 'war_opium', 'war_french_intervention', 'war_sino_japanese', 'war_spanish_american'];
    const last = match({ civ: 'French', oppCiv: 'British' });
    const held = { wol: wars.map((w) => `${w}|0`) };
    assert.equal(itemOf([last], 'historian', { held }).earned.length, 1);
    const short = itemOf([match({})], 'historian', { held });
    assert.equal(short.earned.length, 0);
    assert.deepEqual([short.value, short.goal], [15, 16]);
});

test('Marathon is five matches of one day, not five matches', () => {
    assert.ok(itemOf(times(5, () => match({})), 'marathon').earned.length);
    const spread = times(5, (i) => match({ atMs: T0 + i * DAY }));
    assert.ok(!itemOf(spread, 'marathon').earned.length);
});

test('Year of Service counts months, not matches of a month', () => {
    const month = (i: number) => match({ atMs: Date.UTC(2026, i, 3, 12) });
    assert.ok(itemOf(times(12, month), 'year_of_service').earned.length);
    const eleven = itemOf([...times(11, month), month(0)], 'year_of_service');
    assert.ok(!eleven.earned.length);
    assert.equal(eleven.value, 11);
});

test('Perfect Placement: the ten of the ladder, all won, whatever their mods', () => {
    const ten = times(10, (i) => rated(i, { opp: `p${i}` }));
    assert.equal(itemOf(ten, 'perfect_placement').earned[0]!.matchId, ten[9]!.matchId);
    assert.ok(!itemOf(ten.slice(0, 9), 'perfect_placement').earned.length, 'nine are not a placement');
    assert.ok(!itemOf([...ten.slice(0, 4), rated(20, { result: 0 }), ...ten.slice(4)], 'perfect_placement').earned.length, 'one was lost');
    assert.ok(!itemOf(ten.map((m, i) => (i === 7 ? { ...m, eloFactor: 0.3 } : m)), 'perfect_placement').earned.length, 'a farmed one');
    const elsewhere = [...ten.slice(0, 9), { ...ten[9]!, modKey: TAD_KEY }];
    assert.ok(itemOf(elsewhere, 'perfect_placement').earned.length, 'the tenth was of another mod');
    // A loss after placement changes nothing.
    assert.ok(itemOf([...ten, rated(30, { result: 0 })], 'perfect_placement').earned.length);
});

test('The Return is a competitive win after thirty days without any match, of any game', () => {
    const old = match({ atMs: T0 });
    const back = (days: number, p: Partial<MatchRow> = {}) => rated(0, { atMs: T0 + days * DAY, ...p });
    assert.ok(itemOf([old, back(30)], 'the_return').earned.length);
    assert.ok(!itemOf([old, back(29)], 'the_return').earned.length);
    assert.ok(!itemOf([old, back(40, { result: 0 })], 'the_return').earned.length, 'lost');
    assert.ok(!itemOf([old, match({ atMs: T0 + 40 * DAY })], 'the_return').earned.length, 'casual');
    assert.ok(!itemOf([old, match({ atMs: T0 + 20 * DAY, modKey: TAD_KEY }), back(40)], 'the_return').earned.length, 'he played another game');
    assert.ok(!itemOf([back(40)], 'the_return').earned.length, 'a first match returns from nowhere');
});

test('Explorer is ten maps won; Home Turf is ten wins on one', () => {
    const day = (i: number, p: Partial<MatchRow>) => match({ atMs: T0 + i * DAY, ...p });
    const maps = times(10, (i) => day(i, { mapName: `map ${'abcdefghij'[i]}` }));
    assert.ok(itemOf(maps, 'explorer').earned.length);
    assert.ok(!itemOf(maps.map((m, i) => (i === 3 ? { ...m, result: 0 } : m)), 'explorer').earned.length);
    assert.equal(itemOf(maps, 'home_turf').value, 1);
    assert.ok(itemOf(times(10, (i) => day(i, {})), 'home_turf').earned.length);
});

test('Old Acquaintances is ten matches with ONE player, won or lost', () => {
    assert.ok(itemOf(times(10, (i) => match({ opp: 'friend', result: i % 2 })), 'old_acquaintances').earned.length);
    const two = itemOf(times(12, (i) => match({ opp: i % 2 ? 'one' : 'two', result: 0 })), 'old_acquaintances');
    assert.ok(!two.earned.length);
    assert.equal(two.value, 6);
});

test('Triple Threat is ten wins with each of three, not thirty with one', () => {
    const with10 = (civ: string) => times(10, () => match({ civ }));
    assert.ok(itemOf([...with10('Danes'), ...with10('Greeks'), ...with10('Swedes')], 'triple_threat').earned.length);
    const short = itemOf([...with10('Danes'), ...with10('Greeks'), ...with10('Swedes').slice(1)], 'triple_threat');
    assert.ok(!short.earned.length);
    assert.deepEqual([short.value, short.goal], [2, 3]);
    assert.ok(!itemOf(times(30, () => match({})), 'triple_threat').earned.length);
});

test('No Blockade is that rule alone; the treaty medals are the ones TAD has', () => {
    assert.ok(itemOf([match({ gameRules: 6 })], 'no_blockade').earned.length);
    assert.ok(!itemOf([match({ gameRules: 5 })], 'no_blockade').earned.length);
    assert.ok(itemOf([match({ gameRules: 5 })], 'long_treaty').earned.length);
    assert.ok(itemOf([match({ gameRules: 6 })], 'non_aggression_pact').earned.length);
    assert.ok(itemOf([match({ gameRules: 7 })], 'king_of_the_hill').earned.length);
    assert.ok(!itemOf([match({ gameRules: 1 })], 'non_aggression_pact').earned.length);
});

test('Welcome Party counts different players who were in placement in that competitive match', () => {
    const against = (id: string, inPlacement: boolean, p: Partial<MatchRow> = {}) =>
        rated(0, { others: [{ userId: id, team: 0, civ: 'Danes', result: 0, ratingBefore: 1500, inPlacement }], ...p });
    assert.ok(itemOf(times(5, (i) => against(`n${i}`, true)), 'welcome_party').earned.length);
    assert.equal(itemOf(times(5, () => against('same', true)), 'welcome_party').value, 1);
    assert.equal(itemOf(times(5, (i) => against(`n${i}`, i > 0)), 'welcome_party').value, 4);
    assert.equal(itemOf([against('a', true, { rated: 0, unratedReason: 'not_competitive' })], 'welcome_party').value, 0);
});

const run = (i: number, p: Partial<NonNullable<EvalInput['tournamentsPlayed']>[number]> = {}) =>
    ({ modKey: 'wol', atMs: T0 + i * DAY, finishedAtMs: T0 + i * DAY + 1, tournamentId: `t${i}`, players: 8, won: true, everyRoundPlayed: true, ...p });

test('Big Stage asks sixteen people', () => {
    assert.ok(itemOf([match({})], 'big_stage', { tournamentsPlayed: [run(1, { players: 16, won: false })] }).earned.length);
    assert.ok(!itemOf([match({})], 'big_stage', { tournamentsPlayed: [run(1, { players: 15 })] }).earned.length);
});

test('Flawless is a title with every round played', () => {
    assert.equal(itemOf([match({})], 'flawless', { tournamentsPlayed: [run(1, { everyRoundPlayed: false }), run(2)] }).earned[0]!.tournamentId, 't2');
    assert.ok(!itemOf([match({})], 'flawless', { tournamentsPlayed: [run(1, { won: false })] }).earned.length);
});

test('Back to Back: two in a row in the order they finished, and one lost between them breaks it', () => {
    const b2b = (runs: ReturnType<typeof run>[]) => itemOf([match({})], 'back_to_back', { tournamentsPlayed: runs }).earned;
    assert.equal(b2b([run(1), run(2)])[0]!.tournamentId, 't2');
    assert.equal(b2b([run(1), run(2, { won: false }), run(3)]).length, 0);
    assert.equal(b2b([run(1), run(2, { modKey: TAD_KEY })]).length, 1, 'two mods are still two in a row');
    assert.equal(b2b([run(1), run(2, { modKey: TAD_KEY, won: false }), run(3)]).length, 0, 'one lost in another mod breaks it too');
    // The one still being played has no place in the order yet.
    assert.equal(b2b([run(1), { ...run(2, { won: false }), finishedAtMs: undefined }, run(3)] as ReturnType<typeof run>[]).length, 1);
});

test('Patron is the third tournament organised; Organiser stays the first', () => {
    const ev = (n: number) => times(n, () => match({})).map((_, i) => ({ modKey: 'wol', atMs: T0 + i, tournamentId: `o${i}` }));
    assert.ok(!itemOf([match({})], 'patron', { organiserOf: ev(2) }).earned.length);
    assert.equal(itemOf([match({})], 'patron', { organiserOf: ev(2) }).value, 2);
    assert.equal(itemOf([match({})], 'patron', { organiserOf: ev(3) }).earned[0]!.tournamentId, 'o2');
    assert.ok(itemOf([match({})], 'organiser', { organiserOf: ev(1) }).earned.length);
});

test('Polymath asks a medal of every other group, and the last one dates it', () => {
    const one = ['baptism_of_fire', 'phoenix', 'ranked_debut', 'team_debut', 'lightning_war', 'host'].map((id) => `${id}|0`);
    // A single match that earns nothing new: the groups are all stored.
    assert.ok(itemOf([match({ result: 0 })], 'polymath', { held: { [GENERAL_KEY]: one } }).earned.length);
    const without = itemOf([match({ result: 0 })], 'polymath', { held: { [GENERAL_KEY]: one.filter((k) => !k.startsWith('host')) } });
    assert.ok(!without.earned.length);
    assert.deepEqual([without.value, without.goal], [5, 6]);
    // A feat is not one of the six: his own group is the one Polymath fills.
    const feat = [...one.filter((k) => !k.startsWith('host')), 'emperor|0'];
    assert.ok(!itemOf([match({ result: 0 })], 'polymath', { held: { [GENERAL_KEY]: feat } }).earned.length);
});

// ---------------------------------------------------------------- the general list and each mod's (design 169)

test('a streak of the general list follows every match; one of a mod is not broken elsewhere', () => {
    const rows = [match({}), match({}), match({}), match({ modKey: TAD_KEY, result: 0 }), match({}), match({})];
    assert.equal(itemOf(rows, 'unstoppable').value, 3);
    assert.ok(itemOf(rows.filter((m) => m.modKey === 'wol'), 'unstoppable').earned.length);
});

test('three wins a day against one rival, in each list on its own', () => {
    const rows = [...times(3, () => match({ opp: 'friend' })), ...times(3, () => match({ opp: 'friend', modKey: TAD_KEY }))];
    const r = evaluate(input(rows));
    assert.equal(item(r, 'wol', 'conqueror').value, 3);
    assert.equal(item(r, 'wol', 'mod_banner').value, 3);
    assert.equal(item(r, TAD_KEY, 'mod_banner').value, 3);
});

test('Complete Collection is every other medal of the mod, Historian among them', () => {
    const own = [...evaluate(input([match({})])).get('wol')!.keys()].filter((id) => id !== 'mod_complete' && id !== 'mod_first');
    const held = (ids: string[]) => ({ held: { wol: ids.map((id) => `${id}|0`) } });
    assert.equal(own.length, 37);
    assert.ok(itemOf([match({})], 'mod_complete', held(own)).earned.length);
    const short = itemOf([match({})], 'mod_complete', held(own.filter((id) => id !== 'virtuoso')));
    assert.ok(!short.earned.length);
    assert.deepEqual([short.value, short.goal], [37, 38]);
    // Historian falls out of the wars he holds, and counts in the same pass.
    assert.ok(itemOf([match({})], 'mod_complete', held(own.filter((id) => id !== 'historian'))).earned.length);
});
