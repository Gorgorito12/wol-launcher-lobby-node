/**
 * A tournament's date and note (design 155): what a request may ask for, and that a tournament with a
 * date is not archived before its day. Run: `npm test`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Db } from '../db';
import { MAX_DAYS_AHEAD, NOTE_MAX, readNote, readStartsAt } from './schedule';
import { deleteDue, getTournament, insertTournament, listOwnDrafts, listTournaments, updateTournamentSettings } from './store';
import { isStale, LIVE_STALE_DAYS, staleWhereClause } from './lifecycle';
import { toSqliteText } from '../lib/time';

const NOW = Date.parse('2026-12-24T15:40:00Z');
const DAY = 24 * 60 * 60 * 1000;

test('a date is stored in UTC, to the minute, whatever zone it came in', () => {
    assert.equal(readStartsAt('2027-01-09T20:00:00Z', NOW), '2027-01-09 20:00:00');
    assert.equal(readStartsAt('2027-01-09T20:00:31-05:00', NOW), '2027-01-10 01:00:00');
});

test('nothing sent leaves the date alone, and null or empty takes it away', () => {
    assert.equal(readStartsAt(undefined, NOW), undefined);
    assert.equal(readStartsAt(null, NOW), null);
    assert.equal(readStartsAt('', NOW), null);
});

test('THE ONE THAT MATTERS: a date without its zone is refused, never guessed', () => {
    for (const bad of ['2027-01-09T20:00:00', '2027-01-09 20:00:00', '2027-01-09', 'tomorrow', 5, {}, '2027-13-40T99:00Z']) {
        assert.throws(() => readStartsAt(bad, NOW), /starts_at/, String(bad));
    }
});

test('a day gone by is accepted, one further than a year is not', () => {
    assert.equal(readStartsAt('2026-12-20T20:00:00Z', NOW), '2026-12-20 20:00:00');
    assert.throws(() => readStartsAt(new Date(NOW + (MAX_DAYS_AHEAD + 1) * DAY).toISOString(), NOW), /too far/);
});

test('a note keeps its lines, loses what is not text, and is cut at the limit', () => {
    assert.equal(readNote('  Mapas ESOC.\r\nLa final, el domingo.  '), 'Mapas ESOC.\nLa final, el domingo.');
    assert.equal(readNote('a\u0000b\tc'), 'a b c');
    assert.equal(readNote('x'.repeat(900))!.length, NOTE_MAX);
    assert.equal(readNote('   \n '), null);
    assert.equal(readNote(null), null);
    assert.equal(readNote(undefined), undefined);
    assert.throws(() => readNote(7), /note/);
});

// ---------------------------------------------------------------- against a real database

function freshDb(): Db {
    const db = new Db(':memory:');
    db.migrate('migrations');
    db.raw().prepare(`INSERT INTO users (id, discord_id, discord_username, display_name) VALUES ('owner', 'd', 'o', 'o')`).run();
    return db;
}

const at = (days: number) => toSqliteText(Date.now() + days * DAY);

async function made(db: Db, id: string, status: string, silentDays: number, startsAt: string | null) {
    await insertTournament(db, {
        id, name: id, modId: 'wol', ownerUserId: 'owner', format: '1v1', teamSource: 'solo',
        entryMode: 'open', capacity: 8, startsAt, note: 'Mapas ESOC',
    });
    db.raw().prepare(`UPDATE tournaments SET status = ?, created_at = ?, last_activity_at = ? WHERE id = ?`)
        .run(status, at(-silentDays), at(-silentDays), id);
}

test('the date and the note are kept, and each changes on its own', async () => {
    const db = freshDb();
    await made(db, 't', 'registration', 0, '2027-01-09 20:00:00');
    await updateTournamentSettings(db, 't', { note: null });
    let t = (await getTournament(db, 't'))!;
    assert.deepEqual([t.starts_at, t.note], ['2027-01-09 20:00:00', null]);
    await updateTournamentSettings(db, 't', { startsAt: null, note: 'Otra' });
    t = (await getTournament(db, 't'))!;
    assert.deepEqual([t.starts_at, t.note], [null, 'Otra']);
});

test('THE ONE THAT MATTERS: a tournament with a date is still there on its day', async () => {
    const db = freshDb();
    await made(db, 'dated', 'registration', LIVE_STALE_DAYS + 10, at(5));
    await made(db, 'silent', 'registration', LIVE_STALE_DAYS + 10, null);
    await made(db, 'gone', 'registration', 200, at(-LIVE_STALE_DAYS - 1));
    await made(db, 'draft', 'draft', 10, at(5));
    await made(db, 'olddraft', 'draft', 10, null);

    assert.deepEqual((await listTournaments(db, 50)).map((t) => t.id), ['dated']);
    assert.deepEqual((await listOwnDrafts(db, 'owner')).map((t) => t.id), ['draft']);
    const stale = db.raw().prepare(`SELECT id FROM tournaments WHERE ${staleWhereClause()} ORDER BY id`).all() as { id: string }[];
    assert.deepEqual(stale.map((x) => x.id), ['gone', 'olddraft', 'silent']);
    assert.deepEqual(await deleteDue(db), ['olddraft'], 'the sweep deletes a draft nobody touched, not one with a day to come');

    // The same rows through the other half of the rule.
    const row = (silent: number, startsAt: string | null, status: 'registration' | 'draft') =>
        isStale({ status, createdAt: at(-silent), lastActivityAt: at(-silent), startsAt }, Date.now());
    assert.equal(row(LIVE_STALE_DAYS + 10, at(5), 'registration'), false);
    assert.equal(row(LIVE_STALE_DAYS + 10, null, 'registration'), true);
    assert.equal(row(200, at(-LIVE_STALE_DAYS - 1), 'registration'), true);
    assert.equal(row(10, at(5), 'draft'), false);
});

test('a launcher is told that this server keeps a date, and the list carries no note', () => {
    const rest = readFileSync('src/tournaments/rest.ts', 'utf8');
    assert.match(rest, /schedule: true \};/);
    const listView = rest.slice(rest.indexOf('function listView'), rest.indexOf('async function memberIdsOf'));
    assert.match(listView, /starts_at: t\.starts_at/);
    assert.equal(/\bnote:/.test(listView), false);
});
