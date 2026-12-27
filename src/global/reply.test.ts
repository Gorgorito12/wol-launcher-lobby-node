/** What a chat line may quote. The sockets are in friendsPresence.test.ts (global) and
 *  roomEdit.test.ts (room), private messages in store.test.ts. Run: `npm test`. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_QUOTE, quoted, replyIn } from './reply';

const ring = [{ id: 'm1', userId: 'ana', login: 'ana', body: 'hola\n  a todos', at: 5 }];

test('the quote is what the server kept, on one line, and nothing else of the message', () => {
    assert.deepEqual(replyIn(ring, 'm1'), { id: 'm1', userId: 'ana', login: 'ana', body: 'hola a todos' });
});

test('a message no longer there, or no id at all, quotes nothing', () => {
    for (const raw of ['gone', undefined, null, 7, {}, ['m1']]) assert.equal(replyIn(ring, raw), undefined);
});

test('a long one is cut, and never through an emoji', () => {
    assert.equal(quoted('x'.repeat(MAX_QUOTE)), 'x'.repeat(MAX_QUOTE));
    const cut = quoted('🙂'.repeat(MAX_QUOTE + 1));
    assert.equal(cut, '🙂'.repeat(MAX_QUOTE - 1) + '…');
});
