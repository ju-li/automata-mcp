-- For the app's outgoing webhooks on new messages.
--
-- chats.joined_at: when this account joined a channel or supergroup. Joining one
-- fetches messages from before that, which are not new to anyone; the app leaves
-- them out by this. NULL for other chats, and until the chat's entity is next
-- seen (the dialog sync brings it).
--
-- sessions.webhook_messages: whether the session's webhook also gets
-- `messages.new`. Set by the app, only while something wants it.
--
-- Both only touch the catalog. The lock wait is capped as in 0012.
SET LOCAL lock_timeout = '5s';
ALTER TABLE chats ADD COLUMN IF NOT EXISTS joined_at timestamptz;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS webhook_messages boolean NOT NULL DEFAULT false;
SET LOCAL lock_timeout = DEFAULT;
