/**
 * Who may ask whom to swap teams, and when a question is over. The frames and the clock are in
 * roomEdit.test.ts. Run: `npm test`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { SwapBoard, SWAP_RETRY_MS } from './swapRequests';

test('one question per person, whether he asked it or was asked', () => {
    const board = new SwapBoard();
    board.ask('ana', 'luis');
    for (const [from, to] of [['ana', 'sara'], ['host', 'luis'], ['sara', 'ana'], ['luis', 'host'], ['luis', 'ana']]) {
        assert.deepEqual(board.refusalFor(from!, to!, true, 0), { code: 'swap_busy' }, `${from} to ${to}`);
    }
    assert.equal(board.refusalFor('host', 'sara', true, 0), null, 'the other two are free');
});

test('an older launcher could never answer', () => {
    assert.deepEqual(new SwapBoard().refusalFor('ana', 'luis', false, 0), { code: 'swap_needs_update' });
});

test('after a "no", the same person waits before asking the same one, and only that one', () => {
    const board = new SwapBoard();
    const request = board.ask('ana', 'luis');
    board.take(request);
    board.noteRefusal(request, 1000);
    assert.deepEqual(board.refusalFor('ana', 'luis', true, 1000), { code: 'swap_wait', retry_after: 30 });
    assert.deepEqual(board.refusalFor('ana', 'luis', true, 1000 + SWAP_RETRY_MS - 1), { code: 'swap_wait', retry_after: 1 });
    assert.equal(board.refusalFor('ana', 'luis', true, 1000 + SWAP_RETRY_MS), null);
    assert.equal(board.refusalFor('ana', 'sara', true, 1000), null, 'somebody else');
    assert.equal(board.refusalFor('luis', 'ana', true, 1000), null, 'the other way round');
});

test('a request ends once: a timer that fires late has nothing to say, not even about a newer one', () => {
    const board = new SwapBoard();
    const first = board.ask('ana', 'luis');
    assert.equal(board.take(first), true);
    assert.equal(board.take(first), false);
    board.ask('ana', 'luis');
    assert.equal(board.take(first), false);
    assert.ok(board.find('ana', 'luis'), 'the new one is still waiting');
});

test('somebody leaving ends his; the teams moving ends them all', () => {
    const board = new SwapBoard();
    const one = board.ask('ana', 'luis');
    const two = board.ask('eva', 'sara');
    assert.deepEqual(board.drop('luis'), [one]);
    assert.deepEqual(board.drop('luis'), []);
    assert.equal(board.askedBy('eva'), two);
    assert.deepEqual(board.drop(null), [two]);
});
