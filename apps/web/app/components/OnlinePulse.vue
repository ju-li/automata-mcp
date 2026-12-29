<script setup lang="ts">
import { Loader2Icon } from '@lucide/vue'

/**
 * For someone whose phone warns that this linked device is about to be logged
 * out as inactive: shows the account online for a few seconds. Rendered only
 * while the deployment doesn't already do it daily for this connection.
 */
const props = defineProps<{ id: string, disabled?: boolean }>()

const { busy, run } = useApiAction()

function goOnline() {
  return run(() => $fetch(`/api/instances/${props.id}/online-pulse`, { method: 'POST' }), {
    success: 'Your account was shown as online and is offline again.',
    failure: 'Could not show the account as online',
  })
}
</script>

<template>
  <section class="space-y-4">
    <div class="space-y-1">
      <h2 class="font-heading text-lg font-semibold">
        WhatsApp says "Logging out today"?
      </h2>
      <p class="text-sm text-muted-foreground">
        WhatsApp can log out linked devices it considers inactive, even when your AI uses this
        connection every day. Going online for about 10 seconds may stop that, but we can't
        promise it. Contacts who can see when you're online or last seen will see it.
      </p>
    </div>
    <Button variant="outline" :disabled="busy || disabled" @click="goOnline">
      <Loader2Icon v-if="busy" class="size-4 animate-spin" />
      {{ busy ? 'Online for a few seconds…' : 'Go online briefly' }}
    </Button>
    <p v-if="disabled" class="text-xs text-muted-foreground">
      Available while the account is connected.
    </p>
  </section>
</template>
