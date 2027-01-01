/** The rules of changing role and of asking for a seat to observe, alone. Run: `npm test`. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { openSeatRefusal, parseRole, roleRefusal, WatchBoard, WATCH_RETRY_MS, type RoleRoom } from './watchRequests';

const room = (r: Partial<RoleRoom> = {}): RoleRoom =>
    ({ fixed: false, inGame: false, maxPlayers: 5, watchSeats: 1, watching: 0, playing: 3, ...r });

test('the first reason that holds is the one that is said', () => {
    const all = room({ fixed: true, inGame: true, watching: 1, playing: 4 });
    assert.equal(roleRefusal(parseRole('captain'), true, all, true), 'bad_role');
    assert.equal(roleRefusal('spectator', true, all, true), 'room_fixed');
    assert.equal(roleRefusal('spectator', true, { ...all, fixed: false }, true), 'game_in_progress');
    assert.equal(roleRefusal('spectator', true, { ...all, fixed: false, inGame: false }, true), 'host_plays');
    assert.equal(roleRefusal('spectator', false, { ...all, fixed: false, inGame: false }, true), 'no_watch_seat');
    assert.equal(roleRefusal('player', false, { ...all, fixed: false, inGame: false }, true), 'no_play_seat');
    assert.equal(roleRefusal('player', false, room(), true), 'team_full');
    assert.equal(roleRefusal('player', false, room(), false), null);
    assert.equal(roleRefusal('spectator', false, room(), true), null, 'a team is nothing to whoever observes');
});

test('a seat is opened up to two, and up to the eight a game holds', () => {
    assert.deepEqual(openSeatRefusal(room({ watchSeats: 2, maxPlayers: 8 }), 8, ['x']), { code: 'watch_full' });
    assert.deepEqual(openSeatRefusal(room({ maxPlayers: 8 }), 8, ['x']), { code: 'room_full_size' });
    assert.deepEqual(openSeatRefusal(room(), 8, ['x']), { code: 'members_need_update', user_ids: ['x'] });
    assert.equal(openSeatRefusal(room({ maxPlayers: 7 }), 8, []), null);
});

test('several may be asking, each once, and a "no" is remembered for its time', () => {
    const board = new WatchBoard();
    const a = board.ask('a', 'host');
    board.ask('b', 'host');
    assert.equal(board.take(a), true);
    assert.equal(board.take(a), false, 'a timer that arrives late ends nothing');
    board.noteRefusal(a, 1000);
    assert.equal(board.waitFor('a', 1000), WATCH_RETRY_MS / 1000);
    assert.equal(board.waitFor('a', 1000 + WATCH_RETRY_MS), 0);
    assert.equal(board.waitFor('b', 1000), 0);
    assert.deepEqual(board.drop(null).map((r) => r.from), ['b']);
    assert.equal(board.find('b'), undefined);
});
