<script setup lang="ts">
/**
 * Shown on a WhatsApp dashboard while this deployment's Evolution server runs
 * stock Evolution API (`stockEvolution` on the status answer, decided server
 * side by `deployment-evolution-flavour.ts`). Automata v2.0 will work only with our
 * fork, so this says so while everything still works.
 *
 * The fix belongs to whoever runs the deployment, so the wording is the same
 * for every role: it names who acts, and never asks the reader to press
 * anything.
 */
defineProps<{
  version?: string
}>()

const guide = 'https://github.com/ju-li/automata-mcp/blob/main/docs/whatsapp.md#moving-from-stock-evolution-237'
</script>

<template>
  <NoticeCard title="Upcoming Automata v2.0 will drop support for Evolution API">
    <template #description>
      <p class="mt-1 text-sm text-muted-foreground">
        This app's WhatsApp server runs stock {{ version ? `Evolution API ${version}` : 'Evolution API' }}.
        Automata now runs on its own fork, Automata
        WhatsApp Server, and v2.0 will work only with it. This connection keeps
        working until then.
      </p>
    </template>

    <p class="text-sm text-muted-foreground">
      Whoever runs this deployment has to switch the Evolution image to
      <span class="font-mono">ghcr.io/operational-intelligence-inc/automata-whatsapp-server</span>,
      the version this release's <span class="font-mono">docker-compose.yml</span> pins.
      With a large message table, follow
      <a :href="guide" target="_blank" rel="noopener" class="underline">Moving from stock Evolution 2.3.7</a>
      first.
    </p>
  </NoticeCard>
</template>
