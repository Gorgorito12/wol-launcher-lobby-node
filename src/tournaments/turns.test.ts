/**
 * «It is your turn to play»: which matches it is said for, and what each side is told about the other.
 * Run: `npm test`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db';
import type { AppContext } from '../context';
import { resetRatingPrivacyForTests, setRatingPrivate } from '../elo/ratingPrivacy';
import { advance, generateBracket, type BracketMatch } from './bracket';
import { announceDecided, announceTurns, justDecided, newlyReady } from './turns';
import { insertBracket, insertTournament, listMyEntries, loadBracket, setBracketSize } from './store';

const draw = (n: number) => {
    let next = 0;
    return generateBracket(Array.from({ length: n }, (_, i) => ({ entrantId: `e${i + 1}`, seed: i + 1 })), () => `m${++next}`);
};

/** The bracket after some results, the way the store leaves it. */
function played(bracket: BracketMatch[], ...results: [string, string][]): BracketMatch[] {
    let now = bracket;
    for (const [id, winner] of results) {
        const r = advance(now, id, winner, 'played', new Set());
        assert.ok(r.ok);
        now = now.map((m) => ({ ...m, ...(r.updates.find((u) => u.id === m.id) ?? {}) }) as BracketMatch);
    }
    return now;
}

test('the draw makes a turn of every match with both sides, and a bye makes none', () => {
    assert.equal(newlyReady([], draw(8)).length, 4);
    const five = draw(5);
    assert.ok(newlyReady([], five).every((m) => m.entrant1Id && m.entrant2Id && m.status === 'pending'));
});

test('THE ONE THAT MATTERS: a result says it once, when the second side arrives', () => {
    const start = draw(4);
    const [a, b] = start.filter((m) => m.round === 1);
    const one = played(start, [a!.id, a!.entrant1Id!]);
    assert.deepEqual(newlyReady(start, one), [], 'the final still waits for its other side');
    const two = played(one, [b!.id, b!.entrant1Id!]);
    assert.deepEqual(newlyReady(one, two).map((m) => m.round), [2]);
    assert.deepEqual(newlyReady(two, two), [], 'nothing new, nothing said');
});

interface Said { kind: string; tournamentMatchId?: string | null; round?: number | null; roundsTotal?: number | null; perUser: Map<string, { rival?: Record<string, unknown>; youWon?: boolean | null }> }

async function setup(format: '1v1' | '2v2') {
    resetRatingPrivacyForTests();
    const db = new Db(':memory:');
    db.migrate('migrations');
    const raw = db.raw();
    const players = ['ana', 'beto', 'caro', 'dani'];
    for (const id of players) {
        raw.prepare(`INSERT INTO users (id, discord_id, discord_username, display_name, avatar_url) VALUES (?, ?, ?, ?, ?)`)
            .run(id, `dc-${id}`, id, id === 'ana' ? 'Ana' : id, `https://cdn.example/${id}.png`);
        raw.prepare(`INSERT INTO player_ratings (user_id, mode, rating, rd, games_played, last_rated_at)
                     VALUES (?, 'default', 1650, 60, ?, datetime('now'))`).run(id, id === 'beto' ? 3 : 30);
    }
    await insertTournament(db, {
        id: 't', name: 'Copa', modId: 'wol', ownerUserId: 'ana', format,
        teamSource: format === '1v1' ? 'solo' : 'adhoc', entryMode: 'open', capacity: 8,
    });
    raw.prepare(`UPDATE tournaments SET status = 'running' WHERE id = 't'`).run();
    const sides = format === '1v1' ? [['ana'], ['beto']] : [['ana', 'caro'], ['beto', 'dani']];
    sides.forEach((members, i) => {
        raw.prepare(`INSERT INTO tournament_entrants (id, tournament_id, kind, display_name, captain_user_id, status, seed)
                     VALUES (?, 't', ?, ?, ?, 'confirmed', ?)`)
            .run(`e${i + 1}`, format === '1v1' ? 'solo' : 'team', format === '1v1' ? members[0] : `Equipo ${i + 1}`, members[0], i + 1);
        for (const u of members) raw.prepare(`INSERT INTO tournament_entrant_members (entrant_id, user_id) VALUES (?, ?)`).run(`e${i + 1}`, u);
    });
    await insertBracket(db, 't', draw(2));
    await setBracketSize(db, 't', 2);
    const said: Said[] = [];
    const ctx = { db, globalChat: { announceTournamentUpdate: (n: Said) => said.push(n) } } as unknown as AppContext;
    return { db, raw, ctx, said, bracket: await loadBracket(db, 't') };
}

