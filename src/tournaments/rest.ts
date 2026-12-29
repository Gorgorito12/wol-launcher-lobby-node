/**
 * The tournament HTTP surface: public reads, entrant actions, owner actions.
 *
 * ---------------------------------------------------------------------------
 * Permission model
 * ---------------------------------------------------------------------------
 * There is no GLOBAL role anywhere — no moderator, no staff flag on `users`. Anybody
 * signed in may create a tournament and becomes its OWNER, with every power over that
 * tournament and none over anybody else's. The guard is `requireTournamentOwner`, which
 * reads `tournaments.owner_user_id` — the same shape as `lobbies.host_user_id` gating kick
 * and start.
 *
 * Since 0016 an owner may let somebody help run THAT tournament: `tournament_managers`, and
 * `requireTournamentManager` on the ten routes that run a bracket. Three routes stay the
 * owner's alone — `cancel`, and appointing or removing a manager — because a co-organiser
 * who can appoint co-organisers is the hole `tournament:transfer` is a maintainer command
 * to avoid. The maintainer still grants nothing: the person handing it out is the owner.
 *
 * One power is deliberately absent: **there is no route that undoes a played result.**
 * Voiding a match that a recording decided touches the anti-cheat story and the ladder, so
 * it stays in the maintainer's CLI where a dry run and a snapshot exist.
 *
 * ---------------------------------------------------------------------------
 * What anybody-can-create costs, and what pays for it
 * ---------------------------------------------------------------------------
 * With no moderator, the brakes are quantitative: a per-user cap on live tournaments, a
 * server-wide cap, a deliberately tiny creation rate limit, a clamped capacity, and a name
 * that is trimmed and length-bounded. A user-created tournament is also never announced to
 * Discord — the role ping is the obvious thing to abuse — which is why `featured` exists
 * and only the CLI sets it.
 *
 * ---------------------------------------------------------------------------
 * Scope of this file today
 * ---------------------------------------------------------------------------
 * Everything below is written in terms of ENTRANTS, which are teams of one in a 1v1 and a
 * whole line-up in a 2v2 or 3v3. A team line-up comes to exist three ways: a captain enters
 * a REGISTERED team (and may choose who plays), a captain names an ADHOC line-up, or players
 * enter alone and the owner MERGES them (draft). Seeding and starting refuse while any line-up
 * is short, and a team match moves the bracket only once the other side has corroborated it
 * (see advance.ts and reportVerdict.ts).
 */
import { entrantPerformances } from './performanceDetail';
import type { FastifyInstance } from 'fastify';
import { Errors, HttpError } from '../lib/errors';
import { uuid, shortId } from '../lib/ids';
import { requireAuth, requireTournamentOwner, requireTournamentManager } from '../middleware/auth';
import { ipRateLimit, userRateLimit, Limits } from '../middleware/rateLimit';
import { createLobby } from '../lobbies/create';
import { finalizeRoom } from '../lobbies/discordAnnounce';
import { isRankedMod } from '../elo/ratability';
import { effectiveRatings, type EffectiveRating } from '../elo/ladder';
import type { AppContext } from '../context';

import {
    validateRoster, entryStatusFor, promoteFromWaitlist, playsInBracket,
    seedByRating, seedByExplicitOrder, teamSourceAllowed, rosterSizeFor,
    chooseRegisteredLineup, incompleteRosters, mergeRefusal, mergedSeat,
    type TournamentFormat, type TeamSource, type WaitlistCandidate, type EntrantStatus,
} from './entrants';
import { generateBracket, advance, disqualify, roundsFor, bracketSize } from './bracket';
import * as store from './store';
import * as teams from '../teams/store';
import { reportVerdictFor } from './advance';
import { clampOffered, configureOfferedCapacity, offeredMax } from './capacity';
import { decideVisibility, mayRenewCode } from './visibility';
import { composeTournamentRoomTitle, TOURNAMENT_ROOM_TITLE_MAX } from './roomTitle';
import {
    invalidateTournament, readDetailCache, readListCache, writeDetailCache, writeListCache,
} from './cache';
import { ladderRanks } from '../stats/rest';
import { isTerminal, mayDelete } from './lifecycle';
import { readCode } from './inviteCode';
import { closeTournament, finalRatingsOf, ladderOf } from './finish';
import { readNote, readStartsAt } from './schedule';
import { announceDecided, announceTurns, justDecided, newlyReady, rivalsIn } from './turns';

// ---------------------------------------------------------------- bounds

/** Live tournaments one person may own at once. Stale ones do not count — see lifecycle.ts. */
const MAX_OWNED_LIVE = 2;

/** Live tournaments the whole server may have. Env-tunable would need a restart anyway. */
const MAX_LIVE_TOURNAMENTS = 10;

const LIST_LIMIT = 50;
const NAME_MAX = 80;
const NAME_MIN = 3;

// The list and detail memos live in ./cache.ts, where the bracket's own writer (advance.ts)
// can invalidate them too.
const invalidate = invalidateTournament;

// ---------------------------------------------------------------- helpers

/**
 * Validate an enum in the ROUTE, not by leaning on the schema.
 *
 * The CHECK constraints in migration 0014 would reject a bad value, but a CHECK violation
 * surfaces as a bare Error and the error handler turns anything that is not an HttpError
 * into a nameless 500. The client deserves the reason.
 */
function readEnum<T extends string>(raw: unknown, allowed: readonly T[], field: string): T {
    if (typeof raw === 'string' && (allowed as readonly string[]).includes(raw)) return raw as T;
    throw Errors.BadRequest(`${field} must be one of: ${allowed.join(', ')}`);
}

function paramId(req: { params: unknown }, key: string): string {
    return (req.params as Record<string, string | undefined>)[key] ?? '';
}

/** A code no other tournament holds. 32^8 makes a clash rare; the unique index makes it safe. */
async function freshInviteCode(ctx: AppContext): Promise<string> {
    for (let i = 0; i < 5; i++) {
        const code = shortId(8);
        if (!await store.getByInviteCode(ctx.db, code)) return code;
    }
    throw Errors.Conflict('Could not mint an invite code; try again.');
}

