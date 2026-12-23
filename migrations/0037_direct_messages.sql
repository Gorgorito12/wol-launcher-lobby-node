-- Private messages between two players (2026-12-22). Kept 30 days so one can be left for
-- somebody who is offline; src/messages/store.ts deletes them after that and never reads past it.
--
-- `id` is the order and the page cursor. `created_at` is epoch milliseconds, like the global
-- chat's `at`, so the launcher formats both alike.
CREATE TABLE direct_messages (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    from_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    to_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    body       TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    read_at    INTEGER
);
CREATE INDEX idx_dm_from ON direct_messages(from_id, to_id, id);
CREATE INDEX idx_dm_to ON direct_messages(to_id, from_id, id);
CREATE INDEX idx_dm_created ON direct_messages(created_at);

-- Who does not want to hear from whom. One way: blocked_id cannot write to blocker_id.
CREATE TABLE user_blocks (
    blocker_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    blocked_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (blocker_id, blocked_id)
);

-- The launcher's "Receive private messages", off. Everybody starts receiving them.
ALTER TABLE users ADD COLUMN messages_off INTEGER NOT NULL DEFAULT 0;
