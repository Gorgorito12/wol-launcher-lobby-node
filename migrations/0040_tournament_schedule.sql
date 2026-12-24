-- When a tournament is due to start, what its organiser wants the players to read, and the badge each
-- player had when it ended (design 155 in the launcher repo).
--
--   starts_at        - UTC, as `datetime('now')` writes it, or NULL for none. It only TELLS: nothing
--                      starts on it, the organiser does. It does keep a scheduled tournament from
--                      being archived before its day (src/tournaments/lifecycle.ts).
--   note             - up to 500 characters, or NULL.
--   final_ratings_at - when the badges below were taken: the moment the tournament finished. NULL on
--                      every tournament that ended before this migration, whose badges stay today's.
--
--   final_rating, final_rank - a player's ELO and place on the tournament's ladder at that moment.
--                      NULL for whoever was still being placed, kept it private or was off the table.
--
-- All of it is additive; an older launcher ignores the columns and the fields that carry them.
ALTER TABLE tournaments ADD COLUMN starts_at TEXT;
ALTER TABLE tournaments ADD COLUMN note TEXT;
ALTER TABLE tournaments ADD COLUMN final_ratings_at TEXT;
ALTER TABLE tournament_entrant_members ADD COLUMN final_rating REAL;
ALTER TABLE tournament_entrant_members ADD COLUMN final_rank INTEGER;