export function registerTournamentsRest(app: FastifyInstance, ctx: AppContext): void {
    // The places a new tournament may offer follow the rooms this server can open at once.
    configureOfferedCapacity(ctx.config.maxActiveGames);

    // ------------------------------------------------------------ public reads

    app.get('/tournaments', {
        preHandler: [ipRateLimit(ctx, Limits.TournamentsIp)],
    }, async (req, reply) => {
        const now = Date.now();
        let payload = readListCache(now);

        if (payload === null) {
            const rows = await store.listTournaments(ctx.db, LIST_LIMIT);
            // max_capacity tells a launcher what it may offer, so a new limit needs no new launcher
            // and a launcher against an older server, which sends none, keeps asking for 16.
            // private_tournaments: this server understands `visibility` and invite codes, so a
            // launcher may offer them. Absent on an older server, which would make a private
            // request public in silence. schedule: it keeps a date and a note.
            payload = { tournaments: rows.map(listView), max_capacity: offeredMax(), private_tournaments: true, live_view: true, visibility_editable: true, schedule: true };
            writeListCache(payload, now);
        }

        // The caller's own drafts, which the public list hides on purpose. A separate cheap
        // query rather than part of the memo, so the memo stays anonymous — the same split
        // /stats/community uses for its per-user flag.
        //
        // Without this the create-then-open flow is simply broken: a tournament is born a
        // draft, and the person who just made one could not find it again.
        const mine = req.userId
            ? (await store.listOwnDrafts(ctx.db, req.userId)).map(listView)
            : [];

        // Same split for what the caller is playing: a launcher without it files everything under
        // "other tournaments", and the anonymous answer stays cacheable.
        const entries = req.userId ? await store.listMyEntries(ctx.db, req.userId) : [];

        // The ended tournaments only the caller still sees: their own cancelled ones with no
        // game (deletable), and finished ones past the public month they took part in. Its
        // PRESENCE is also how a launcher knows this server can delete a tournament.
        const ended = req.userId ? (await store.listMine(ctx.db, req.userId)).map(listView) : [];

        reply.header('Cache-Control', req.userId ? 'private, max-age=0' : 'public, max-age=60');
        return { ...(payload as object), drafts: mine, my_entries: entries, mine: ended };
    });

    app.get('/tournaments/:id', {
        preHandler: [ipRateLimit(ctx, Limits.TournamentsIp)],
    }, async (req, reply) => {
        const id = paramId(req, 'id');
        const code = readCode((req.query as Record<string, unknown> | undefined)?.code);

        // A private tournament answers 404 to a stranger - not 403, which would confirm that it
        // exists. One cheap read decides it before any cache is consulted.
        const row = await store.getTournament(ctx.db, id);
        if (!row) throw Errors.NotFound('Tournament');
        if (!await store.maySee(ctx.db, row, req.userId, code)) throw Errors.NotFound('Tournament');

        let payload = readDetailCache(id);
        if (!payload) {
            payload = await buildDetail(ctx, id);
            writeDetailCache(id, payload);
        }

        if (row.visibility === 'private') {
            // Never cacheable by anything between us and the player, and the code only for the
            // people who hand it out.
            reply.header('Cache-Control', 'private, max-age=0');
            const runsIt = !!req.userId && (row.owner_user_id === req.userId
                || await store.isManager(ctx.db, id, req.userId));
            return runsIt ? { ...(payload as object), invite_code: row.invite_code } : payload;
        }
        reply.header('Cache-Control', 'public, max-age=60');
        return payload;
    });

    // Which private tournament an invite code opens. Answers only the id and the name, the two
    // things a launcher needs to open it; the detail route then checks the same code again.
    app.get('/tournaments/by-code/:code', {
        preHandler: [ipRateLimit(ctx, Limits.TournamentsIp)],
    }, async (req, reply) => {
        const code = readCode(paramId(req, 'code'));
        const t = code ? await store.getByInviteCode(ctx.db, code) : undefined;
        if (!t) throw Errors.NotFound('Tournament');
        reply.header('Cache-Control', 'private, max-age=0');
        return { id: t.id, name: t.name, status: t.status };
    });

    // ------------------------------------------------------------ create

    app.post('/tournaments', {
        preHandler: [requireAuth(), userRateLimit(ctx, Limits.TournamentCreateUser)],
    }, async (req) => {
        const userId = req.userId!;
        const body = (req.body ?? {}) as {
            name?: unknown; mod_id?: unknown; format?: unknown;
            team_source?: unknown; entry_mode?: unknown; capacity?: unknown; visibility?: unknown;
            starts_at?: unknown; note?: unknown;
        };

        const name = typeof body.name === 'string' ? body.name.trim().slice(0, NAME_MAX) : '';
        if (name.length < NAME_MIN) throw Errors.BadRequest('name too short');

        const modId = typeof body.mod_id === 'string' ? body.mod_id.trim().toLowerCase() : '';
        if (!modId) throw Errors.BadRequest('mod_id is required');

        const format = readEnum<TournamentFormat>(body.format ?? '1v1', ['1v1', '2v2', '3v3'], 'format');
        const teamSource = readEnum<TeamSource>(
            body.team_source ?? 'solo', ['solo', 'registered', 'adhoc', 'draft'], 'team_source');
        const entryMode = readEnum(body.entry_mode ?? 'open', ['open', 'approval'] as const, 'entry_mode');
        const visibility = readEnum(body.visibility ?? 'public', ['public', 'private'] as const, 'visibility');
        const startsAt = readStartsAt(body.starts_at, Date.now()) ?? null;
        const note = readNote(body.note) ?? null;

        if (!teamSourceAllowed(format, teamSource)) {
            throw Errors.BadRequest(`team_source ${teamSource} is not valid for a ${format}`);
        }

        // Every mod is ranked unless the operator narrowed RANKED_MOD_IDS; one outside that
        // list simply produces casual rooms. Saying so is the server's job, and the response
        // echoes what was actually made.
        const ranked = isRankedMod(ctx.config.rankedModIds, modId);

        const owned = await store.countOwnedLive(ctx.db, userId);
        if (owned >= MAX_OWNED_LIVE) throw Errors.TournamentLimitReached(MAX_OWNED_LIVE);

        const live = await store.countAllLive(ctx.db);
        if (live >= MAX_LIVE_TOURNAMENTS) {
            throw Errors.Conflict('Server full — too many tournaments running.');
        }

        const id = shortId(8);
        await store.insertTournament(ctx.db, {
            id, name, modId, ownerUserId: userId,
            format, teamSource, entryMode, capacity: clampOffered(body.capacity),
            visibility, inviteCode: visibility === 'private' ? await freshInviteCode(ctx) : null,
            startsAt, note,
        });
        invalidate(id);

        const created = await store.getTournament(ctx.db, id);
        return {
            ...listView(created as unknown as store.TournamentListRow), ranked,
            // The creator is the one person who must see it at once, to hand it out.
            ...(created?.invite_code ? { invite_code: created.invite_code } : {}),
        };
    });

    // ------------------------------------------------------------ entrant actions

    app.post('/tournaments/:id/entrants', {
        preHandler: [requireAuth(), userRateLimit(ctx, Limits.TournamentWriteUser)],
    }, async (req) => {
        const userId = req.userId!;
        const id = paramId(req, 'id');

        const t = await store.getTournament(ctx.db, id);
        if (!t) throw Errors.NotFound('Tournament');

        const body = (req.body ?? {}) as {
            member_ids?: unknown; display_name?: unknown; team_id?: unknown; invite_code?: unknown;
        };
        // Same 404 a stranger gets from the detail: entering is not a way to learn it exists.
        if (!await store.maySee(ctx.db, t, userId, readCode(body.invite_code))) {
            throw Errors.NotFound('Tournament');
        }
        if (t.status !== 'registration') throw Errors.TournamentClosed();

        // The three ways a line-up comes to exist. All three end in the same frozen copy —
        // what differs is only where the names came from.
        let memberIds: string[];
        let teamId: string | null = null;

        if (t.format === '1v1') {
            // A 1v1 entrant is a team of one, which is what lets one bracket serve both.
            memberIds = [userId];
        } else if (t.team_source === 'registered') {
            const tid = typeof body.team_id === 'string' ? body.team_id : '';
            if (!tid) throw Errors.BadRequest('team_id required for this tournament');
            const team = await teams.getTeam(ctx.db, tid);
            if (!team || team.disbanded_at) throw Errors.NotFound('Team');
            if (team.owner_user_id !== userId) throw Errors.NotTeamCaptain();
            teamId = tid;
            // The roster is COPIED, not referenced. A saved team can drop a player tomorrow
            // and the tournament still has to remember who it accepted — the same reason
            // lobbies.roster_at_start is a snapshot.
            const roster = await teams.listMembers(ctx.db, tid);
            // The captain may say WHO plays - a team carries up to six members and the format
            // fields two or three. Without a choice (every launcher older than it) the first
            // members play, captain first, exactly as before.
            const requested = Array.isArray(body.member_ids)
                ? body.member_ids.filter((x): x is string => typeof x === 'string')
                : null;
            const lineup = chooseRegisteredLineup(roster.map((m) => m.user_id), requested, t.format);
            if (lineup.refusal) throw Errors.RosterInvalid(lineup.refusal);
            memberIds = lineup.memberIds;
        } else if (t.team_source === 'adhoc') {
            memberIds = Array.isArray(body.member_ids)
                ? body.member_ids.filter((x): x is string => typeof x === 'string')
                : [];
        } else {
            // 'draft': everybody enters alone and the owner assembles the sides later, so a
            // registration here is a single player even though the format is a team one.
            memberIds = [userId];
        }

        if (t.format !== '1v1' && t.team_source !== 'draft' && !memberIds.includes(userId)) {
            // The captain plays. Letting somebody enter a line-up they are not in would make
            // "who may open the room" and "who is registered" two different questions.
            throw Errors.BadRequest('the captain must be in the line-up');
        }

        const already = await store.playersAlreadyEntered(ctx.db, id);
        // In draft mode people enter one at a time, so validate against a 1v1-sized roster;
        // the owner's merge is what later produces a line-up of the real size.
        const checkFormat = t.team_source === 'draft' ? '1v1' : t.format;
        const refusal = validateRoster({ format: checkFormat, memberIds, alreadyEntered: already });
        if (refusal) {
            if (refusal === 'already_entered') throw Errors.AlreadyEntered();
            throw Errors.RosterInvalid(refusal);
        }

        // Claim the seat rather than checking for one: a read-then-write cannot work here,
        // because every handler awaits in between and an await is where two registrations
        // interleave. `false` means full or closed, and in both cases the answer is the
        // waitlist. In approval mode no seat is claimed at all until the owner accepts.
        const seat = t.entry_mode === 'approval' ? false : await store.claimSeat(ctx.db, id);
        const status = entryStatusFor(t.entry_mode, seat);

        const solo = t.format === '1v1' || t.team_source === 'draft';
        const displayName = solo
            ? await displayNameOf(ctx, userId)
            : teamId
                ? (await teams.getTeam(ctx.db, teamId))?.name ?? 'Team'
                : (typeof body.display_name === 'string' && body.display_name.trim()
                    ? body.display_name.trim().slice(0, NAME_MAX)
                    : 'Team');

        const entrantId = uuid();
        await store.insertEntrant(ctx.db, {
            id: entrantId, tournamentId: id, kind: solo ? 'solo' : 'team',
            teamId, displayName, captainUserId: userId, status,
        }, memberIds);
        invalidate(id);

        return { entrant_id: entrantId, status, roster_size: rosterSizeFor(t.format), members: memberIds };
    });

    app.post('/tournaments/:id/entrants/:eid/withdraw', {
        preHandler: [requireAuth(), userRateLimit(ctx, Limits.TournamentWriteUser)],
    }, async (req) => {
        const userId = req.userId!;
        const id = paramId(req, 'id');
        const eid = paramId(req, 'eid');

        const t = await store.getTournament(ctx.db, id);
        if (!t) throw Errors.NotFound('Tournament');

        const e = await store.getEntrant(ctx.db, eid);
        if (!e || e.tournament_id !== id) throw Errors.NotFound('Entrant');
        // The captain withdraws the entrant. The owner has /remove for the same effect.
        if (e.captain_user_id !== userId) throw Errors.Forbidden();
        if (t.status === 'running' || t.status === 'finished') {
            throw Errors.Conflict('The bracket has already been drawn.');
        }

        await withdraw(ctx, id, e.id, e.status);
        invalidate(id);
        return { ok: true };
    });

    app.post('/tournaments/:id/matches/:mid/lobby', {
        preHandler: [requireAuth(), userRateLimit(ctx, Limits.TournamentWriteUser)],
    }, async (req, reply) => {
        const userId = req.userId!;
        const id = paramId(req, 'id');
        const mid = paramId(req, 'mid');

        const t = await store.getTournament(ctx.db, id);
        if (!t) throw Errors.NotFound('Tournament');
        if (t.status !== 'running') throw Errors.TournamentMatchNotReady();

        const bracket = await store.loadBracket(ctx.db, id);
        const m = bracket.find((x) => x.id === mid);
        if (!m) throw Errors.NotFound('Match');
        if (m.status !== 'pending' || !m.entrant1Id || !m.entrant2Id) {
            throw Errors.TournamentMatchNotReady();
        }
        if (!(await store.isEntrantMember(ctx.db, mid, userId))) {
            throw Errors.NotTournamentParticipant();
        }

        // Somebody on this match already opened it. Hand back the same room rather than a
        // second one, so both sides pressing the same button end up together.
        const existing = await store.activeLobbyForMatch(ctx.db, mid);
        if (existing) {
            return reply.code(200).send({
                id: existing.id, title: existing.title, host_user_id: existing.host_user_id,
                status: existing.status, tournament_match_id: mid, existing: true,
            });
        }

        const body = (req.body ?? {}) as { mod_combined_hash?: unknown };
        const hash = typeof body.mod_combined_hash === 'string' ? body.mod_combined_hash : '';
        if (!hash) throw Errors.BadRequest('mod_combined_hash required');

        const entrants = await store.listEntrants(ctx.db, id);
        const nameOf = (eid: string) => entrants.find((e) => e.id === eid)?.display_name ?? '?';
        const rounds = t.bracket_size ? Math.log2(t.bracket_size) : roundsFor(entrants.length);

        // The server composes the title. The client displays it and never proposes one:
        // a room name is the one string in this feature that everybody sees. Longer than an
        // ordinary room's, and the entrants' names are never the part that is cut — see
        // roomTitle.ts for the final that read "… · Gommiusta".
        const label = m.round >= rounds ? 'Final' : `R${m.round}`;
        const title = composeTournamentRoomTitle(
            t.name, label, nameOf(m.entrant1Id), nameOf(m.entrant2Id));

        const seats = rosterSizeFor(t.format) * 2;
        const created = await createLobby(ctx, userId, {
            title,
            titleMax: TOURNAMENT_ROOM_TITLE_MAX,
            modId: t.mod_id,
            modCombinedHash: hash,
            maxPlayers: seats,
            askedCompetitive: true,
            tournamentMatchId: mid,
            // Never: a round opening several rooms at once would fire a role-pinged Discord
            // embed and a global toast for each.
            announce: false,
        });
        invalidate(id);

        // The opponent has no reason to look. Everyone on the match except the person who
        // just opened it gets told; they can see the room on their own screen.
        const rivals = (await rivalsIn(ctx, t, [m])).get(mid) ?? new Map();
        const mine = rivals.get(userId)?.entrant_id;
        ctx.globalChat.announceTournamentUpdate({
            kind: 'room_opened',
            tournamentId: t.id,
            tournamentName: t.name,
            tournamentMatchId: mid,
            round: m.round,
            roundsTotal: rounds,
            lobbyId: created.id,
            // Whoever plays the same side as the opener is told that it was not the rival.
            perUser: new Map([...rivals].filter(([u]) => u !== userId).map(([u, rival]) =>
                [u, { youWon: null, rival, openedByRival: rival.entrant_id !== mine }])),
        });

        return reply.code(201).send({ ...created, host_user_id: userId, existing: false });
    });

    // ------------------------------------------------------------ owner actions

    app.patch('/tournaments/:id', {
        preHandler: [requireTournamentManager(ctx), userRateLimit(ctx, Limits.TournamentWriteUser)],
    }, async (req) => {
        const id = paramId(req, 'id');
        const t = (await store.getTournament(ctx.db, id))!;
        const body = (req.body ?? {}) as {
            name?: unknown; capacity?: unknown; entry_mode?: unknown; starts_at?: unknown; note?: unknown;
        };

        // The note is for the players, who go on reading it while they play. Everything else stands
        // from the moment the bracket is drawn, and nothing changes in a tournament that is over.
        const onlyNote = body.note !== undefined && body.name === undefined && body.capacity === undefined
            && body.entry_mode === undefined && body.starts_at === undefined;
        if (t.status === 'finished' || (t.status === 'running' && !onlyNote)) {
            throw Errors.Conflict('The bracket has already been drawn.');
        }
        if (isTerminal(t.status) && (body.note !== undefined || body.starts_at !== undefined)) {
            throw Errors.Conflict('This tournament is already over.');
        }
        const fields: Parameters<typeof store.updateTournamentSettings>[2] = {};

        if (body.name !== undefined) {
            const name = typeof body.name === 'string' ? body.name.trim().slice(0, NAME_MAX) : '';
            if (name.length < NAME_MIN) throw Errors.BadRequest('name too short');
            fields.name = name;
        }
        if (body.capacity !== undefined) {
            const capacity = clampOffered(body.capacity, t.capacity);
            // Lowering below what is already confirmed would make confirmed_count > capacity
            // and every later claim fail for ever.
            if (capacity < t.confirmed_count) {
                throw Errors.Conflict('Capacity cannot be lower than the places already taken.');
            }
            fields.capacity = capacity;
        }
        if (body.entry_mode !== undefined) {
            fields.entryMode = readEnum(body.entry_mode, ['open', 'approval'] as const, 'entry_mode');
        }

        const startsAt = readStartsAt(body.starts_at, Date.now());
        if (startsAt !== undefined) fields.startsAt = startsAt;
        const note = readNote(body.note);
        if (note !== undefined) fields.note = note;

        await store.updateTournamentSettings(ctx.db, id, fields);
        invalidate(id);
        const { startsAt: _date, ...rest } = fields;
        return { ok: true, ...rest, ...(startsAt !== undefined ? { starts_at: startsAt } : {}) };
    });

    app.post('/tournaments/:id/open', {
        preHandler: [requireTournamentManager(ctx), userRateLimit(ctx, Limits.TournamentWriteUser)],
    }, async (req) => {
        const id = paramId(req, 'id');
        const ok = await store.setTournamentStatus(
            ctx.db, id, 'registration', ['draft', 'ready'], 'registration_opened_at');
        if (!ok) throw Errors.Conflict('Registration cannot be opened from this state.');
        invalidate(id);
        return { ok: true, status: 'registration' };
    });

    app.post('/tournaments/:id/close', {
        preHandler: [requireTournamentManager(ctx), userRateLimit(ctx, Limits.TournamentWriteUser)],
    }, async (req) => {
        const id = paramId(req, 'id');
        const ok = await store.setTournamentStatus(ctx.db, id, 'ready', ['registration']);
        if (!ok) throw Errors.Conflict('Registration is not open.');
        invalidate(id);
        return { ok: true, status: 'ready' };
    });

    app.post('/tournaments/:id/entrants/:eid/accept', {
        preHandler: [requireTournamentManager(ctx), userRateLimit(ctx, Limits.TournamentWriteUser)],
    }, async (req) => {
        const id = paramId(req, 'id');
        const eid = paramId(req, 'eid');
        const e = await store.getEntrant(ctx.db, eid);
        if (!e || e.tournament_id !== id) throw Errors.NotFound('Entrant');

        // Accepting takes a seat. If there is none the entrant waits rather than being
        // refused — the owner already said yes, and turning that into a rejection would be
        // the server overruling them.
        const seat = await store.claimSeat(ctx.db, id);
        const next = seat ? 'confirmed' : 'waitlist';
        const ok = await store.setEntrantStatus(ctx.db, eid, next, ['pending', 'waitlist']);
        if (!ok) {
            if (seat) await store.releaseSeat(ctx.db, id);
            throw Errors.Conflict('That entrant is not awaiting a decision.');
        }
        invalidate(id);
        await notifyEntrant(ctx, id, eid, next === 'confirmed' ? 'entry_accepted' : 'entry_promoted');
        return { ok: true, status: next };
    });

    app.post('/tournaments/:id/entrants/:eid/reject', {
        preHandler: [requireTournamentManager(ctx), userRateLimit(ctx, Limits.TournamentWriteUser)],
    }, async (req) => {
        const id = paramId(req, 'id');
        const eid = paramId(req, 'eid');
        const e = await store.getEntrant(ctx.db, eid);
        if (!e || e.tournament_id !== id) throw Errors.NotFound('Entrant');
        // Once the bracket exists an entrant is in a slot; taking him out is a
        // disqualification, which hands his matches on. A rejection would leave the slot
        // pointing at somebody no longer in the tournament.
        const tr = await store.getTournament(ctx.db, id);
        if (tr && (tr.status === 'running' || tr.status === 'finished')) {
            throw Errors.Conflict('The bracket has already been drawn; disqualify instead.');
        }

        await withdraw(ctx, id, eid, e.status, 'rejected');
        invalidate(id);
        return { ok: true };
    });

    /**
     * Draft mode: fold several solo entrants into one team entrant.
     *
     * The third way a line-up comes to exist. Everybody signed up alone, and the owner now
     * decides who plays with whom — useful for a random-teams tournament, and the only mode
     * where the owner rather than a captain composes a side.
     *
     * Only before the bracket is drawn, and only in a team format that asked for it: after
     * `start` the sides are seated in matches and merging would rewrite history.
     */
    app.post('/tournaments/:id/entrants/merge', {
        preHandler: [requireTournamentManager(ctx), userRateLimit(ctx, Limits.TournamentWriteUser)],
    }, async (req) => {
        const id = paramId(req, 'id');
        const t = (await store.getTournament(ctx.db, id))!;
        if (t.team_source !== 'draft') {
            throw Errors.BadRequest('this tournament does not assemble teams by hand');
        }
        if (t.status === 'running' || t.status === 'finished') {
            throw Errors.Conflict('The bracket has already been drawn.');
        }

        const body = (req.body ?? {}) as { entrant_ids?: unknown; display_name?: unknown };
        const ids = Array.isArray(body.entrant_ids)
            ? body.entrant_ids.filter((x): x is string => typeof x === 'string')
            : [];
        const all = await store.listEntrants(ctx.db, id);
        const picked = ids.map((eid) => all.find((e) => e.id === eid));
        switch (mergeRefusal(t.format, ids, picked)) {
            case 'wrong_count':
                throw Errors.BadRequest(`a ${t.format} side needs exactly ${rosterSizeFor(t.format)} entrants`);
            case 'duplicate_entrant':
                throw Errors.BadRequest('an entrant is listed twice');
            case 'unknown_entrant':
                throw Errors.NotFound('Entrant');
            case 'not_solo':
                throw Errors.BadRequest('one of those is already a team');
            // Withdrawn, rejected or ALREADY MERGED: without this a merged player could be
            // folded into a second team and end up on both sides of the bracket.
            case 'not_available':
                throw Errors.EntrantNotAvailable();
        }

        // Everyone who was in the merged entrants becomes the new roster. Reading it from
        // the frozen rows rather than from the captains means a solo entrant that was
        // itself assembled oddly still contributes exactly who it registered.
        const rosters = await store.loadRosters(ctx.db, id);
        const memberIds = ids.flatMap((eid) => rosters.get(eid) ?? []);
        if (memberIds.length !== rosterSizeFor(t.format)) {
            throw Errors.RosterInvalid('wrong_size');
        }

        // The merged side inherits a place only if the pieces held one, and it KEEPS one of
        // theirs: three confirmed solos becoming one team give back two places and keep the
        // third, which keeps `confirmed_count` honest. It used to give all three back and claim
        // one again — but `claimSeat` only works while registration is open, and closing the
        // list is exactly when an organiser forms the teams, so every team formed then landed
        // on the waitlist and could never play.
        const confirmed = picked.filter((e) => e!.status === 'confirmed').length;
        const captain = picked[0]!.captain_user_id;
        const name = typeof body.display_name === 'string' && body.display_name.trim()
            ? body.display_name.trim().slice(0, NAME_MAX)
            : picked.map((e) => e!.display_name).join(' + ').slice(0, NAME_MAX);

        // CLAIM every piece, and put back the ones already claimed if any claim fails: two
        // merges racing for the same player must not both win him. The read above cannot
        // settle that - every handler awaits in between.
        const claimed: { id: string; was: EntrantStatus }[] = [];
        for (const e of picked) {
            const ok = await store.setEntrantStatus(ctx.db, e!.id, 'withdrawn',
                ['pending', 'confirmed', 'waitlist']);
            if (!ok) {
                for (const c of claimed) await store.setEntrantStatus(ctx.db, c.id, c.was, ['withdrawn']);
                throw Errors.EntrantNotAvailable();
            }
            claimed.push({ id: e!.id, was: e!.status });
        }
        // With the pieces out of the way, the line-up must still be one nobody else in this
        // tournament holds - the same rule every registration passes.
        const others = await store.playersAlreadyEntered(ctx.db, id);
        const lineupRefusal = validateRoster({ format: t.format, memberIds, alreadyEntered: others });
        if (lineupRefusal) {
            for (const c of claimed) await store.setEntrantStatus(ctx.db, c.id, c.was, ['withdrawn']);
            if (lineupRefusal === 'already_entered') throw Errors.AlreadyEntered();
            throw Errors.RosterInvalid(lineupRefusal);
        }
        const { release, keeps: seat } = mergedSeat(confirmed);
        for (let i = 0; i < release; i++) await store.releaseSeat(ctx.db, id);
        const entrantId = uuid();
        await store.insertEntrant(ctx.db, {
            id: entrantId, tournamentId: id, kind: 'team', teamId: null,
            displayName: name, captainUserId: captain,
            status: seat ? 'confirmed' : 'waitlist',
        }, memberIds);
        invalidate(id);

        return { entrant_id: entrantId, status: seat ? 'confirmed' : 'waitlist', members: memberIds };
    });

    app.post('/tournaments/:id/seed', {
        preHandler: [requireTournamentManager(ctx), userRateLimit(ctx, Limits.TournamentWriteUser)],
    }, async (req) => {
        const id = paramId(req, 'id');
        const t = (await store.getTournament(ctx.db, id))!;
        if (t.status !== 'ready') throw Errors.Conflict('Close registration before seeding.');

        const entrants = (await store.listEntrants(ctx.db, id)).filter((e) => playsInBracket(e.status));
        if (entrants.length < 2) throw Errors.Conflict('At least two entrants are needed.');

        const rosters = await store.loadRosters(ctx.db, id);
        const seedable = entrants.map((e) => ({
            entrantId: e.id,
            memberIds: rosters.get(e.id) ?? [],
            registeredAt: e.registered_at,
        }));
        // A draft tournament whose teams were never formed seats one player in a room built
        // for four or six, which can never start. Refused here and again at start.
        const incomplete = incompleteRosters(t.format, seedable);
        if (incomplete.length > 0) throw Errors.RosterIncomplete(incomplete, rosterSizeFor(t.format));

        const body = (req.body ?? {}) as { order?: unknown };
        let seeds;
        if (Array.isArray(body.order)) {
            const order = body.order.filter((x): x is string => typeof x === 'string');
            const r = seedByExplicitOrder(seedable, order);
            if (r.reason) throw Errors.BadRequest(`order is ${r.reason.replace('_', ' ')}`);
            seeds = r.seeds;
        } else {
            const mode = t.format === '1v1' ? 'default' : 'team';
            const ratings = await store.ratingsFor(ctx.db, [...rosters.values()].flat(), mode);
            seeds = seedByRating(seedable, ratings);
        }

        await store.setSeeds(ctx.db, id, seeds);
        invalidate(id);
        return { ok: true, seeds };
    });

    app.post('/tournaments/:id/start', {
        preHandler: [requireTournamentManager(ctx), userRateLimit(ctx, Limits.TournamentWriteUser)],
    }, async (req) => {
        const id = paramId(req, 'id');
        const t = (await store.getTournament(ctx.db, id))!;
        if (t.status !== 'ready') throw Errors.Conflict('Close registration before starting.');

        const existing = await store.loadBracket(ctx.db, id);
        if (existing.length > 0) throw Errors.Conflict('The bracket has already been drawn.');

        const entrants = (await store.listEntrants(ctx.db, id)).filter((e) => playsInBracket(e.status));

        // generateBracket throws a bare Error on bad seeding, and the error handler turns
        // anything that is not an HttpError into a nameless 500. So everything it would
        // throw about is checked here first, where the client gets a reason.
        if (entrants.length < 2) throw Errors.Conflict('At least two entrants are needed.');
        const startRosters = await store.loadRosters(ctx.db, id);
        const incomplete = incompleteRosters(t.format,
            entrants.map((e) => ({ entrantId: e.id, memberIds: startRosters.get(e.id) ?? [] })));
        if (incomplete.length > 0) throw Errors.RosterIncomplete(incomplete, rosterSizeFor(t.format));
        const seeds = entrants.map((e) => e.seed);
        if (seeds.some((s) => s === null)) throw Errors.Conflict('Seed the entrants first.');
        const sorted = [...seeds as number[]].sort((a, b) => a - b);
        const contiguous = sorted.every((s, i) => s === i + 1);
        if (!contiguous) throw Errors.Conflict('Seeding is incomplete; seed the entrants again.');

        const matches = generateBracket(
            entrants.map((e) => ({ entrantId: e.id, seed: e.seed as number })), uuid);

        await store.insertBracket(ctx.db, id, matches);
        await store.setBracketSize(ctx.db, id, bracketSize(entrants.length));
        const ok = await store.setTournamentStatus(ctx.db, id, 'running', ['ready'], 'started_at');
        if (!ok) throw Errors.Conflict('The tournament is no longer ready to start.');
        invalidate(id);
        await announceTurns(ctx, id, newlyReady([], matches));

        return { ok: true, rounds: roundsFor(entrants.length), matches: matches.length };
    });

    app.post('/tournaments/:id/matches/:mid/walkover', {
        preHandler: [requireTournamentManager(ctx), userRateLimit(ctx, Limits.TournamentWriteUser)],
    }, async (req) => {
        const id = paramId(req, 'id');
        const mid = paramId(req, 'mid');
        const body = (req.body ?? {}) as { winner_entrant_id?: unknown };
        const winner = typeof body.winner_entrant_id === 'string' ? body.winner_entrant_id : '';
        if (!winner) throw Errors.BadRequest('winner_entrant_id required');

        const bracket = await store.loadBracket(ctx.db, id);
        const result = advance(bracket, mid, winner, 'walkover', await disqualifiedSet(ctx, id));
        if (!result.ok) throw Errors.Conflict(`Cannot award this match: ${result.reason}`);

        // Claim first, exactly as the report path does: two owners clicking at once, or a
        // resent request, must not advance the same winner twice.
        const claimed = await store.claimMatchResult(ctx.db, mid, winner, 'walkover', 'owner', null);
        if (!claimed) throw Errors.Conflict('That match has already been decided.');

        await store.applyMatchUpdates(ctx.db, result.updates.filter((u) => u.id !== mid));
        if (result.tournamentDone) await closeTournament(ctx, id, result.championEntrantId, req.log);
        invalidate(id);
        const after = await store.loadBracket(ctx.db, id);
        await announceDecided(ctx, id, justDecided(bracket, after), req.userId!);
        await announceTurns(ctx, id, newlyReady(bracket, after));
        return { ok: true, tournament_done: result.tournamentDone };
    });

    /**
     * Hand an UNDECIDED tie back to its two entrants, and tell them.
     *
     * <p><b>Nothing is undone here, because nothing was decided.</b> A game whose recording
     * names no winner leaves the bracket slot `pending` and closes the room, and from that
     * moment either entrant can already open a fresh one - `activeLobbyForMatch` only looks at
     * live rooms. The capability was never missing; the ANNOUNCEMENT was. Both players were
     * left staring at a bracket that had quietly given them their match back.</p>
     *
     * <p><b>Refuses a decided match, and that is the line.</b> Its winner is already seated in
     * the round above and its game already counted for the ladder; reversing that has to
     * un-seat one and cannot un-rate the other, which is why it lives in the maintainer's CLI
     * with a dry run and a snapshot. See the note at the head of this file.</p>
     *
     * <p>The one write is closing whatever room is still standing on the slot. Without it the
     * pair hit `closePreviousRooms`' 409 - "you still have a tournament match room open" - the
     * moment they try to do the thing they have just been told to do.</p>
     */
    app.post('/tournaments/:id/matches/:mid/replay', {
        preHandler: [requireTournamentManager(ctx), userRateLimit(ctx, Limits.TournamentWriteUser)],
    }, async (req) => {
        const id = paramId(req, 'id');
        const mid = paramId(req, 'mid');

        const t = await store.getTournament(ctx.db, id);
        if (!t) throw Errors.NotFound('Tournament');
        if (t.status !== 'running') throw Errors.Conflict('That tournament is not running.');

        const bracket = await store.loadBracket(ctx.db, id);
        const m = bracket.find((x) => x.id === mid);
        if (!m) throw Errors.NotFound('Match');
        if (m.status !== 'pending') {
            throw Errors.Conflict('That match has already been decided.');
        }
        if (!m.entrant1Id || !m.entrant2Id) {
            throw Errors.Conflict('That match does not have both sides yet.');
        }

        // Close the leftover, if there is one. Named rather than deleted: the row is history,
        // and POST /matches may still arrive late for a game played in it.
        const stale = await store.activeLobbyForMatch(ctx.db, mid);
        if (stale) {
            await ctx.db.prepare(
                `UPDATE lobbies SET status = 'closed', closed_at = datetime('now') WHERE id = ?`,
            ).bind(stale.id).run();
            await ctx.db.prepare(
                `DELETE FROM lobby_members WHERE lobby_id = ?`,
            ).bind(stale.id).run();
            ctx.rooms.close(stale.id, 4006, 'lobby_closed');
            // Every path that ends a room says so, or the rooms list keeps it until the next poll.
            finalizeRoom(stale.id);
        }

        await store.touch(ctx.db, id);
        invalidate(id);

        // BOTH sides, including whoever asked - unlike room_opened, where the opener can see
        // their own room. Here nobody has done anything yet; the point is that they are told.
        const sides = [
            ...(await memberIdsOf(ctx, m.entrant1Id)),
            ...(await memberIdsOf(ctx, m.entrant2Id)),
        ];
        ctx.globalChat.announceTournamentUpdate({
            kind: 'match_replay',
            tournamentId: t.id,
            tournamentName: t.name,
            tournamentMatchId: mid,
            round: m.round,
            // Rounds are derived from the bracket, exactly as the room_opened path does it:
            // the tournament row carries bracket_size, not a round count.
            roundsTotal: Math.max(...bracket.map((x) => x.round)),
            perUser: new Map(sides.map((u) => [u, { youWon: null }])),
        });

        return { ok: true, closed_lobby_id: stale?.id ?? null };
    });

    app.post('/tournaments/:id/entrants/:eid/disqualify', {
        preHandler: [requireTournamentManager(ctx), userRateLimit(ctx, Limits.TournamentWriteUser)],
    }, async (req) => {
        const id = paramId(req, 'id');
        const eid = paramId(req, 'eid');
        const e = await store.getEntrant(ctx.db, eid);
        if (!e || e.tournament_id !== id) throw Errors.NotFound('Entrant');

        await store.setEntrantStatus(ctx.db, eid, 'disqualified',
            ['pending', 'confirmed', 'waitlist']);

        // Every pending match of theirs whose opponent is already known becomes a walkover.
        // One where the opponent is still unknown stays pending on purpose: there is nobody
        // to award it to yet, and `advance` picks it up when somebody arrives.
        const bracket = await store.loadBracket(ctx.db, id);
        const updates = disqualify(bracket, eid);
        await store.applyMatchUpdates(ctx.db, updates);
        await store.touch(ctx.db, id);
        // A disqualification can settle the FINAL (the other finalist wins it by walkover), and
        // nothing finished the tournament then: it sat 'running' with a champion in its last
        // match. Finish it the way a decided final is finished everywhere else.
        const after = await store.loadBracket(ctx.db, id);
        const final = after.find((m) => m.nextMatchId === null);
        if (final?.winnerEntrantId && (final.status === 'done' || final.status === 'bye')) {
            await closeTournament(ctx, id, final.winnerEntrantId, req.log);
        }
        invalidate(id);
        await announceDecided(ctx, id, justDecided(bracket, after), req.userId!);
        await announceTurns(ctx, id, newlyReady(bracket, after));
        return { ok: true, matches_awarded: updates.length };
    });

    // ---- and these three stay the OWNER's, whatever else they delegate.
    //
    // Cancelling is irreversible. Appointing is the `tournament:transfer` hole with more
    // steps: a co-organiser who can appoint co-organisers can be talked into handing the
    // tournament around, which is exactly why transferring is a maintainer command.

    app.post('/tournaments/:id/managers', {
        preHandler: [requireTournamentOwner(ctx), userRateLimit(ctx, Limits.TournamentWriteUser)],
    }, async (req) => {
        const id = paramId(req, 'id');
        const body = (req.body ?? {}) as { user_id?: unknown };
        const userId = typeof body.user_id === 'string' ? body.user_id.trim() : '';
        if (!userId) throw Errors.BadRequest('user_id is required');

        const t = (await store.getTournament(ctx.db, id))!;
        // The owner already has every power a manager has; a row saying otherwise would be
        // a second source of truth for the same person.
        if (userId === t.owner_user_id) throw Errors.BadRequest('The owner already runs it.');

        // Checked rather than left to the foreign key: an unknown id is the caller's
        // mistake and deserves a 400, not the 500 a constraint violation would produce.
        const known = await ctx.db.prepare(
            `SELECT 1 AS ok FROM users WHERE id = ?`,
        ).bind(userId).first<{ ok: number }>();
        if (!known) throw Errors.BadRequest('No such player.');

        await store.insertManager(ctx.db, id, userId, req.userId!);
        invalidate(id);
        return { ok: true };
    });

    app.post('/tournaments/:id/managers/:uid/remove', {
        preHandler: [requireTournamentOwner(ctx), userRateLimit(ctx, Limits.TournamentWriteUser)],
    }, async (req) => {
        const id = paramId(req, 'id');
        const uid = paramId(req, 'uid');

        // The `changes` count is the answer, the same shape as every other status move
        // here: removing somebody who was never appointed is a mistake worth reporting,
        // not a no-op to smile at.
        const removed = await store.deleteManager(ctx.db, id, uid);
        if (!removed) throw Errors.NotFound('Co-organiser');

        await store.touch(ctx.db, id);
        invalidate(id);
        return { ok: true };
    });

    // Delete (2026-11-11): the owner's, and only a draft, cancelled or abandoned tournament with no
    // game played - one with a game keeps its history. POST like every other action here. The
    // read answers with the right reason; `deleteTournament` re-checks in the statement itself.
    app.post('/tournaments/:id/delete', {
        preHandler: [requireTournamentOwner(ctx), userRateLimit(ctx, Limits.TournamentWriteUser)],
    }, async (req) => {
        const id = paramId(req, 'id');
        const t = await store.getTournament(ctx.db, id);
        if (!t) throw Errors.NotFound('Tournament');
        const played = await store.hasGames(ctx.db, id);
        if (played) throw Errors.Conflict('A game of this tournament was played; it stays as history.');
        if (!mayDelete({ status: t.status, played })) {
            throw Errors.Conflict('Cancel this tournament before deleting it.');
        }
        // A cancelled or abandoned tournament's rooms are already closed; this is defensive.
        for (const lobbyId of await store.openLobbiesForTournament(ctx.db, id)) {
            await ctx.db.batch([
                ctx.db.prepare(
                    `UPDATE lobbies SET status='closed', closed_at=datetime('now') WHERE id = ?`,
                ).bind(lobbyId),
                ctx.db.prepare(`DELETE FROM lobby_members WHERE lobby_id = ?`).bind(lobbyId),
            ]);
            ctx.rooms.close(lobbyId);
        }
        if (!(await store.deleteTournament(ctx.db, id))) {
            throw Errors.Conflict('This tournament can no longer be deleted.');
        }
        invalidate(id);
        return { ok: true, deleted: true };
    });

    // POST /tournaments/:id/visibility { visibility } — the OWNER changes it (a co-organiser may
    // not), and only before the bracket is drawn: entrants joined under one expectation. Going
    // private mints a fresh code; going public clears it. Rooms and match references are derived
    // at read time, so only the caches are dropped.
    app.post('/tournaments/:id/visibility', {
        preHandler: [requireTournamentOwner(ctx), userRateLimit(ctx, Limits.TournamentWriteUser)],
    }, async (req) => {
        const id = paramId(req, 'id');
        const t = await store.getTournament(ctx.db, id);
        if (!t) throw Errors.NotFound('Tournament');
        const body = (req.body ?? {}) as { visibility?: unknown };
        const visibility = readEnum(body.visibility, ['public', 'private'] as const, 'visibility');
        const decision = decideVisibility(t.status, t.visibility, visibility);
        if (decision === 'locked') {
            throw new HttpError(409, 'visibility_locked', 'The bracket is drawn; the visibility can no longer change.');
        }
        if (decision === 'unchanged') {
            return { visibility, ...(visibility === 'private' && t.invite_code ? { invite_code: t.invite_code } : {}) };
        }
        const code = visibility === 'private' ? await freshInviteCode(ctx) : null;
        await ctx.db.prepare(`UPDATE tournaments SET visibility = ?, invite_code = ? WHERE id = ?`)
            .bind(visibility, code, id).run();
        invalidate(id);
        return { visibility, ...(code ? { invite_code: code } : {}) };
    });

    // POST /tournaments/:id/invite-code — the OWNER renews a private tournament's code (a leaked
    // code opens a finished bracket too). Entrants stay in; whoever held only the old code gets 404.
    app.post('/tournaments/:id/invite-code', {
        preHandler: [requireTournamentOwner(ctx), userRateLimit(ctx, Limits.TournamentWriteUser)],
    }, async (req) => {
        const id = paramId(req, 'id');
        const t = await store.getTournament(ctx.db, id);
        if (!t) throw Errors.NotFound('Tournament');
        if (!mayRenewCode(t.visibility)) throw new HttpError(409, 'not_private', 'Only a private tournament has a code.');
        const code = await freshInviteCode(ctx);
        await ctx.db.prepare(`UPDATE tournaments SET invite_code = ? WHERE id = ?`).bind(code, id).run();
        invalidate(id);
        return { invite_code: code };
    });

    app.post('/tournaments/:id/cancel', {
        preHandler: [requireTournamentOwner(ctx), userRateLimit(ctx, Limits.TournamentWriteUser)],
    }, async (req) => {
        const id = paramId(req, 'id');
        const ok = await store.setTournamentStatus(
            ctx.db, id, 'cancelled', ['draft', 'registration', 'ready', 'running'], 'cancelled_at');
        if (!ok) throw Errors.Conflict('This tournament is already over.');

        // Rooms bound to its matches have nothing left to play for. Closing the DB rows and
        // hanging up the sockets is the same pair every other close path does.
        for (const lobbyId of await store.openLobbiesForTournament(ctx.db, id)) {
            await ctx.db.batch([
                ctx.db.prepare(
                    `UPDATE lobbies SET status='closed', closed_at=datetime('now') WHERE id = ?`,
                ).bind(lobbyId),
                ctx.db.prepare(`DELETE FROM lobby_members WHERE lobby_id = ?`).bind(lobbyId),
            ]);
            ctx.rooms.close(lobbyId);
        }
        invalidate(id);
        // Nobody has a match waiting there any more, and their launchers may be counting one.
        ctx.globalChat.announceTournamentChanged(id, [...(await store.loadRosters(ctx.db, id)).values()].flat());
        return { ok: true, status: 'cancelled' };
    });
}

