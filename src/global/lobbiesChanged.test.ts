/**
 * The `lobbies_changed` frame's batching. Run: `npm test`.
 *
 * Every launcher with its Rooms page open asks `/lobbies` when it gets this frame, so the number
 * of frames IS the number of request bursts. A room filling up is several changes in a moment.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    GAP_MS, LobbiesChangedBatcher, noteLobbiesChanged, onLobbiesChanged, setLobbiesChangedSink, SOON_MS,
    type LobbiesChangedFrame,
} from './lobbiesChanged.js';

function manual() {
    const sent: LobbiesChangedFrame[] = [];
    const scheduled: (() => void)[] = [];
    const waits: number[] = [];
    const clock = { now: 1_000_000 };
    const batcher = new LobbiesChangedBatcher(
        (f) => sent.push(f),
        (fn, ms) => { scheduled.push(fn); waits.push(ms); return 0; },
        () => clock.now);
    return { sent, scheduled, waits, clock, batcher };
}

test('THE ONE THAT MATTERS: a room that opens or closes is announced at once, not a second later', () => {
    const { scheduled, waits, clock, batcher } = manual();
    batcher.note();
    assert.deepEqual(waits, [SOON_MS]);
    assert.ok(SOON_MS <= 150, 'the wait is for the rest of the same action, not for the next one');
    scheduled[0]!();
    // Quiet for a while: the next one is at once too.
    clock.now += 5 * GAP_MS;
    batcher.note();
    assert.deepEqual(waits, [SOON_MS, SOON_MS]);
});

test('a room that keeps changing is one frame a second', () => {
    const { scheduled, waits, clock, batcher } = manual();
    batcher.note(); scheduled[0]!();
    clock.now += 300;
    batcher.note();
    assert.equal(waits[1], GAP_MS - 300);
    // A clock that went back holds nothing for longer than the gap.
    scheduled[1]!();
    clock.now -= 60_000;
    batcher.note();
    assert.equal(waits[2], GAP_MS);
});

test('THE ONE THAT MATTERS: changes close together go out as one frame', () => {
    const { sent, scheduled, batcher } = manual();
    batcher.note(); batcher.note(); batcher.note();
    assert.equal(scheduled.length, 1, 'only the first note schedules');
    assert.equal(sent.length, 0);
    scheduled[0]!();
    assert.deepEqual(sent, [{ type: 'lobbies_changed' }]);
});

test('a change after the frame went schedules the next one', () => {
    const { sent, scheduled, batcher } = manual();
    batcher.note(); scheduled[0]!();
    batcher.note();
    assert.equal(scheduled.length, 2);
    scheduled[1]!();
    assert.equal(sent.length, 2);
});

test('a failing socket never reaches the room that changed', () => {
    const batcher = new LobbiesChangedBatcher(() => { throw new Error('socket'); }, (fn) => { fn(); return 0; });
    assert.doesNotThrow(() => batcher.note());
    setLobbiesChangedSink(() => { throw new Error('sink'); });
    assert.doesNotThrow(() => noteLobbiesChanged());
    setLobbiesChangedSink(null);
    assert.doesNotThrow(() => noteLobbiesChanged());
});

test('THE ONE THAT MATTERS: a change drops the cached room list before anybody is told', () => {
    // The woken launchers ask within half a second; a list memo from before the change would hand
    // them a list without the new room and leave them waiting for the next poll.
    const order: string[] = [];
    onLobbiesChanged(() => order.push('forget'));
    onLobbiesChanged(() => { throw new Error('a broken cache'); });
    setLobbiesChangedSink(() => order.push('frame'));
    assert.doesNotThrow(() => noteLobbiesChanged());
    assert.deepEqual(order, ['forget', 'frame']);
    setLobbiesChangedSink(null);
});
