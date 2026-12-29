-- General achievements: the medals that do not depend on a mod are held once, under mod_key '*'.
-- Nothing is deleted or changed: the per-mod rows stay for launchers that do not know the general list.
WITH ranked AS (
    SELECT user_id, achievement_id, tier, earned_at, match_id, tournament_id, revoked_at,
           MAX(seen_at) OVER (PARTITION BY user_id, achievement_id, tier) AS any_seen,
           ROW_NUMBER() OVER (PARTITION BY user_id, achievement_id, tier
                              ORDER BY (revoked_at IS NOT NULL), earned_at, mod_key) AS n
      FROM player_achievements
     WHERE mod_key <> '*' AND achievement_id IN (
        'baptism_of_fire', 'first_blood', 'veteran', 'conqueror', 'field_marshal',
        'steadfast', 'marathon', 'year_of_service', 'unstoppable', 'invincible',
        'phoenix', 'revenge', 'giant_slayer', 'graduate', 'promotion',
        'on_top', 'perfect_placement', 'the_return', 'ranked_debut', 'ladder_regular',
        'duelist', 'gladiator', 'elite', 'contender', 'legend',
        'team_debut', 'team_graduate', 'squadmate', 'coalition', 'grand_alliance',
        'old_guard', 'vanguard', 'high_command', 'old_acquaintances', 'brothers_in_arms',
        'all_rounder', 'lightning_war', 'endless_siege', 'ready_for_battle', 'skirmisher',
        'minuteman', 'diplomat', 'cosmopolitan', 'host', 'in_the_bracket',
        'finalist', 'champion', 'organiser', 'welcome_party', 'big_stage',
        'flawless', 'patron', 'player_of_the_month', 'grandmaster', 'number_one',
        'iron_streak', 'centurion', 'legion', 'emperor', 'triple_crown',
        'back_to_back', 'polymath', 'living_legend'
     )
)
INSERT OR IGNORE INTO player_achievements
       (user_id, mod_key, achievement_id, tier, earned_at, match_id, tournament_id, seen_at, revoked_at)
SELECT user_id, '*', achievement_id, tier, earned_at, match_id, tournament_id, any_seen, revoked_at
  FROM ranked WHERE n = 1;
