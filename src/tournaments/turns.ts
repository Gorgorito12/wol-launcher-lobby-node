/**
 * Telling two sides that it is their turn to play each other (design 155): when the bracket is drawn
 * and whenever a result leaves a match with both its sides.
 *
 * <p>The notice names the rival, because "your match is ready" makes somebody open the launcher to
 * find out what it was about. The kind existed since tournaments did and nothing ever sent it.</p>
 */
import type { AppContext } from '../context';
import { effectiveRatings, type EffectiveRating } from '../elo/ladder';
import { ladderRanks } from '../stats/rest';
import { playable, type BracketMatch } from './bracket';
import { ladderOf } from './finish';
import * as store from './store';

/** Who somebody plays, as the notice says it. Absent fields are ones there is nothing to say about. */
export interface RivalNotice {
    entrant_id: string;
    name: string;
    is_team: boolean;
    /** Gives a team the colour it has in the bracket. */
    seed?: number;
    /** The player, in a 1v1. */
    user_id?: string;
    avatar_url?: string | null;
    /** His badge, in a 1v1 and only when he has a place: a placement number is nobody else's. */
    ladder_rank?: number;
    ladder_rating?: number;
}

/** The matches that can be played now and could not before. Pure. */
export function newlyReady(before: readonly BracketMatch[], after: readonly BracketMatch[]): BracketMatch[] {
    const was = new Set(before.filter(playable).map((m) => m.id));
    return after.filter((m) => playable(m) && !was.has(m.id));
}

/** Matches that waited for their two sides and now have a winner. Pure. */
export function justDecided(before: readonly BracketMatch[], after: readonly BracketMatch[]): BracketMatch[] {
    const was = new Set(before.filter(playable).map((m) => m.id));
    return after.filter((m) => m.status === 'done' && m.winnerEntrantId && was.has(m.id));
}

/** For every player of these matches, the side in front of him. */
export async function rivalsIn(
    ctx: AppContext,
    t: Pick<store.TournamentRow, 'id' | 'format'>,
    matches: readonly BracketMatch[],
): Promise<Map<string, Map<string, RivalNotice>>> {
    const entrants = new Map((await store.listEntrants(ctx.db, t.id)).map((e) => [e.id, e] as const));
    const rosters = await store.loadRosterMembers(ctx.db, t.id);
    const membersOf = (id: string | null) => (id ? rosters.get(id) ?? [] : []);

    const solo = t.format === '1v1';
    const players = solo
        ? matches.flatMap((m) => [...membersOf(m.entrant1Id), ...membersOf(m.entrant2Id)]).map((p) => p.user_id)
        : [];
    const ranks = await ladderRanks(ctx, players, ladderOf(t.format));
    const ratings = await effectiveRatings(ctx.db, players, ladderOf(t.format))
        .catch(() => new Map<string, EffectiveRating>());

    const describe = (id: string): RivalNotice => {
        const player = solo ? membersOf(id)[0] : undefined;
        const notice: RivalNotice = {
            entrant_id: id,
            name: player?.display_name ?? entrants.get(id)?.display_name ?? '?',
            is_team: !solo,
        };
        const seed = entrants.get(id)?.seed;
        if (!solo && seed) notice.seed = seed;
        if (player) {
            notice.user_id = player.user_id;
            notice.avatar_url = player.avatar_url;
            const rank = ranks.get(player.user_id) ?? 0;
            if (rank > 0) {
                notice.ladder_rank = rank;
                notice.ladder_rating = ratings.get(player.user_id)?.rating;
            }
        }
        return notice;
    };

    const out = new Map<string, Map<string, RivalNotice>>();
    for (const m of matches) {
        if (!m.entrant1Id || !m.entrant2Id) continue;
        const per = new Map<string, RivalNotice>();
        for (const p of membersOf(m.entrant1Id)) per.set(p.user_id, describe(m.entrant2Id));
        for (const p of membersOf(m.entrant2Id)) per.set(p.user_id, describe(m.entrant1Id));
        out.set(m.id, per);
    }
    return out;
}

/** Tell both sides of every match that has just become playable. Never throws. */
export async function announceTurns(
    ctx: AppContext,
    tournamentId: string,
    ready: readonly BracketMatch[],
): Promise<void> {
    if (ready.length === 0) return;
    try {
        const t = await store.getTournament(ctx.db, tournamentId);
        if (!t || t.status !== 'running') return;
        const rivals = await rivalsIn(ctx, t, ready);
        for (const m of ready) {
            ctx.globalChat.announceTournamentUpdate({
                kind: 'match_ready',
                tournamentId: t.id,
                tournamentName: t.name,
                tournamentMatchId: m.id,
                round: m.round,
                roundsTotal: t.bracket_size ? Math.log2(t.bracket_size) : null,
                perUser: new Map([...(rivals.get(m.id) ?? [])].map(([u, rival]) => [u, { youWon: null, rival }])),
            });
        }
    } catch { /* the bracket says it too, the next time they look */ }
}

/**
 * Tell both sides that an organiser decided their match (a walkover, a disqualification), with the
 * same notice a played one sends. Without it their launcher went on saying that a match waited for
 * them, on the tab and on the page. Whoever decided it is left out: his page has just been read again.
 */
export async function announceDecided(
    ctx: AppContext,
    tournamentId: string,
    decided: readonly BracketMatch[],
    decidedBy: string,
): Promise<void> {
    if (decided.length === 0) return;
    try {
        const t = await store.getTournament(ctx.db, tournamentId);
        if (!t) return;
        const rosters = await store.loadRosters(ctx.db, tournamentId);
        for (const m of decided) {
            const perUser = new Map<string, { youWon: boolean }>();
            for (const side of [m.entrant1Id, m.entrant2Id]) {
                for (const u of (side ? rosters.get(side) : null) ?? []) {
                    if (u !== decidedBy) perUser.set(u, { youWon: side === m.winnerEntrantId });
                }
            }
            ctx.globalChat.announceTournamentUpdate({
                kind: 'match_done',
                tournamentId: t.id,
                tournamentName: t.name,
                tournamentMatchId: m.id,
                round: m.round,
                roundsTotal: t.bracket_size ? Math.log2(t.bracket_size) : null,
                perUser,
            });
        }
    } catch { /* the bracket says it too, the next time they look */ }
}
