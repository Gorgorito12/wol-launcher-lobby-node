/**
 * The shape of a room, by the one rule that creates it and changes it, and what `room_settings`
 * would leave. The frames are in roomEdit.test.ts. Run: `npm test`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanRoomTitle, resolveRoomShape } from './create';
import { awaitsResult, planRoomSettings, type RoomSettings, type SettingsAsk } from './roomSettings';

const limits = { lobbyMaxPlayers: 8, rankedModIds: ['*'], modId: 'wol' };

test('the shape of a room: seats, watchers, kind and rules are decided together', () => {
    const shape = (asked: object, more = {}) => resolveRoomShape(asked, { ...limits, bound: false, ...more });
    assert.deepEqual(shape({ maxPlayers: 5, spectatorSlots: 1, competitive: true, gameRules: 5 }),
        { maxPlayers: 5, spectatorSlots: 1, playingSeats: 4, competitive: true, gameRules: 0 },
        'a 2v2 with a caster is competitive, and competitive plays Standard');
    assert.equal(shape({ maxPlayers: 8, competitive: true }).competitive, false, 'no format has eight');
    assert.equal(shape({ maxPlayers: 4, competitive: true }, { rankedModIds: ['other'] }).competitive, false);
    assert.equal(shape({ maxPlayers: 4, gameRules: 5 }).gameRules, 5);
    assert.equal(shape({ maxPlayers: 4, gameRules: 5 }, { bound: true }).gameRules, 0);
    // Exactly what creating a room has always done with what it was not given, or given wrong.
    assert.equal(shape({}).maxPlayers, 8);
    assert.equal(shape({ maxPlayers: NaN }).maxPlayers, 8);
    assert.equal(shape({ maxPlayers: 99 }).maxPlayers, 8);
    assert.equal(shape({ maxPlayers: 0 }).maxPlayers, 2);
    assert.equal(shape({ maxPlayers: 4, competitive: 'yes' }).competitive, false);
});

test('one rule for a title', () => {
    assert.equal(cleanRoomTitle('  Sala  '), 'Sala');
    assert.equal(cleanRoomTitle('ab'), null);
    assert.equal(cleanRoomTitle(undefined), null);
    assert.equal(cleanRoomTitle('x'.repeat(200))!.length, 80);
    assert.equal(cleanRoomTitle('x'.repeat(200), 120)!.length, 120);
});

const room: RoomSettings = {
    title: 'Sala', maxPlayers: 4, spectatorSlots: 0, competitive: true, gameRules: 0, friendsOnly: false, passwordHash: null,
};
const ask = (asked: object, more: Partial<SettingsAsk> = {}) => planRoomSettings({
    asked: asked as Record<string, unknown>, passwordHash: undefined, now: room, limits,
    inside: { playing: 4, watching: 0 }, notUpdated: [], ...more,
});
const plan = (asked: object, more: Partial<SettingsAsk> = {}) => {
    const r = ask(asked, more);
    assert.ok('plan' in r, JSON.stringify(r));
    return r.plan;
};

test('a field that is missing or malformed is not touched', () => {
    for (const asked of [{}, { title: null }, { max_players: '6', competitive: 'no', game_rules: null, friends_only: 1 }]) {
        const p = plan(asked);
        assert.deepEqual(p.next, room);
        assert.deepEqual(p.changed, []);
        assert.equal(p.shapeChanged, false);
    }
    assert.deepEqual(plan({ title: 'Otra' }).changed, ['title']);
    // The operator narrowed the ranked mods after this room opened: a rename must not demote it.
    assert.equal(plan({ title: 'Otra' }, { limits: { ...limits, rankedModIds: [] } }).next.competitive, true);
});

test('what changed is what the server granted, not what was asked', () => {
    const casual = { ...room, competitive: false, gameRules: 5 };
    assert.deepEqual(plan({ competitive: true }, { now: casual }).changed, ['competitive', 'game_rules'],
        'competitive plays Standard, and the room is told');
    const p = plan({ competitive: true }, { now: casual, limits: { ...limits, rankedModIds: [] } });
    assert.equal(p.next.competitive, false);
    assert.deepEqual(p.changed, []);
    assert.deepEqual(plan({ max_players: 8 }).changed, ['max_players', 'competitive'], 'eight cannot be competitive');
});

test('nobody is put out: by role, and with the numbers', () => {
    assert.deepEqual(ask({ max_players: 2 }), { refusal: { code: 'room_too_small', have: 4, need: 2, role: 'player' } });
    assert.equal(plan({ max_players: 2 }, { inside: { playing: 2, watching: 0 } }).playingSeats, 2);
    const withCaster = { now: { ...room, maxPlayers: 5, spectatorSlots: 1 }, inside: { playing: 3, watching: 1 } };
    assert.deepEqual(ask({ max_players: 4, spectator_slots: 0 }, withCaster),
        { refusal: { code: 'room_too_small', have: 1, need: 0, role: 'spectator' } });
    // Somebody too many already (a row left behind) never stops a rename.
    assert.deepEqual(plan({ title: 'Otra' }, { inside: { playing: 9, watching: 0 } }).changed, ['title']);
});

test('THE ONE THAT MATTERS: kind, seats and rules wait for an older launcher; the name and who enters do not', () => {
    const old = { notUpdated: ['luis'], now: { ...room, competitive: false }, passwordHash: undefined };
    const refused = { refusal: { code: 'members_need_update', user_ids: ['luis'] } };
    assert.deepEqual(ask({ competitive: true }, old), refused);
    assert.deepEqual(ask({ max_players: 6 }, old), refused);
    assert.deepEqual(ask({ game_rules: 1 }, old), refused);
    assert.deepEqual(plan({ title: 'Otra', friends_only: true }, { ...old, passwordHash: 'h' }).changed,
        ['title', 'friends_only', 'password']);
    // Asked for, and granted nothing: there is nothing for him not to understand.
    assert.deepEqual(plan({ competitive: true }, { ...old, limits: { ...limits, rankedModIds: [] } }).changed, []);
});

test('a short name is refused before anything else', () => {
    assert.deepEqual(ask({ title: ' a ', max_players: 2 }, { notUpdated: ['luis'] }), { refusal: { code: 'bad_title' } });
});

test('the password: set, taken off, or left alone', () => {
    assert.deepEqual(plan({}, { passwordHash: 'h' }).changed, ['password']);
    assert.deepEqual(plan({}, { passwordHash: null, now: { ...room, passwordHash: 'h' } }).changed, ['password']);
    assert.deepEqual(plan({}, { passwordHash: 'h', now: { ...room, passwordHash: 'h' } }).changed, []);
    assert.equal(plan({}, { now: { ...room, passwordHash: 'h' } }).next.passwordHash, 'h');
});

test('a competitive game nobody has reported still needs its room to be competitive', () => {
    const min = 60_000;
    const last = { startedAtMs: 0, endedAtMs: 20 * min, reported: false };
    assert.equal(awaitsResult(last, 21 * min), true);
    assert.equal(awaitsResult({ ...last, reported: true }, 21 * min), false);
    assert.equal(awaitsResult({ ...last, endedAtMs: 30_000 }, 21 * min), false, 'cancelled in the countdown');
    assert.equal(awaitsResult({ startedAtMs: null, endedAtMs: null, reported: false }, 21 * min), false);
});
