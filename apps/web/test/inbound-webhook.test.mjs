/**
 * Inbound webhooks over real HTTP: the secret is checked before the body, an
 * oversized Evolution delivery is acknowledged rather than refused (#503), and
 * only a real rename queues a group lookup.
 */
import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { registerHooks } from 'node:module'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && !/\.[a-z]+$/.test(specifier)) return next(`${specifier}.ts`, context)
    return next(specifier, context)
  },
})

const config = { webhookSecret: '' }
let server, port, limits, inbound
let logged = []
let reached = 0
const info = console.info

before(async () => {
  // h3 is a dependency of nuxt's, not ours.
  const nuxt = createRequire(createRequire(import.meta.url).resolve('nuxt/package.json'))
  const h3 = await import(pathToFileURL(nuxt.resolve('h3')).href)
  Object.assign(globalThis, {
    createError: h3.createError,
    defineEventHandler: h3.defineEventHandler,
    useRuntimeConfig: () => config,
    isMcpPath: path => path.startsWith('/mcp'),
  })
  limits = await import('../server/utils/body-limit.ts')
  inbound = await import('../server/utils/inbound-webhook.ts')
  Object.assign(globalThis, limits, inbound)
  const app = h3.createApp()
  app.use((await import('../server/middleware/00-body-limit.ts')).default)
  app.use(h3.defineEventHandler(async (event) => {
    reached++
    return { body: await h3.readBody(event) }
  }))
  server = http.createServer(h3.toNodeListener(app)).listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  port = server.address().port
  console.info = line => logged.push(line)
})
after(() => {
  console.info = info
  server.closeAllConnections()
  server.close()
})
beforeEach(() => { config.webhookSecret = ''; logged = []; reached = 0 })

const post = (path, body, headers = {}) => new Promise((resolve, reject) => {
  const req = http.request({ port, host: '127.0.0.1', path, method: 'POST', headers: { 'content-type': 'application/json', ...headers } }, (res) => {
    let text = ''
    res.on('data', chunk => text += chunk).on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }))
  })
  req.on('error', reject)
  if (body !== undefined) req.end(body)
  else req.flushHeaders()
})
const delivery = (instance, size) => JSON.stringify({ event: 'groups.update', instance, data: [{ id: '1@g.us', subject: 'x'.repeat(size) }] })
const sized = body => ({ 'content-length': Buffer.byteLength(body) })

test('a delivery within the cap reaches the route whole', async () => {
  const body = delivery('wa-small', 1000)
  assert.deepEqual(await post('/api/webhook/evolution', body, sized(body)), { status: 200, body: { body: JSON.parse(body) } })
  assert.deepEqual(logged, [])
})

test('an oversized Evolution delivery is acknowledged unread and logged once', async () => {
  const body = delivery('wa-big', 3 * 1024 * 1024) // no secret configured, so the small cap holds
  for (const headers of [sized(body), { 'transfer-encoding': 'chunked' }]) {
    assert.deepEqual(await post('/api/webhook/evolution', body, headers), { status: 200, body: { ok: true } })
  }
  assert.equal(reached, 0)
  assert.deepEqual(logged, [`[webhook] acknowledged an oversized groups.update delivery for wa-big without reading it (${body.length} bytes)`])
})

test('what is logged of a forged delivery cannot break the line', () => {
  inbound.noteDiscardedDelivery({ bytes: 1, head: '{"event":"a\nb","instance":"x y"' })
  assert.deepEqual(logged, ['[webhook] acknowledged an oversized unknown delivery for unknown without reading it (1 bytes)'])
})

test('past the discard limit, and on every other route, 413 stands', async () => {
  assert.equal((await post('/api/webhook/evolution', undefined, { 'content-length': limits.WEBHOOK_DISCARD_LIMIT + 1 })).status, 413)
  assert.equal((await post('/api/webhook/telegram', undefined, { 'content-length': limits.WEBHOOK_BODY_LIMIT + 1 })).status, 413)
  assert.equal((await post('/api/auth/login', undefined, { 'content-length': limits.API_BODY_LIMIT + 1 })).status, 413)
  assert.equal(reached, 0)
})

test('a missing or wrong secret is refused before the body arrives', async () => {
  config.webhookSecret = 'right'
  for (const path of ['/api/webhook/evolution', '/api/webhook/telegram', '/api/webhook/evolution?x=1']) {
    // The body is declared and never sent: only an answer that does not wait for it returns.
    assert.equal((await post(path, undefined, { 'content-length': 1000 })).status, 401)
    assert.equal((await post(path, undefined, { 'content-length': 1000, 'x-webhook-secret': 'wrong' })).status, 401)
  }
  assert.equal((await post('/api/webhook/evolution', '{}', { 'content-length': 2, 'x-webhook-secret': 'right' })).status, 200)
})

test('with the secret, a large delivery is read while the budget has room, and the budget comes back', async () => {
  config.webhookSecret = 'right'
  const body = delivery('wa-large', 3 * 1024 * 1024)
  const headers = { ...sized(body), 'x-webhook-secret': 'right' }
  // Declared, never finished: each holds its share of the budget.
  const held = Array.from({ length: limits.LARGE_WEBHOOK_BUDGET / limits.LARGE_WEBHOOK_BODY_LIMIT }, () => {
    const req = http.request({ port, host: '127.0.0.1', path: '/api/webhook/evolution', method: 'POST', headers: { 'content-length': limits.LARGE_WEBHOOK_BODY_LIMIT, 'x-webhook-secret': 'right' } })
    req.on('error', () => {}).write('{')
    return req
  })
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.deepEqual((await post('/api/webhook/evolution', body, headers)).body, { ok: true })
  assert.equal(reached, 0)
  for (const req of held) req.destroy()
  await new Promise(resolve => setTimeout(resolve, 200))
  for (const h of [headers, { 'transfer-encoding': 'chunked', 'x-webhook-secret': 'right' }]) {
    assert.deepEqual((await post('/api/webhook/evolution', body, h)).body, { body: JSON.parse(body) })
  }
  const huge = delivery('wa-huge', limits.LARGE_WEBHOOK_BODY_LIMIT)
  assert.deepEqual((await post('/api/webhook/evolution', huge, { ...sized(huge), 'x-webhook-secret': 'right' })).body, { ok: true })
})

test('a partial entry with a subject is a rename; complete metadata only lists names', () => {
  const { renamed, listed } = inbound.groupUpdates([
    { id: 'renamed@g.us', subject: 'New' },
    { id: 'full@g.us', subject: 'Same', participants: [{ id: '1@lid' }] },
    { id: 'muted@g.us', announce: true },
    null,
  ])
  assert.deepEqual(renamed, ['renamed@g.us'])
  assert.deepEqual([...listed], [['full@g.us', 'Same']])
  assert.equal(inbound.groupUpdates({ id: 'a@g.us', subject: 'x' }).renamed.length, 0)
})
