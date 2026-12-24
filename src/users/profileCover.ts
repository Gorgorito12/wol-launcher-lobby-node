/**
 * The painting behind a player's name on their profile (design 140, migration 0039).
 *
 * <p>A cover is the painting of a war, named by the id of that war's medal, and only a player who
 * won the medal may wear it. The launcher owns the pictures: the server stores an id and says which
 * one is worn, so a war added to the catalogue needs nothing here.</p>
 */
import type { Db } from '../db';
import { WOL_SET } from '../achievements/catalog';

/** Whatever the player's latest war medal is. The default. */
export const COVER_AUTO = 'auto';

/** The game whose medals carry paintings. */
const COVER_MOD = 'wol';

/** Every war of the catalogue, by medal id. */
export function warIds(): string[] {
    return WOL_SET.flatMap((g) => g.items)
        .filter((d) => d.id.startsWith('war_') && d.rule.kind === 'matchup_win')
        .map((d) => d.id);
}

/** Strict: what the endpoint accepts. Anything else is a 400, never a silent fallback. */
export function parseProfileCover(raw: unknown): string | null {
    if (raw === COVER_AUTO) return COVER_AUTO;
    return typeof raw === 'string' && warIds().includes(raw) ? raw : null;
}

/** The wars this player has won, the latest first. A revoked medal is not one of them. */
export async function wonWars(db: Db, userId: string): Promise<string[]> {
    const ids = warIds();
    const rows = await db.prepare(
        `SELECT achievement_id AS id FROM player_achievements
          WHERE user_id = ? AND mod_key = ? AND revoked_at IS NULL
            AND achievement_id IN (${ids.map(() => '?').join(', ')})
          ORDER BY earned_at DESC, achievement_id`,
    ).bind(userId, COVER_MOD, ...ids).all<{ id: string }>();
    return (rows.results ?? []).map((r) => r.id);
}

export interface ProfileCover {
    /** What the player chose: 'auto' or a war. A war no longer won reads as 'auto'. */
    chosen: string;
    /** The war whose painting is drawn, or null while they have won none. */
    shown: string | null;
    /** Every war they may choose. */
    won: string[];
}

/** Null for a player the server does not know. */
export async function profileCover(db: Db, userId: string): Promise<ProfileCover | null> {
    const row = await db.prepare('SELECT profile_cover FROM users WHERE id = ?')
        .bind(userId).first<{ profile_cover: string | null }>();
    if (!row) return null;
    const won = await wonWars(db, userId);
    const stored = row.profile_cover ?? COVER_AUTO;
    const chosen = won.includes(stored) ? stored : COVER_AUTO;
    return { chosen, shown: chosen === COVER_AUTO ? won[0] ?? null : chosen, won };
}
