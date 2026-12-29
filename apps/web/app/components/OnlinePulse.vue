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
  <Button
    variant="outline"
    :disabled="busy || disabled"
    title="Shows this account as online for about 10 seconds. May help if WhatsApp warns it is logging this device out."
    @click="goOnline"
  >
    <Loader2Icon v-if="busy" class="size-4 animate-spin" />
    Ping Online
  </Button>
</template>
