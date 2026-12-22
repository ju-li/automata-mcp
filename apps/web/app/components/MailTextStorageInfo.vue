<script setup lang="ts">
/**
 * What storing a mailbox's email text means (#331), said once for both places
 * that offer it: the "Store email text on server" dialog on the mailbox's page
 * and the Test connection step of setup.
 */
withDefaults(defineProps<{
  /** The sync found this server's own search ignores message text. */
  unsupported?: boolean
  /** The organization's email text storage limit; absent = none (self-hosted). */
  limitBytes?: number
  /** What the organization already stores. */
  orgBytes?: number
  /** Open with what the server's own search does; off where a warning above already said it. */
  lead?: boolean
}>(), { lead: true })
</script>

<template>
  <div class="space-y-2 text-sm text-muted-foreground">
    <p>
      <template v-if="!lead" />
      <template v-else-if="unsupported">
        Your mail server can't search inside emails.
      </template>
      <template v-else>
        Searching inside emails uses your mail server's own search.
      </template>
      Store email text on this server, encrypted, and your AI assistant searches that instead:
      every synced folder, by whole words and the start of words.
    </p>
    <p>
      Each synced email's text is downloaded from your mail server once, encrypted, and stored with
      an encrypted search index, newest emails first. Only the text is stored, never attachments,
      and your emails stay unread on the server.
    </p>
    <p v-if="limitBytes">
      It counts toward your organization's {{ formatSize(limitBytes) }} of email text storage
      ({{ formatSize(orgBytes ?? 0) }} used); when that is full, the oldest emails' text is dropped first.
    </p>
    <p>
      You can turn it off at any time, which deletes the stored text.
    </p>
  </div>
</template>