// ---------------------------------------------------------------- shared logic

function listView(t: store.TournamentListRow): Record<string, unknown> {
    return {
        id: t.id,
        name: t.name,
        mod_id: t.mod_id,
        owner_user_id: t.owner_user_id,
        // Additive: a list row can then say whose tournament it is without a second request.
        owner_name: t.owner_name ?? null,
        format: t.format,
        team_source: t.team_source,
        entry_mode: t.entry_mode,
        status: t.status,
        capacity: t.capacity,
        max_capacity: offeredMax(),
        confirmed_count: t.confirmed_count,
        // How many players each entrant fields. Its presence also tells a launcher this server
        // understands a registered captain choosing WHO plays (`member_ids` on entry).
        roster_size: rosterSizeFor(t.format),
        entrant_count: t.entrant_count ?? 0,
        pending_count: t.pending_count ?? 0,
        // Additive. A launcher offers Delete only on one without games.
        has_games: !!t.has_games,
        // Additive (2026-11-13). Absent from an older server, which only had public ones.
        visibility: t.visibility ?? 'public',
        created_at: t.created_at,
        last_activity_at: t.last_activity_at,
        // Additive (2026-12-24), UTC like the two above. The note is only in the detail.
        starts_at: t.starts_at ?? null,
        finished_at: t.finished_at ?? null,
        // Additive (2026-12-28): the Library says who won the last one without opening it.
        winner_name: t.winner_name ?? null,
    };
}

