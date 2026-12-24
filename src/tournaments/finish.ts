/**
 * Closing a tournament: the ONE way it becomes `finished`, whoever decided its last match.
 *
 * <p>Three paths decide a final: a reported game (advance.ts), a walkover and a disqualification
 * (rest.ts). Each used to finish it by itself, so anything that must happen once when a tournament
 * ends had three places to be forgotten in.</p>
 *
 * <p>What happens once: every player's ELO and place on the tournament's ladder are written down, so
 * the bracket keeps the badges its players had that day (design 155), and the medals are looked at.
 * It runs after the final's points were applied, because every caller does.</p>
 */
import type { AppContext } from '../context';
import type { Db } from '../db';
import { effectiveRatings } from '../elo/ladder';
import { isRatingPrivate } from '../elo/ratingPrivacy';
import { ladderRanks } from '../stats/rest';
import { noteTournamentFinished } from '../achievements/hooks';
import type { TournamentFormat } from './entrants';
import * as store from './store';

export interface FinalRating {
    rank: number;
    rating: number;
}

/** The ladder a tournament of this format is played on. */
export function ladderOf(format: TournamentFormat): 'default' | 'team' {
    return format === '1v1' ? 'default' : 'team';
}

/**
 * Finish a running tournament. False when it was not running, which is what a second report of the
 * same final gets, and then nothing is written down again.
 */
export async function closeTournament(
    ctx: AppContext,
    tournamentId: string,
    championEntrantId: string | null,
    log?: { warn(o: object, msg: string): void },
): Promise<boolean> {
    if (!await store.finishTournament(ctx.db, tournamentId, championEntrantId)) return false;
    try {
        await keepFinalRatings(ctx, tournamentId);
    } catch (err) {
        // The tournament has finished either way; without them it shows today's badges.
        log?.warn({ tournament_id: tournamentId, err: String(err) }, 'the final badges were not kept');
    }
    void noteTournamentFinished(ctx, tournamentId);
    return true;
}

/** Write down the badge of everybody who entered. Whoever has none to show is left without. */
async function keepFinalRatings(ctx: AppContext, tournamentId: string): Promise<void> {
    const t = await store.getTournament(ctx.db, tournamentId);
    if (!t) return;
    const players = [...new Set([...(await store.loadRosters(ctx.db, tournamentId)).values()].flat())];
    const mode = ladderOf(t.format);
    const ranks = await ladderRanks(ctx, players, mode);
    const ratings = await effectiveRatings(ctx.db, players, mode);

    const final = new Map<string, FinalRating>();
    for (const id of players) {
        // 0 is "being placed", and nobody but him sees that number. A private rating has no rank here.
        const rank = ranks.get(id) ?? 0;
        const rating = ratings.get(id)?.rating;
        if (rank > 0 && rating !== undefined) final.set(id, { rank, rating });
    }
    await store.saveFinalRatings(ctx.db, tournamentId, final);
}

/**
 * The badges written down when a tournament finished, or null when none were: it is not over, or it
 * ended before they were kept. Whoever hides his rating TODAY is left out, whatever he did then.
 */
export async function finalRatingsOf(
    db: Db,
    t: Pick<store.TournamentRow, 'id' | 'status' | 'final_ratings_at'>,
): Promise<Map<string, FinalRating> | null> {
    if (t.status !== 'finished' || !t.final_ratings_at) return null;
    const kept = await store.loadFinalRatings(db, t.id);
    for (const id of [...kept.keys()]) if (isRatingPrivate(id)) kept.delete(id);
    return kept;
}
