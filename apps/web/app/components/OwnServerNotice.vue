<script setup lang="ts">
import { assertNever } from '#shared/connection'

/**
 * Shown on a connection that runs on a server of the user's own — an Evolution
 * server or a Telegram bridge supplied when it was created (`ownServer` on the
 * public instance). New ones are no longer created (#308) and Automata v2.0 will
 * removes them, so this says so while the connection still works, and what
 * moving it costs: a new link by QR code and new connector tokens.
 *
 * Role-aware like every other notice: a member is told who can move it, not
 * handed steps they cannot take.
 */
const props = defineProps<{
  kind: Extract<InstanceKind, 'whatsapp' | 'telegram'>
  canManage: boolean
}>()

const copy = computed(() => {
  switch (props.kind) {
    case 'whatsapp':
      return {
        server: 'Evolution server',
        aServer: 'an Evolution server',
        account: 'WhatsApp',
        relink: 'scan the QR code with your phone',
        history: 'WhatsApp history is imported again while the phone is being linked',
      }
    case 'telegram':
      return {
        server: 'Telegram bridge',
        aServer: 'a Telegram bridge',
        account: 'Telegram',
        relink: 'link the account by QR code',
        history: 'chats sync again once it is linked',
      }
    default:
      return assertNever(props.kind, 'connection kind')
  }
})
</script>

<template>
  <NoticeCard :title="`Upcoming Automata v2.0 will remove connections on your own ${copy.server}`">
    <template #description>
      <p class="mt-1 text-sm text-muted-foreground">
        This connection runs on {{ copy.aServer }} supplied when it was created,
        not the one this app is configured with. It keeps working until v2.0,
        which will run every connection on this app's own server.
      </p>
    </template>

    <p v-if="canManage" class="text-sm text-muted-foreground">
      To move it, create a new {{ copy.account }} connection and {{ copy.relink }};
      {{ copy.history }}. Then connect your AI to the new connection and delete
      this one. Connector tokens belong to this connection, so they stop working
      when it is deleted.
    </p>
    <p v-else class="text-sm text-muted-foreground">
      Someone who manages this connection has to move it to this app's own server
      before then.
    </p>
  </NoticeCard>
</template>
