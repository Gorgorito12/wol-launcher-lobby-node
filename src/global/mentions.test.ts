import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_MENTIONS, names, validMentions } from './mentions';

test('a name counts only whole', () => {
    assert.ok(names('@kaiser juegas?', 'kaiser'));
    assert.ok(names('oye @Kaiser.', 'kaiser'));
    assert.ok(names('(@kaiser)', 'kaiser'));
    assert.ok(names('@don.pepe ven', 'don.pepe'));
    assert.ok(!names('@kaiser2 ven', 'kaiser'));
    assert.ok(!names('@don.pepe ven', 'don'));
    assert.ok(!names('correo@kaiser', 'kaiser'));
    assert.ok(!names('kaiser', 'kaiser'));
    assert.ok(names('@kaiser2 y @kaiser', 'kaiser'));
    assert.ok(!names('@', ''));
});

test('an id the text does not name, or nobody knows, is dropped', () => {
    const logins: Record<string, string> = { a: 'ana', b: 'beto' };
    const of = (id: string): string | undefined => logins[id];
    assert.deepEqual(validMentions(['a', 'b', 'x', 7, 'a'], 'hola @ana', of), ['a']);
    assert.deepEqual(validMentions('a', 'hola @ana', of), []);
    assert.deepEqual(validMentions(undefined, 'hola', of), []);
});

test('no more than five', () => {
    const ids = Array.from({ length: 9 }, (_, i) => `u${i}`);
    assert.equal(validMentions(ids, ids.map((i) => `@${i}`).join(' '), (id) => id).length, MAX_MENTIONS);
});