async function memberIdsOf(ctx: AppContext, entrantId: string): Promise<string[]> {
    const r = await ctx.db.prepare(
        `SELECT user_id FROM tournament_entrant_members WHERE entrant_id = ?`,
    ).bind(entrantId).all<{ user_id: string }>();
    return (r.results ?? []).map((x) => x.user_id);
}

/** Best-effort: an entrant who cannot be told is still accepted. */
async function notifyEntrant(
    ctx: AppContext,
    tournamentId: string,
    entrantId: string,
    kind: 'entry_accepted' | 'entry_promoted',
): Promise<void> {
    try {
        const t = await store.getTournament(ctx.db, tournamentId);
        if (!t) return;
        const members = await memberIdsOf(ctx, entrantId);
        ctx.globalChat.announceTournamentUpdate({
            kind,
            tournamentId: t.id,
            tournamentName: t.name,
            perUser: new Map(members.map((u) => [u, { youWon: null }])),
        });
    } catch { /* the entrant is accepted either way */ }
}

async function displayNameOf(ctx: AppContext, userId: string): Promise<string> {
    // The naming rule lives in ONE place: store.USER_DISPLAY_NAME_SQL. It used to be
    // spelled again in JavaScript here, and two copies of "which column wins" are free to
    // disagree — the symptom being a player named one way in a bracket and another in the
    // room they just opened.
    const u = await ctx.db.prepare(
        `SELECT ${store.USER_DISPLAY_NAME_SQL} AS display_name FROM users u WHERE u.id = ?`,
    ).bind(userId).first<{ display_name: string }>();
    return u?.display_name || 'Unknown';
}

