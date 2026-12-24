/**
 * The picture behind a player's name on their profile (designs 140 and 153, migration 0039).
 *
 * <p>A cover is the painting of a war, named by the id of that war's medal, and only a player who
 * won the medal may wear it; or the picture of a mod, `mod:<id>`, which anybody may. The launcher
 * owns the pictures: the server stores an id and says which one is worn, so a war or a mod added to
 * the catalogue needs nothing here.</p>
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

/** The server does not know the catalogue of mods, so it checks the shape of the id and no more: a
 * launcher that does not know the mod draws its usual picture. */
const MOD_COVER = /^mod:[a-z0-9][a-z0-9._-]{0,63}$/;

/** A mod's picture: it takes no medal, and says nothing about its owner. */
export function isModCover(cover: string | null | undefined): boolean {
    return typeof cover === 'string' && MOD_COVER.test(cover);
}

/** Strict: what the endpoint accepts. Anything else is a 400, never a silent fallback. */
export function parseProfileCover(raw: unknown): string | null {
    if (raw === COVER_AUTO) return COVER_AUTO;
    return typeof raw === 'string' && (isModCover(raw) || warIds().includes(raw)) ? raw : null;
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
    /** What the player chose: 'auto', a war or a mod. A war no longer won reads as 'auto'. */
    chosen: string;
    /** The war or the mod whose picture is drawn, or null for 'auto' with no war won. */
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
    const chosen = isModCover(stored) || won.includes(stored) ? stored : COVER_AUTO;
    return { chosen, shown: chosen === COVER_AUTO ? won[0] ?? null : chosen, won };
}

/**
 * The fields of a standing about its owner's cover. What they chose and what they may choose are for
 * themselves. A painting says which medal its owner holds, and a private rating hides their medals:
 * then it is left out for everybody else, and so is having none. A mod's picture says nothing of the
 * sort, and stays.
 */
export function coverFields(cover: ProfileCover | null, who: { self: boolean; ownerPrivate: boolean }) {
    if (!cover) return {};
    if (who.self) {
        return {
            profile_cover_shown: cover.shown,
            profile_cover: cover.chosen,
            profile_covers_won: cover.won,
            // This server takes 'mod:<id>'. An older one answers it with a 400.
            profile_cover_mods: true,
        };
    }
    return who.ownerPrivate && !isModCover(cover.shown) ? {} : { profile_cover_shown: cover.shown };
}
