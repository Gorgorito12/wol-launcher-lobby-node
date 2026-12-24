/**
 * Who is inside each room of GET /lobbies (src/lobbies/listMembers.ts), against SQLite in memory
 * built from the migrations. Run: `npm test`. The refusals are the point: the list is one cached
 * body for everybody, so it must never carry the number of a player being placed or one who keeps
 * his rating private, nor anybody from the room of a private tournament.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db';
import type { AppContext } from '../context';
import { insertTournament } from '../tournaments/store';
import { resetRatingPrivacyForTests, setRatingPrivate } from '../elo/ratingPrivacy';
import { buildLobbyList } from './rest';
import { listMembersSql, membersByRoom } from './listMembers';

interface Shown { id: string; display_name: string; role?: string; team?: number | null; rating?: number; games_played?: number; in_placement?: boolean }
interface Listed { id: string; host: Shown; members?: Shown[] }

function freshDb(): Db {
    const db = new Db(':memory:');
    db.migrate('migrations');
    const raw = db.raw();
    for (const id of ['host', 'guest', 'newbie', 'caster', 'hidden']) {
        raw.prepare(`INSERT INTO users (id, discord_id, discord_username, display_name) VALUES (?, ?, ?, ?)`)
            .run(id, `dc-${id}`, id, id.toUpperCase());
    }
    for (const [id, rating, games] of [['host', 1630, 40], ['guest', 1541, 30], ['newbie', 1490, 3], ['hidden', 1700, 50]] as const) {
        raw.prepare(`INSERT INTO player_ratings (user_id, mode, rating, rd, games_played) VALUES (?, 'default', ?, 60, ?)`)
            .run(id, rating, games);
    }
    return db;
}

/** A room whose members came in this order. */
function room(db: Db, id: string, members: [string, 'player' | 'spectator'][], slot: string | null = null): void {
    db.raw().prepare(
        `INSERT INTO lobbies (id, host_user_id, title, mod_id, mod_combined_hash, max_players, status, tournament_match_id)
         VALUES (?, 'host', 'Room', 'wol', 'h', 4, 'open', ?)`).run(id, slot);
    members.forEach(([user, role], i) => db.raw().prepare(
        `INSERT INTO lobby_members (lobby_id, user_id, role, joined_at) VALUES (?, ?, ?, datetime('now', ?))`)
        .run(id, user, role, `-${60 - i} minutes`));
}

const list = async (db: Db) =>
    (await buildLobbyList({ db } as unknown as AppContext) as { lobbies: Listed[] }).lobbies;

test.afterEach(() => resetRatingPrivacyForTests());

test('every room says who is inside, in the order they came, watchers marked', async () => {
    const db = freshDb();
    room(db, 'r1', [['host', 'player'], ['caster', 'spectator'], ['guest', 'player']]);
    room(db, 'r2', [['hidden', 'player']]);
    const rooms = new Map((await list(db)).map((r) => [r.id, r]));
    assert.deepEqual(rooms.get('r1')!.members!.map((m) => [m.id, m.role]),
        [['host', 'player'], ['caster', 'spectator'], ['guest', 'player']]);
    assert.deepEqual(rooms.get('r2')!.members!.map((m) => m.id), ['hidden']);
    assert.equal(rooms.get('r1')!.members![2].rating, 1541);
    assert.equal(rooms.get('r1')!.members![2].display_name, 'GUEST');
});

test('THE ONE THAT MATTERS: a member being placed, or private, has no number here', async () => {
    const db = freshDb();
    setRatingPrivate('hidden', true);
    room(db, 'r1', [['host', 'player'], ['newbie', 'player'], ['hidden', 'player']]);
    const [{ members }] = await list(db);
    const newbie = members!.find((m) => m.id === 'newbie')!;
    assert.equal('rating' in newbie, false);
    assert.equal(newbie.in_placement, true);
    assert.equal(newbie.games_played, 3);
    assert.equal('rating' in members!.find((m) => m.id === 'hidden')!, false);
});

test('the host is told the same way inside his room as beside it', async () => {
    const db = freshDb();
    room(db, 'r1', [['host', 'player']]);
    const [{ host, members }] = await list(db);
    const { role, team, ...same } = members![0];
    assert.equal(role, 'player');
    assert.equal(team, null);
    assert.deepEqual(same, host);
});

test('a team room says which side everybody is on', async () => {
    const db = freshDb();
    room(db, 'r1', [['host', 'player'], ['guest', 'player'], ['caster', 'spectator']]);
    db.raw().prepare(`UPDATE lobby_members SET team = CASE user_id WHEN 'host' THEN 1 WHEN 'guest' THEN 2 END`).run();
    const [{ members }] = await list(db);
    assert.deepEqual(members!.map((m) => m.team), [1, 2, null]);
});

test('nobody from the room of a private tournament is listed', async () => {
    const db = freshDb();
    await insertTournament(db, {
        id: 't1', name: 'Private', modId: 'wol', ownerUserId: 'host', format: '1v1',
        teamSource: 'solo', entryMode: 'open', capacity: 8, visibility: 'private', inviteCode: 'K7N9P2XA',
    });
    db.raw().prepare(`INSERT INTO tournament_matches (id, tournament_id, round, position, status) VALUES ('s1', 't1', 1, 0, 'pending')`).run();
    room(db, 'secret', [['guest', 'player']], 's1');
    assert.equal(JSON.stringify(await list(db)).includes('guest'), false);
});

test('a list that could not be read says nothing, never an empty room', async () => {
    const broken = { prepare() { throw new Error('locked'); } } as unknown as Db;
    assert.equal(await membersByRoom(broken, ['r1']), null);
    assert.equal((await membersByRoom(broken, []))!.size, 0);
    assert.doesNotMatch(listMembersSql(2), /player_ratings/);
});
