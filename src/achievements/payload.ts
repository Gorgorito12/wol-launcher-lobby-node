/**
 * The achievements answer the launcher draws (`GET /users/:id/achievements`). Pure.
 *
 * <p>Groups and items in catalogue order, each with what the medal asks, its progress and, once
 * earned, when. Earned means a stored, unrevoked row: a medal stays earned even when the history
 * no longer satisfies it (a voided match).</p>
 *
 * <p><b>Privacy, by leaving things out.</b> A player whose rating is private shows no medals to
 * anybody else (`hidden: 'private'`, nothing more). To others, the medals that are about a rating
 * (the ELO thresholds) never carry the player's number. `unseen` goes to the owner only.</p>
 *
 * <p><b>Two answers (design 169).</b> {@link buildPayload} is the general list and the mods with their
 * own. {@link buildLegacyPayload} is for the launchers that do not know the general list: the lists and
 * totals they always had, read from the same rows ({@link legacyRows}).</p>
 */
import {
    catalogFor, defIn, GENERAL_KEY, isGeneral, legacyCatalogFor, medalsIn, PROMOTION_TIERS, type AchievementGroup,
} from './catalog';
import type { ItemProgress, ModProgress } from './evaluate';
import type { EarnedRow } from './store';

export interface PayloadItem {
    id: string;
    icon: string;
    metal: string;
    name: string;
    condition: string;
    goal?: number;
    value?: number;
    ladder?: string;
    earned_at?: string;
    match?: MedalMatch;
    locked_reason?: string;
    tiers?: Array<{ tier: number; key: string; earned_at?: string; match?: MedalMatch }>;
    tier_reached?: number;
}

/** The match that gave a medal, as its player's history tells it. */
export interface MedalMatch {
    id: string;
    map?: string;
    /** Whoever was on their side; not there in a 1v1. */
    with?: string[];
    /** Neither list is there when the sides of a team match are not known. */
    against?: string[];
}

export interface PayloadGroup {
    id: string;
    enamel: number;
    name: string;
    items: PayloadItem[];
}

export interface AchievementsPayload {
    mod: string;
    total: number;
    earned?: number;
    hidden?: 'private';
    /** The general list first, then the mods. `latest_at` is when the last medal of each was won. */
    mods?: Array<{ mod: string; earned: number; total: number; latest_at?: string }>;
    groups?: PayloadGroup[];
    latest?: MedalRef[];
    unseen?: Array<MedalRef & { mod: string }>;
}

/**
 * One earned medal, with everything a launcher needs to DRAW it without knowing the catalogue:
 * its icon, its metal, the colour of its group, and its English name and condition (the launcher
 * uses its own translation when it knows the id).
 */
export interface MedalRef {
    id: string;
    tier: number;
    metal: string;
    icon: string;
    enamel: number;
    name: string;
    condition: string;
    earned_at: string;
}

/** Which lists an answer reads: {@link catalogFor}, or {@link legacyCatalogFor}. */
export type Catalog = (modKey: string) => readonly AchievementGroup[];

/** A stored medal as a {@link MedalRef}; null when its list no longer has it. */
export function medalRef(modKey: string, id: string, tier: number, earnedAt: string, of: Catalog = catalogFor): MedalRef | null {
    const found = defIn(of(modKey), id);
    if (!found) return null;
    return {
        id, tier, metal: found.def.metal, icon: found.def.icon, enamel: found.group.enamel,
        name: found.def.name, condition: found.def.condition, earned_at: iso(earnedAt),
    };
}

/** ISO-8601 UTC for a stored timestamp. */
function iso(ts: string): string {
    return ts.includes('T') ? ts : `${ts.replace(' ', 'T')}Z`;
}

interface PayloadInput<P> {
    modKey: string;
    /** Every list he has anything in, in the order they are shown. */
    mods: readonly string[];
    progress: P;
    earned: readonly EarnedRow[];
    self: boolean;
    ratingPrivate: boolean;
    /** The matches the medals were won in, by id. */
    matches?: ReadonlyMap<string, MedalMatch>;
}

/** Only medals the catalogue still has count, so a removed medal cannot push "41 of 40". */
function known(rows: readonly EarnedRow[], of: Catalog): EarnedRow[] {
    return rows.filter((r) => defIn(of(r.mod_key), r.achievement_id));
}

/** How many of these medals are in each list. */
export function countByList(rows: readonly EarnedRow[], of: Catalog = catalogFor): Map<string, number> {
    const out = new Map<string, number>();
    for (const r of known(rows, of)) out.set(r.mod_key, (out.get(r.mod_key) ?? 0) + 1);
    return out;
}

/** The answer for a launcher that asked with `general=1`: the general list, or one mod's own medals. */
export function buildPayload(input: PayloadInput<ModProgress | undefined>): AchievementsPayload {
    return build(input, catalogFor, (id) => input.progress?.get(id));
}

