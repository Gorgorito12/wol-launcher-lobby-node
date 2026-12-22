import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ageFor, type RankAge } from './ages';

/**
 * THE SAME TABLE IS IN THE LAUNCHER (RankAgeTests.TheAgeCutsMatchTheServers). It is literal on
 * purpose: computing it here from the function would test nothing. If a cut ever changes, both
 * tables change in the same edit, or the badge and the Promotion medal disagree.
 */
const TABLE: ReadonlyArray<readonly [number, RankAge]> = [
    [0, 'colonial'], [1035, 'colonial'], [1199, 'colonial'], [1199.4, 'colonial'],
    [1199.6, 'fortress'], [1200, 'fortress'], [1399, 'fortress'], [1399.4, 'fortress'],
    [1399.6, 'industrial'], [1400, 'industrial'], [1500, 'industrial'], [1599, 'industrial'], [1599.4, 'industrial'],
    [1599.6, 'imperial'], [1600, 'imperial'], [1799, 'imperial'], [1799.4, 'imperial'],
    [1799.6, 'sovereign'], [1800, 'sovereign'], [1822, 'sovereign'], [2600, 'sovereign'],
];

test("the age cuts are the launcher's, on the number the screens print", () => {
    for (const [rating, age] of TABLE) assert.equal(ageFor(rating), age, `rating ${rating}`);
});
