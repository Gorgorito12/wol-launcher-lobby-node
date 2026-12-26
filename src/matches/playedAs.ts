/**
 * Whether a match was played as COMPETITIVE, for every query that joins `lobbies l` to `matches m`.
 *
 * `lobbies.competitive` used to answer it, because a room kept for life the kind it was created
 * with. Since `room_settings` (design 162) the host can change it between two games, so that column
 * says what the room is NOW: a rated 2v2 would turn "casual" in everybody's history the moment its
 * room did, and its recording, still on its way, would be refused.
 *
 * The match already says it. A casual room is the first thing ratabilityReason refuses, before
 * anything about the game itself, so `not_competitive` means casual, and having been rated, or
 * refused for any later reason, means competitive. Two reasons answer nothing (a mod outside the
 * ladder is refused before the room is even looked at; seasons are gone), nor does a row older than
 * the columns: there the room is still the best there is. A match whose lobby row is gone stays
 * NULL, "not known", and never becomes casual.
 */
export const PLAYED_COMPETITIVE_SQL =
    `(CASE WHEN l.id IS NOT NULL THEN
           CASE WHEN m.unrated_reason = 'not_competitive' THEN 0
                WHEN m.rated = 1 THEN 1
                WHEN m.unrated_reason NOT IN ('mod_not_ranked', 'season_closed') THEN 1
                ELSE l.competitive END
      END)`;