test('each side is told who is in front of it, with a badge only when he has a public one', async () => {
    const s = await setup('1v1');
    await announceTurns(s.ctx, 't', newlyReady([], s.bracket));
    assert.equal(s.said.length, 1);
    const [n] = s.said;
    assert.deepEqual([n!.kind, n!.round, n!.roundsTotal], ['match_ready', 1, 1]);
    assert.deepEqual(n!.perUser.get('beto')!.rival, {
        entrant_id: 'e1', name: 'Ana', is_team: false, user_id: 'ana',
        avatar_url: 'https://cdn.example/ana.png', ladder_rank: 1, ladder_rating: 1650,
    });
    // Beto is being placed: his number is his own, so there is nothing but his name and his face.
    assert.deepEqual(n!.perUser.get('ana')!.rival, {
        entrant_id: 'e2', name: 'beto', is_team: false, user_id: 'beto', avatar_url: 'https://cdn.example/beto.png',
    });
});

test('a rating kept private is not given away by the notice', async () => {
    const s = await setup('1v1');
    setRatingPrivate('ana', true);
    s.raw.prepare(`UPDATE users SET rating_private = 1 WHERE id = 'ana'`).run();
    await announceTurns(s.ctx, 't', s.bracket);
    assert.equal('ladder_rating' in s.said[0]!.perUser.get('beto')!.rival!, false);
});

test('in a team match all four are told, and the rival is the team', async () => {
    const s = await setup('2v2');
    await announceTurns(s.ctx, 't', s.bracket);
    const per = s.said[0]!.perUser;
    assert.deepEqual([...per.keys()].sort(), ['ana', 'beto', 'caro', 'dani']);
    assert.deepEqual(per.get('caro')!.rival, { entrant_id: 'e2', name: 'Equipo 2', is_team: true, seed: 2 });
});

test('a match the organiser decides is told to both sides, but not to whoever decided it', async () => {
    const s = await setup('2v2');
    const after = played(s.bracket, [s.bracket[0]!.id, 'e2']);
    assert.deepEqual(justDecided(s.bracket, after).map((m) => m.id), [s.bracket[0]!.id]);
    assert.deepEqual(justDecided(after, after), [], 'nothing new, nothing said');
    assert.deepEqual(justDecided([], draw(5)), [], 'a bye was never waiting for anybody');
    await announceDecided(s.ctx, 't', justDecided(s.bracket, after), 'ana');
    assert.equal(s.said.length, 1);
    assert.equal(s.said[0]!.kind, 'match_done');
    assert.deepEqual([...s.said[0]!.perUser].sort(), [['beto', { youWon: true }], ['caro', { youWon: false }], ['dani', { youWon: true }]]);
});

test('nothing is said once it is not running', async () => {
    const s = await setup('1v1');
    s.raw.prepare(`UPDATE tournaments SET status = 'cancelled' WHERE id = 't'`).run();
    await announceTurns(s.ctx, 't', s.bracket);
    assert.equal(s.said.length, 0);
});

test('the list says which round waits for the player, and nothing when none does', async () => {
    const s = await setup('1v1');
    assert.deepEqual(await listMyEntries(s.db, 'ana'), [{ tournament_id: 't', alert: 'play', round: 1, rounds_total: 1 }]);
    s.raw.prepare(`UPDATE tournament_matches SET entrant2_id = NULL`).run();
    assert.deepEqual(await listMyEntries(s.db, 'ana'), [{ tournament_id: 't', alert: null, round: null, rounds_total: null }]);
});
