/**
 * The badges a finished tournament keeps (design 155), against SQLite in memory. The REFUSALS are the
 * point: whoever was being placed or hides his rating is never written down, whoever hides it LATER
 * is left out on reading, and a final reported twice writes nothing the second time. Run: `npm test`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { Db } from '../db';
import type { AppContext } from '../context';
import { resetRatingPrivacyForTests, setRatingPrivate } from '../elo/ratingPrivacy';
import { closeTournament, finalRatingsOf } from './finish';
import { getTournament, insertTournament, listTournaments } from './store';

async function setup(format: '1v1' | '2v2' = '1v1') {
    resetRatingPrivacyForTests();
    const db = new Db(':memory:');
    db.migrate('migrations');
    const raw = db.raw();
    const mode = format === '1v1' ? 'default' : 'team';
    const player = (id: string, rating: number, games: number) => {
        raw.prepare(`INSERT INTO users (id, discord_id, discord_username, display_name) VALUES (?, ?, ?, ?)`)
            .run(id, `dc-${id}`, id, id);
        raw.prepare(`INSERT INTO player_ratings (user_id, mode, rating, rd, games_played, last_rated_at)
                     VALUES (?, ?, ?, 60, ?, datetime('now'))`).run(id, mode, rating, games);
    };
    player('ana', 1700, 30); player('beto', 1500, 30); player('caro', 1900, 2); player('dani', 1650, 30);
    raw.prepare(`UPDATE users SET rating_private = 1 WHERE id = 'dani'`).run();
    setRatingPrivate('dani', true);
    await insertTournament(db, {
        id: 't', name: 'Cup', modId: 'wol', ownerUserId: 'ana', format,
        teamSource: format === '1v1' ? 'solo' : 'adhoc', entryMode: 'open', capacity: 8,
    });
    raw.prepare(`UPDATE tournaments SET status = 'running' WHERE id = 't'`).run();
    for (const id of ['ana', 'beto', 'caro', 'dani']) {
        raw.prepare(`INSERT INTO tournament_entrants (id, tournament_id, kind, display_name, captain_user_id, status)
                     VALUES (?, 't', 'solo', ?, ?, 'confirmed')`).run(`e-${id}`, id, id);
        raw.prepare(`INSERT INTO tournament_entrant_members (entrant_id, user_id) VALUES (?, ?)`).run(`e-${id}`, id);
    }
    const ctx = { db } as unknown as AppContext;
    const rate = (id: string, rating: number) =>
        raw.prepare(`UPDATE player_ratings SET rating = ? WHERE user_id = ?`).run(rating, id);
    const read = async () => finalRatingsOf(db, (await getTournament(db, 't'))!);
    return { db, raw, ctx, rate, read };
}

test('THE ONE THAT MATTERS: the badge stays the one of that day, whatever happens afterwards', async () => {
    const s = await setup();
    assert.equal(await s.read(), null, 'nothing is kept while it is played');
    assert.equal(await closeTournament(s.ctx, 't', 'e-ana'), true);
    s.rate('ana', 1200); s.rate('beto', 2000);
    const kept = (await s.read())!;
    assert.deepEqual(kept.get('ana'), { rank: 1, rating: 1700 });
    assert.deepEqual(kept.get('beto'), { rank: 2, rating: 1500 });
});

test('the list names the winner once there is one', async () => {
    const s = await setup();
    assert.equal((await listTournaments(s.db, 5))[0]!.winner_name, null, 'nobody has won it yet');
    await closeTournament(s.ctx, 't', 'e-ana');
    assert.equal((await listTournaments(s.db, 5))[0]!.winner_name, 'ana');
});

test('whoever was being placed or hides his rating is not written down', async () => {
    const s = await setup();
    await closeTournament(s.ctx, 't', 'e-ana');
    const rows = s.raw.prepare(`SELECT user_id, final_rating, final_rank FROM tournament_entrant_members
                                WHERE user_id IN ('caro', 'dani') ORDER BY user_id`).all();
    assert.deepEqual(rows.map((r) => ({ ...(r as object) })), [
        { user_id: 'caro', final_rating: null, final_rank: null },
        { user_id: 'dani', final_rating: null, final_rank: null },
    ]);
});

test('whoever hides his rating later disappears from a tournament already over', async () => {
    const s = await setup();
    await closeTournament(s.ctx, 't', 'e-ana');
    setRatingPrivate('beto', true);
    assert.deepEqual([...(await s.read())!.keys()], ['ana']);
});

test('a final reported twice closes once and writes once', async () => {
    const s = await setup();
    assert.equal(await closeTournament(s.ctx, 't', 'e-ana'), true);
    s.rate('ana', 1200);
    assert.equal(await closeTournament(s.ctx, 't', 'e-beto'), false);
    assert.equal((await s.read())!.get('ana')!.rating, 1700);
    assert.equal((await getTournament(s.db, 't'))!.winner_entrant_id, 'e-ana');
});

test('a voided final played again writes the new day over the old one', async () => {
    const s = await setup();
    await closeTournament(s.ctx, 't', 'e-ana');
    s.raw.prepare(`UPDATE tournaments SET status = 'running', finished_at = NULL WHERE id = 't'`).run();
    assert.equal(await s.read(), null, 'running again: today\'s badges');
    s.rate('ana', 1710); setRatingPrivate('beto', true);
    s.raw.prepare(`UPDATE users SET rating_private = 1 WHERE id = 'beto'`).run();
    await closeTournament(s.ctx, 't', 'e-ana');
    setRatingPrivate('beto', false);
    assert.deepEqual([...(await s.read())!], [['ana', { rank: 1, rating: 1710 }]]);
});

test('a team tournament keeps the team ladder', async () => {
    const s = await setup('2v2');
    s.raw.prepare(`INSERT INTO player_ratings (user_id, mode, rating, rd, games_played, last_rated_at)
                   VALUES ('ana', 'default', 1111, 60, 30, datetime('now'))`).run();
    await closeTournament(s.ctx, 't', 'e-ana');
    assert.equal((await s.read())!.get('ana')!.rating, 1700);
});

test('one that ended before badges were kept says so, and shows today\'s', async () => {
    const s = await setup();
    s.raw.prepare(`UPDATE tournaments SET status = 'finished', finished_at = datetime('now') WHERE id = 't'`).run();
    assert.equal(await s.read(), null);
});

test('there is one way to finish a tournament', () => {
    for (const dir of ['src/tournaments', 'src/matches', 'scripts']) {
        for (const f of readdirSync(dir)) {
            if (!f.endsWith('.ts') || f.endsWith('.test.ts') || f === 'finish.ts' || f === 'store.ts') continue;
            assert.equal(/finishTournament\(/.test(readFileSync(`${dir}/${f}`, 'utf8')), false, `${dir}/${f}`);
        }
    }
});
