/** What a match was played as, once its room can change kind. Run: `npm test`. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db';
import { PLAYED_COMPETITIVE_SQL } from './playedAs';

test('a match keeps the kind it was played as, whatever its room is now', () => {
    const db = new Db(':memory:');
    db.migrate('migrations');
    const raw = db.raw();
    raw.prepare(`INSERT INTO users (id, discord_id, discord_username, display_name) VALUES ('ana', 'd', 'ana', 'Ana')`).run();
    for (const [id, competitive] of [['now_casual', 0], ['now_competitive', 1]] as const) {
        raw.prepare(
            `INSERT INTO lobbies (id, host_user_id, title, mod_id, mod_combined_hash, status, competitive)
             VALUES (?, 'ana', 'Room', 'wol', 'h', 'open', ?)`,
        ).run(id, competitive);
    }
    let n = 0;
    const kindOf = (lobby: string | null, rated: number | null, reason: string | null) => {
        const id = `m${n++}`;
        raw.prepare(
            `INSERT INTO matches (id, lobby_id, host_user_id, mod_id, mod_combined_hash, started_at, ended_at, rated, unrated_reason)
             VALUES (?, ?, 'ana', 'wol', 'h', 'x', 'x', ?, ?)`,
        ).run(id, lobby, rated, reason);
        return (raw.prepare(
            `SELECT ${PLAYED_COMPETITIVE_SQL} AS k FROM matches m LEFT JOIN lobbies l ON l.id = m.lobby_id WHERE m.id = ?`,
        ).get(id) as { k: number | null }).k;
    };
    assert.equal(kindOf('now_casual', 1, null), 1, 'rated, then the room went casual');
    assert.equal(kindOf('now_casual', 0, 'awaiting_confirmation'), 1);
    assert.equal(kindOf('now_casual', 0, 'no_decided_result'), 1);
    assert.equal(kindOf('now_competitive', 0, 'not_competitive'), 0, 'casual, then the room went competitive');
    // The match does not say: the room answers, as it always did.
    assert.equal(kindOf('now_casual', 0, 'mod_not_ranked'), 0);
    assert.equal(kindOf('now_competitive', null, null), 1);
    assert.equal(kindOf('gone', 1, null), null, 'no lobby row is "not known", never casual');
    assert.equal(kindOf(null, 0, 'no_lobby'), null);
});
