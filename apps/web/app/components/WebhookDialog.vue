<script setup lang="ts">
/**
 * Create or edit one outgoing webhook. Mounted when opened, so it always starts
 * from the row it was given.
 */
const props = defineProps<{
  instanceId: string
  kind: InstanceKind
  /** Absent when creating. */
  webhook?: WebhookRow
}>()
const emit = defineEmits<{ close: [], created: [secret: string], saved: [] }>()

const { busy, run } = useApiAction()

const url = ref(props.webhook?.url ?? '')
const allChats = ref(!props.webhook?.sources)
const sources = ref<string[]>(props.webhook?.sources ?? [])
const textOnly = ref(props.webhook?.textOnly ?? false)
const idsOnly = ref(props.webhook ? !props.webhook.includeText : false)
const headerName = ref(props.webhook?.headerName ?? '')
const headerValue = ref('')

const picker = useChatPicker({ instanceId: props.instanceId, kind: props.kind, jids: sources })

const storedHeader = computed(() => Boolean(props.webhook?.headerName))

/** What is missing, said beside the button. The server checks the rest. */
const missing = computed(() => {
  if (!url.value.trim()) return 'Enter a URL.'
  if (!allChats.value && !sources.value.length) return 'Choose at least one chat.'
  if (headerName.value.trim() && !headerValue.value.trim() && !storedHeader.value) return 'Enter the header\'s value.'
  if (!headerName.value.trim() && headerValue.value.trim()) return 'Enter the header\'s name.'
  return ''
})

/** `undefined` leaves a stored header alone; `null` removes it. */
function headerBody() {
  const name = headerName.value.trim()
  const value = headerValue.value.trim() || undefined
  if (!name) return props.webhook && !storedHeader.value ? undefined : null
  if (name === props.webhook?.headerName && !value) return undefined
  return { name, value }
}

async function save() {
  const body = {
    url: url.value.trim(),
    sources: allChats.value ? null : sources.value,
    textOnly: textOnly.value,
    includeText: !idsOnly.value,
    header: headerBody(),
  }
  const base = `/api/instances/${props.instanceId}/webhooks`
  if (props.webhook) {
    const id = props.webhook.id
    const done = await run(() => $fetch(`${base}/${id}`, { method: 'PATCH', body }), {
      success: 'Webhook saved',
      failure: 'Could not save the webhook',
    })
    if (done) emit('saved')
    return
  }
  const created = await run(() => $fetch<{ secret: string }>(base, { method: 'POST', body }), {
    failure: 'Could not create the webhook',
  })
  if (created) emit('created', created.secret)
}
</script>

<template>
  <Dialog :open="true" @update:open="value => { if (!value) emit('close') }">
    <DialogContent class="flex max-h-[90vh] flex-col overflow-hidden sm:max-w-xl">
      <DialogHeader>
        <DialogTitle>{{ webhook ? 'Edit webhook' : 'Add webhook' }}</DialogTitle>
        <DialogDescription>
          Each new message this account receives is posted to your URL as JSON.
        </DialogDescription>
      </DialogHeader>

      <form id="webhook-form" class="min-h-0 min-w-0 flex-1 space-y-6 overflow-y-auto px-1" @submit.prevent="save">
        <div class="space-y-2">
          <Label for="webhook-url">URL</Label>
          <Input id="webhook-url" v-model="url" type="url" placeholder="https://" autocomplete="off" />
        </div>

        <div class="space-y-3">
          <p class="text-sm font-medium">
            Chats
          </p>
          <ScopeModeRadio
            v-model="allChats"
            name="webhook-chats"
            all-label="All chats"
            some-label="Only selected chats"
            :bulk="picker.bulk.value"
            @bulk="picker.applyBulk($event)"
          />
          <div v-if="!allChats" class="flex h-96 min-w-0 flex-col">
            <ChatPicker :picker="picker" search-label="Search conversations" addable />
          </div>
        </div>

        <div class="space-y-3">
          <p class="text-sm font-medium">
            Filters <span class="font-normal text-muted-foreground">(optional)</span>
          </p>
          <div class="flex items-start gap-3">
            <Checkbox id="webhook-text-only" v-model="textOnly" class="mt-0.5" />
            <div>
              <Label for="webhook-text-only" class="font-normal">Text messages only</Label>
              <p class="mt-0.5 text-xs text-muted-foreground">
                Leaves out photos, voice notes, files, polls and everything else.
              </p>
            </div>
          </div>
          <div class="flex items-start gap-3">
            <Checkbox id="webhook-ids-only" v-model="idsOnly" class="mt-0.5" />
            <div>
              <Label for="webhook-ids-only" class="font-normal">Send IDs only</Label>
              <p class="mt-0.5 text-xs text-muted-foreground">
                Leaves out message text, contact and chat names, and file names. Your AI can read
                the message by its chat and ID.
              </p>
            </div>
          </div>
        </div>

        <div class="space-y-2">
          <p class="text-sm font-medium">
            Header <span class="font-normal text-muted-foreground">(optional)</span>
          </p>
          <div class="grid gap-2 sm:grid-cols-2">
            <Input v-model="headerName" aria-label="Header name" placeholder="X-Api-Key" autocomplete="off" />
            <Input
              v-model="headerValue"
              type="password"
              aria-label="Header value"
              :placeholder="storedHeader ? 'Leave empty to keep the value' : 'Value'"
              autocomplete="new-password"
            />
          </div>
          <p class="text-xs text-muted-foreground">
            Sent with every request, so your URL can refuse everyone else.
          </p>
        </div>
      </form>

      <DialogFooter class="items-center">
        <p v-if="missing" class="mr-auto text-xs text-muted-foreground">
          {{ missing }}
        </p>
        <Button type="button" variant="outline" @click="emit('close')">
          Cancel
        </Button>
        <Button type="submit" form="webhook-form" :disabled="busy || Boolean(missing)">
          {{ webhook ? 'Save' : 'Add webhook' }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