async function disqualifiedSet(ctx: AppContext, tournamentId: string): Promise<Set<string>> {
    const rows = await store.listEntrants(ctx.db, tournamentId);
    return new Set(rows.filter((e) => e.status === 'disqualified').map((e) => e.id));
}

/**
 * Take an entrant out and, if that frees a seat, promote whoever has waited longest.
 *
 * The seat is only released when the entrant actually held one — a waitlisted or pending
 * entrant never claimed anything, and releasing on their way out would invent a place the
 * tournament does not have.
 */
async function withdraw(
    ctx: AppContext,
    tournamentId: string,
    entrantId: string,
    currentStatus: string,
    next: 'withdrawn' | 'rejected' = 'withdrawn',
): Promise<void> {
    const moved = await store.setEntrantStatus(
        ctx.db, entrantId, next, ['pending', 'confirmed', 'waitlist']);
    if (!moved) return;
    if (currentStatus !== 'confirmed') return;

    await store.releaseSeat(ctx.db, tournamentId);

    const t = await store.getTournament(ctx.db, tournamentId);
    if (!t) return;
    const free = Math.max(0, t.capacity - t.confirmed_count);
    if (free <= 0) return;

    const candidates: WaitlistCandidate[] = (await store.listEntrants(ctx.db, tournamentId))
        .map((e) => ({ entrantId: e.id, status: e.status, registeredAt: e.registered_at }));

    for (const id of promoteFromWaitlist(candidates, free)) {
        // Claim per promotion rather than trusting the count read above: the seat may have
        // gone to a new registration between that read and this write.
        if (!(await store.claimSeat(ctx.db, tournamentId))) break;
        const ok = await store.setEntrantStatus(ctx.db, id, 'confirmed', ['waitlist']);
        if (!ok) await store.releaseSeat(ctx.db, tournamentId);
    }
}

