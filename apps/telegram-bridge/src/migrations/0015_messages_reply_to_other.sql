-- messages.reply_to_other: what a message answers when that is in another chat
-- (Telegram's "reply in another chat"): {"chatId": "-100…", "messageId": 5}.
-- `reply_to_id` stays NULL there, since readers take it as an id in this chat.
-- NULL for everything stored before this migration; nothing refetches those.
--
-- Only touches the catalog. The lock wait is capped as in 0012.
SET LOCAL lock_timeout = '5s';
ALTER TABLE messages ADD COLUMN IF NOT EXISTS reply_to_other jsonb;
SET LOCAL lock_timeout = DEFAULT;