/** The answer for a launcher that does not know the general list. `mods` are the mods, most played first. */
export function buildLegacyPayload(input: PayloadInput<ReadonlyMap<string, ModProgress> | undefined>): AchievementsPayload {
    const { progress, modKey, mods } = input;
    return build({ ...input, earned: legacyRows(input.earned, mods) }, legacyCatalogFor,
        (id) => progress?.get(isGeneral(id) ? GENERAL_KEY : modKey)?.get(id));
}

/** The one mod an older launcher is shown a general medal in: the most played of those whose list had it. */
export function legacyHome(id: string, mods: readonly string[]): string | undefined {
    return mods.find((k) => k !== GENERAL_KEY && defIn(legacyCatalogFor(k), id));
}

/**
 * The rows as an older launcher knows them. What was won before design 169 is still stored in its mod
 * and stays there. A general medal won since is only in the general list: it goes to one mod, or he
 * would be counted the same medal once per mod.
 */
export function legacyRows(earned: readonly EarnedRow[], mods: readonly string[]): EarnedRow[] {
    const key = (r: EarnedRow) => `${r.achievement_id}|${r.tier}`;
    const inAMod = new Set(earned.filter((r) => r.mod_key !== GENERAL_KEY).map(key));
    return earned.flatMap((r) => {
        if (r.mod_key !== GENERAL_KEY) return [r];
        const home = inAMod.has(key(r)) ? undefined : legacyHome(r.achievement_id, mods);
        return home ? [{ ...r, mod_key: home }] : [];
    });
}

function build(
    input: Omit<PayloadInput<unknown>, 'progress'>,
    of: Catalog,
    progressOf: (id: string) => ItemProgress | undefined,
): AchievementsPayload {
    const { modKey } = input;
    const total = medalsIn(of(modKey));
    if (input.ratingPrivate && !input.self) return { mod: modKey, total, hidden: 'private' };

    const rows = known(input.earned, of);
    const mine = rows.filter((r) => r.mod_key === modKey);
    const earnedOf = (id: string, tier: number) => mine.find((r) => r.achievement_id === id && r.tier === tier);
    const counts = countByList(rows, of);
    const wonIn = (row: EarnedRow) => {
        const match = row.match_id ? input.matches?.get(row.match_id) : undefined;
        return match ? { match } : {};
    };

    const groups: PayloadGroup[] = of(modKey).map((g) => ({
        id: g.id,
        enamel: g.enamel,
        name: g.name,
        items: g.items.map((def) => {
            const p = progressOf(def.id);
            const item: PayloadItem = {
                id: def.id, icon: def.icon, metal: def.metal, name: def.name, condition: def.condition,
            };
            const ladderItem = def.rule.kind === 'elo';
            if (def.rule.kind === 'elo') item.ladder = def.rule.ladder;
            if (def.rule.kind === 'promotion') {
                item.tiers = PROMOTION_TIERS.map((key, i) => {
                    const row = earnedOf(def.id, i + 1);
                    return row ? { tier: i + 1, key, earned_at: iso(row.earned_at), ...wonIn(row) } : { tier: i + 1, key };
                });
                item.tier_reached = item.tiers.filter((t) => t.earned_at).length;
                return item;
            }
            if (p?.goal !== undefined) item.goal = p.goal;
            if (p?.value !== undefined && (input.self || !ladderItem)) item.value = p.value;
            if (p?.locked) item.locked_reason = p.locked;
            const row = earnedOf(def.id, 0);
            if (row) Object.assign(item, { earned_at: iso(row.earned_at) }, wonIn(row));
            return item;
        }),
    }));

    const latest = [...mine]
        .sort((x, y) => (x.earned_at < y.earned_at ? 1 : x.earned_at > y.earned_at ? -1 : 0))
        .slice(0, 3)
        .map((r) => medalRef(modKey, r.achievement_id, r.tier, r.earned_at, of)!);

    // Rows come oldest first, so the last one of a list is its latest.
    const latestAt = new Map(rows.map((r) => [r.mod_key, iso(r.earned_at)]));
    const mods = [...new Set([...input.mods, ...input.earned.map((r) => r.mod_key)])]
        .filter(Boolean)
        .map((k) => ({
            mod: k, earned: counts.get(k) ?? 0, total: medalsIn(of(k)),
            ...(of === catalogFor && latestAt.has(k) ? { latest_at: latestAt.get(k)! } : {}),
        }));

    const out: AchievementsPayload = {
        mod: modKey, total, earned: counts.get(modKey) ?? 0, mods, groups, latest,
    };
    if (input.self) {
        out.unseen = rows
            .filter((r) => r.seen_at === null)
            .flatMap((r) => {
                const ref = medalRef(r.mod_key, r.achievement_id, r.tier, r.earned_at, of);
                return ref ? [{ ...ref, mod: r.mod_key }] : [];
            });
    }
    return out;
}