async function buildDetail(ctx: AppContext, id: string): Promise<unknown> {
    const t = await store.getTournament(ctx.db, id);
    if (!t) throw Errors.NotFound('Tournament');

    const entrants = await store.listEntrants(ctx.db, id);
    const rosters = await store.loadRosterMembers(ctx.db, id);
    const bracket = await store.loadBracket(ctx.db, id);
    const managers = await store.listManagers(ctx.db, id);
    const played = await store.hasGames(ctx.db, id);

    // Every player's place on the tournament's ladder (1v1, or the team ladder for a 2v2/3v3), so
    // the launcher can draw the same badge it draws everywhere else. 0 means not on the ladder yet
    // (being placed): sent as nothing, so no badge gives away a placement number. The rating goes
    // with the place because the badge is cut by ELO; whoever has a place has a public rating.
    // A finished one carries the badges its players had that day, in the same fields, so an older
    // launcher draws them too; `final_badges` says so to one that can put it in words.
    const teamLadder = t.format !== '1v1';
    const everyone = [...rosters.values()].flat().map((m) => m.user_id);
    const final = await finalRatingsOf(ctx.db, t);
    const ranks = final ? null : await ladderRanks(ctx, everyone, ladderOf(t.format));
    const ratings = final ? null : await effectiveRatings(ctx.db, everyone, ladderOf(t.format))
        .catch(() => new Map<string, EffectiveRating>());
    const withRank = (m: store.RosterMember) => {
        const rank = (final ? final.get(m.user_id)?.rank : ranks?.get(m.user_id)) ?? 0;
        return rank > 0
            ? {
                ...m,
                [teamLadder ? 'ladder_rank_team' : 'ladder_rank']: rank,
                ladder_rating: final ? final.get(m.user_id)?.rating : ratings?.get(m.user_id)?.rating,
            }
            : m;
    };
    const owner = await ctx.db.prepare(
        `SELECT avatar_url FROM users WHERE id = ?`,
    ).bind(t.owner_user_id).first<{ avatar_url: string | null }>();
    // The level each entrant played at, once his run is over (src/tournaments/performanceDetail.ts).
    const performances = await entrantPerformances(ctx, t, bracket, entrants, rosters);

    const lobbies = new Map<string, { id: string; host_user_id: string; status: string }>();
    for (const m of bracket) {
        if (m.status !== 'pending') continue;
        const l = await store.activeLobbyForMatch(ctx.db, m.id);
        if (l) lobbies.set(m.id, { id: l.id, host_user_id: l.host_user_id, status: l.status });
    }

    // Why a slot that WAS played has not moved: a team result the other side has not confirmed
    // yet, a game played with other sides than the bracket's, one with no readable result, or
    // one whose players are not the two line-ups. Without it a played match simply sat there
    // undecided and nobody could tell whether to wait, replay or award it.
    const rosterIds = new Map<string, string[]>(
        [...rosters].map(([eid, members]) => [eid, members.map((m) => m.user_id)]));
    const playedMatches = await store.matchIdsOf(ctx.db, t.id);
    const pendingReports = new Map<string, { state: string; match_id: string }>();
    if (t.status === 'running') {
        for (const m of bracket) {
            if (m.status !== 'pending' || !m.entrant1Id || !m.entrant2Id) continue;
            const reported = await store.latestReportForSlot(ctx.db, m.id);
            if (!reported) continue;
            const verdict = await reportVerdictFor(ctx, reported, t.format, m, rosterIds);
            if (!verdict || verdict.kind === 'advance') continue;
            pendingReports.set(m.id, { state: verdict.reason, match_id: reported });
        }
    }

    return {
        id: t.id,
        name: t.name,
        mod_id: t.mod_id,
        owner_user_id: t.owner_user_id,
        owner_name: await displayNameOf(ctx, t.owner_user_id),
        owner_avatar_url: owner?.avatar_url ?? null,
        has_games: played,
        // Both shapes, for the reason `member_ids` and `members` carry below: the ids
        // answer "may I run this", which is what every permission check asks, and the
        // names answer "who are they", which is the only thing a list can draw. A launcher
        // that predates either reads neither and behaves as it always did.
        manager_user_ids: managers.map((m) => m.user_id),
        managers,
        format: t.format,
        team_source: t.team_source,
        entry_mode: t.entry_mode,
        status: t.status,
        visibility: t.visibility ?? 'public',
        capacity: t.capacity,
        max_capacity: offeredMax(),
        confirmed_count: t.confirmed_count,
        bracket_size: t.bracket_size,
        rounds_total: t.bracket_size ? Math.log2(t.bracket_size) : null,
        roster_size: rosterSizeFor(t.format),
        winner_entrant_id: t.winner_entrant_id,
        created_at: t.created_at,
        starts_at: t.starts_at ?? null,
        note: t.note ?? null,
        finished_at: t.finished_at ?? null,
        final_badges: final !== null,
        entrants: entrants.map((e) => ({
            id: e.id,
            kind: e.kind,
            display_name: e.display_name,
            captain_user_id: e.captain_user_id,
            seed: e.seed,
            status: e.status,
            // Both shapes, on purpose. `members` carries the names a team card needs to
            // draw its line-up; `member_ids` stays because every launcher shipped before
            // this field reads that one and nothing else, and dropping it would empty the
            // team bracket with no error to explain why. Same reason `top_map` survived
            // the arrival of `top_maps`.
            member_ids: (rosters.get(e.id) ?? []).map((m) => m.user_id),
            members: (rosters.get(e.id) ?? []).map(withRank),
            // Additive: an older launcher ignores it.
            ...(performances.has(e.id) ? { performance: performances.get(e.id) } : {}),
        })),
        matches: bracket.map((m) => ({
            id: m.id,
            round: m.round,
            position: m.position,
            entrant1_id: m.entrant1Id,
            entrant2_id: m.entrant2Id,
            winner_entrant_id: m.winnerEntrantId,
            status: m.status,
            outcome: m.outcome,
            next_match_id: m.nextMatchId,
            next_slot: m.nextSlot,
            lobby: lobbies.get(m.id) ?? null,
            // 'awaiting_confirmation' | 'teams_mismatch' | 'undecided' | 'lineups_do_not_match',
            // or null. Additive: an older launcher ignores it.
            pending_report: pendingReports.get(m.id) ?? null,
            // The stored match that decided it, so the launcher can open it. Null for a bye, a
            // walkover or a result put in by hand. Additive.
            match_id: playedMatches.get(m.id) ?? null,
        })),
    };
}
