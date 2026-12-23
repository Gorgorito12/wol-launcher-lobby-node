-- Friends (2026-12-23): requests, who may reach a player, appearing offline, rooms for friends.
-- src/friends/store.ts holds the rules; every time here is epoch milliseconds, like 0037.

-- Who may write to this player: everybody, friends only, or nobody. Replaces messages_off, which
-- stays in the table (an older server reading it after a rollback still finds all/none right,
-- because the new code keeps writing it) but is no longer read.
ALTER TABLE users ADD COLUMN messages_from TEXT NOT NULL DEFAULT 'all'
    CHECK (messages_from IN ('all', 'friends', 'none'));
UPDATE users SET messages_from = 'none' WHERE messages_off = 1;

-- Who may invite this player to a room, the same three answers.
ALTER TABLE users ADD COLUMN invites_from TEXT NOT NULL DEFAULT 'all'
    CHECK (invites_from IN ('all', 'friends', 'none'));

-- Left out of the global players list and its count; he still receives everything.
ALTER TABLE users ADD COLUMN appear_offline INTEGER NOT NULL DEFAULT 0;

-- A room only the host's friends, and whoever the host invites, may enter.
ALTER TABLE lobbies ADD COLUMN friends_only INTEGER NOT NULL DEFAULT 0;

-- One row per pair, whoever asked: user_a is the smaller id, so a pair can never be stored twice
-- and "A asked B" while "B asked A" is the same row, which is what lets a crossed request become a
-- friendship at once. A declined, cancelled or ended one is deleted.
CREATE TABLE friendships (
    user_a      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    user_b      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    asked_by    TEXT NOT NULL,
    status      TEXT NOT NULL CHECK (status IN ('pending', 'accepted')),
    asked_at    INTEGER NOT NULL,
    accepted_at INTEGER,
    PRIMARY KEY (user_a, user_b),
    CHECK (user_a < user_b),
    CHECK (asked_by IN (user_a, user_b))
);
CREATE INDEX idx_friendships_b ON friendships(user_b);

-- Who declined whom, for the wait before asking that person again. One row per pair and
-- direction, overwritten by a later decline; nothing older than the wait is ever read.
CREATE TABLE friend_declines (
    decliner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    asker_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    declined_at INTEGER NOT NULL,
    PRIMARY KEY (decliner_id, asker_id)
);

-- Every request sent, for the per-day cap. A row and not the friendships table, because a
-- cancelled request is deleted there and cancelling must not give the request back.
CREATE TABLE friend_requests_sent (
    from_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    to_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    sent_at INTEGER NOT NULL
);
CREATE INDEX idx_friend_requests_sent ON friend_requests_sent(from_id, sent_at);
