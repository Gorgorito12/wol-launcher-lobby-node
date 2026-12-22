/**
 * The rank badges' ages, cut by FIXED ELO since 2026-12-21. A port of the launcher's `RankAges`
 * (Services/Multiplayer/RankAges.cs): the launcher draws the badge, and this side only needs it
 * for the Promotion medal.
 *
 * <p><b>The same literal table is pinned in both test suites</b> (`ages.test.ts` here,
 * `RankAgeTests` in the launcher). Change a cut in one and the other's table must change too, or
 * a player wears a badge the medal does not give him.</p>
 *
 * <p>Ages used to be a SHARE of the table (10 / 25 / 45 / 70 %), so a badge moved when somebody
 * else played. Now it moves only with the player's own rating.</p>
 */

export type RankAge = 'sovereign' | 'imperial' | 'industrial' | 'fortress' | 'colonial';

/** The lowest rating of each age, top down. Below the last one is colonial. */
export const AGE_FLOORS: ReadonlyArray<readonly [RankAge, number]> = [
    ['sovereign', 1800], ['imperial', 1600], ['industrial', 1400], ['fortress', 1200],
];

/**
 * The age a rating wears. Judged on the WHOLE number, the one every screen prints: 1599.6 reads
 * "1600", so it is imperial. Only for a player ON the table; being placed is no age at all.
 */
export function ageFor(rating: number): RankAge {
    const printed = Math.round(rating);
    for (const [age, floor] of AGE_FLOORS) if (printed >= floor) return age;
    return 'colonial';
}
