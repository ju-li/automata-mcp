<script setup lang="ts">
import { KeyRoundIcon, TriangleAlertIcon } from '@lucide/vue'

/**
 * Where token steps would show a masked value: either the button that makes
 * one (rotate — the first secret anyone sees, or a replacement), or, once one
 * is on screen, the reminder that it is shown this once.
 *
 * Never a masked token: a placeholder that looks copyable is what people paste.
 */
defineProps<{
  /** A real token is on screen (just generated or just created). */
  known: boolean
  /** Whether this viewer may generate one for this connection. */
  canGenerate: boolean
  /** Why not, when `canGenerate` is false. */
  reason?: string
  busy?: boolean
}>()

const emit = defineEmits<{ generate: [] }>()
</script>

<template>
  <p
    v-if="known"
    class="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm"
  >
    <TriangleAlertIcon class="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
    <span>
      The token in these steps is shown only this once. Copy what you need now, and
      treat it like a password.
    </span>
  </p>
  <div v-else class="space-y-2 rounded-md border bg-muted/40 p-3 text-sm">
    <p class="flex items-start gap-2">
      <KeyRoundIcon class="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span>
        A token is a password your AI uses to reach this connection. Generate one
        to see the steps.
      </span>
    </p>
    <Button v-if="canGenerate" size="sm" :disabled="busy" @click="emit('generate')">
      {{ busy ? 'Generating…' : 'Generate token' }}
    </Button>
    <p v-else-if="reason" class="text-muted-foreground">
      {{ reason }}
    </p>
  </div>
</template>
