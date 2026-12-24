# Webhooks

A webhook posts each new message a connection receives to a URL you choose, as
JSON. Use it to start an n8n, Zapier or Make workflow, or to feed your own
server, without polling.

WhatsApp connections only for now. On the hosted service webhooks are part of
Pro; self-hosted, there is no limit beyond 20 per connection.

## Setting one up

Open the connection and choose **Webhooks → Add webhook**. An organization
admin can do this, or the member who created the connection.

- **URL.** Must be `https://`. Self-hosted with `ALLOW_PRIVATE_TARGETS=true`,
  plain `http://` and private addresses work too.
- **Chats.** All of them, or only the ones you pick.
- **Text messages only.** Leaves out photos, voice notes, files and polls.
- **Send IDs only.** Leaves out message text, contact and chat names, and file names. Your AI or
  server then reads the message by its chat and ID.
- **Header.** An optional name and value sent with every request, so your URL can
  refuse everyone else.

After saving, a **signing secret** is shown once. **Send test** in the row's menu
posts a sample with the type `webhook.test`.

### n8n

1. Add a **Webhook** node, method `POST`.
2. Under **Authentication** pick **Header Auth** and create a credential with a
   name such as `X-Api-Key` and a long random value.
3. Copy the node's **Production URL** into Automata, with the same header name
   and value.
4. Activate the workflow. n8n answers 404 on the production URL until you do.
5. Choose **Send test** in Automata.

Set the node to respond **Immediately**. Automata waits 10 seconds for an answer,
and a slow workflow that answers at the end is taken for a failure and sent again.

## What is sent

```json
{
  "id": "evt_4f1c…",
  "type": "message.received",
  "connection": { "id": "0b9d…", "type": "whatsapp", "name": "Sales phone" },
  "chat": { "id": "12025550123@s.whatsapp.net", "name": "Maria", "isGroup": false },
  "message": {
    "id": "3EB0…",
    "timestamp": "2026-12-28T09:30:00.000Z",
    "author": "Maria",
    "type": "conversation",
    "text": "Is the order ready?",
    "hasMedia": false
  }
}
```

- `connection` says which connection the message came from. `type` is always
  `whatsapp` for now. `name` is the name you gave it in Automata: it can change,
  so match on `connection.id`. It is sent with **Send IDs only** too.
- `chat.id` is the chat's `jid`, as Automata's WhatsApp tools call it.
- In a group, `message.authorId` says who wrote it: the same value is the same
  person, even when `author` has no name.
- `delayed: true` is added when the message reached Automata more than five
  minutes after it was sent, for example after the phone was offline.
- A file has `hasMedia`, `mediaType`, `mimetype`, `fileName` and `fileSize`, never
  the file itself.
- A `chat.id` ending in `@lid` is WhatsApp's private alias for a person. Its digits
  are not a phone number.

Not sent: messages from the account itself, edits, reactions, deletions and
status updates.

A photo or video sent in HD reaches WhatsApp as two messages, a standard copy and
an HD one. Only the standard copy is sent to your URL. Photos sent together as an
album are one delivery each.

## What to expect

- **Usually within a second or two.** If WhatsApp's event is lost, within about a
  minute.
- **Now and then a message is sent twice**, with the same `id` (also in the
  `webhook-id` header). Ignore an `id` you have already handled.
- **Order is not guaranteed.** Sort by `message.timestamp` if it matters.
- **Only new messages.** A webhook starts from the moment it is added. It also
  starts over from now when you turn it back on, add chats to it, or upgrade
  after your plan stopped covering it. Messages from in between are not sent.
- **A message that reaches Automata more than three days after it was sent is not
  sent on.**

## When your URL fails

Any 2xx answer counts as delivered. Anything else, redirects included, is tried
again after 1, 5 and 15 minutes, then 1, 3, 6 and 12 hours. `Retry-After` is
respected up to an hour.

| Answer | What happens |
| --- | --- |
| 410 | The webhook is turned off: your server asked it to stop |
| 413 | This message is given up; others go on |
| Nothing works for 22 hours | The webhook is turned off |

When a webhook is turned off, everyone who manages the connection gets an email.
The same happens when the person who set it up can no longer manage the
connection. Fix the cause, then choose **Turn on**.

**Recent deliveries** in the row's menu lists the last 50 with the answer your
URL gave. The log is kept for a week and holds no message text.

## Checking the signature

Requests are signed as described by
[Standard Webhooks](https://www.standardwebhooks.com/), which has libraries for
most languages. Checking a secret header is enough for most setups.

- `webhook-id`: the event's `id`
- `webhook-timestamp`: seconds since 1970, of this attempt
- `webhook-signature`: `v1,` and the base64 HMAC-SHA256 of
  `{webhook-id}.{webhook-timestamp}.{raw body}`. The key is the signing secret
  without `whsec_`, base64-decoded.

**New signing secret** in the row's menu replaces it at once.

## Self-hosting

- Messages are found in Evolution's database, so
  `NUXT_EVOLUTION_DATABASE_URL` must be set, as for reading messages.
- `NUXT_WEBHOOK_URL` lets Evolution announce new messages. Without it they are
  found once a minute.
- On an Evolution database with many messages, check that
  `message_instance_ts_idx` exists; see [whatsapp.md](whatsapp.md). The search
  for new messages uses it every minute.
- The signing secret and the header value are stored in clear, like the other
  connection credentials.
