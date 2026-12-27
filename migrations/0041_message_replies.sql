-- Which private message one answers (the launcher's "Reply"), or NULL.
--
-- Only the id: what the quote shows is read from that row, so it is gone with it after the 30 days
-- of src/messages/store.ts and no copy of the text outlives them. No REFERENCES, because the purge
-- deletes the older one first; ids are AUTOINCREMENT and never given out twice.
ALTER TABLE direct_messages ADD COLUMN reply_to INTEGER;
