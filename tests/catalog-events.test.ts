import test from 'node:test'
import assert from 'node:assert/strict'
import { createCatalogEvents } from '../src/client/catalog-events.ts'
import { createQoderRpcCaller } from '../src/client/rpc-client.ts'
import type { QoderCatalogStatus } from '../src/dsh/rpc-channel.ts'
import { nextTurn } from './helpers/timing.ts'

test('catalog status falls back to a shared JSON read while the event stream is unavailable', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let status: QoderCatalogStatus = { region: 'global', refreshing: false }
  let reads = 0
  const send: typeof fetch = async url => {
    if (String(url).endsWith('/catalogEvents')) return new Response(null, { status: 503 })
    assert.ok(String(url).endsWith('/catalogStatus'))
    reads++
    return Response.json({ ok: true, value: status })
  }
  const rpc = createQoderRpcCaller({ fetch: send })
  const events = createCatalogEvents(rpc, send)
  t.after(() => events.dispose())
  const first: Array<boolean | undefined> = []
  const second: Array<boolean | undefined> = []
  const stopFirst = events.subscribe('global', value => first.push(value?.refreshing))
  const stopSecond = events.subscribe('global', value => second.push(value?.refreshing))
  await nextTurn()
  assert.deepEqual(first, [undefined, false])
  assert.deepEqual(second, first)
  assert.equal(reads, 1)
  status = { region: 'global', refreshing: true }
  t.mock.timers.tick(1000)
  await nextTurn()
  assert.deepEqual(first, [undefined, false, true])
  assert.deepEqual(second, first)
  assert.equal(reads, 2)
  stopFirst()
  stopSecond()
  t.mock.timers.tick(3000)
  await nextTurn()
  assert.equal(reads, 2)
})


test('a stream event re-reads the scoped status instead of publishing the host copy', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // The host's stream describes the account it answers for; publishing it would hand one
  // account's verdict to another. Every event must therefore become a scoped re-read,
  // and the read must name the account it asks about.
  const asked: Array<string | undefined> = []
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const send: typeof fetch = async (url, init) => {
    if (String(url).endsWith('/catalogEvents')) {
      return new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller } }))
    }
    asked.push(JSON.parse(String(init?.body ?? '{}')).accountId)
    return Response.json({
      ok: true,
      value: { region: 'global', refreshing: false, failure: 'fetch', message: 'AUTH: expired' },
    })
  }
  const events = createCatalogEvents(createQoderRpcCaller({ fetch: send }), send)
  t.after(() => events.dispose())
  const statuses: Array<{ failure?: string; message?: string }> = []
  const stop = events.subscribe('global', status => statuses.push({ failure: status?.failure, message: status?.message }), 'acme')
  await nextTurn()
  assert.deepEqual(asked, ['acme'])
  stream.enqueue(new TextEncoder().encode('{"region":"global","refreshing":false}\n'))
  await nextTurn()
  assert.deepEqual(asked, ['acme', 'acme'], 'the stream must trigger a scoped re-read')
  assert.deepEqual(statuses.at(-1), { failure: 'fetch', message: 'AUTH: expired' })
  stream.close()
  await nextTurn()
  stop()
})

test('two accounts in one region keep separate statuses', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const send: typeof fetch = async (url, init) => {
    if (String(url).endsWith('/catalogEvents')) return new Response(null, { status: 503 })
    const { accountId } = JSON.parse(String(init?.body ?? '{}'))
    // acme fails, personal is healthy: the page must be able to tell them apart.
    return Response.json({
      ok: true,
      value: accountId === 'acme'
        ? { region: 'china', refreshing: false, failure: 'fetch', message: 'UPSTREAM_ERROR: 0 models' }
        : { region: 'china', refreshing: false },
    })
  }
  const events = createCatalogEvents(createQoderRpcCaller({ fetch: send }), send)
  t.after(() => events.dispose())
  const seen: Record<string, string | undefined> = {}
  const stopEnterprise = events.subscribe('china', status => { seen.acme = status?.message }, 'acme')
  const stopPersonal = events.subscribe('china', status => { seen.personal = status?.message }, 'personal')
  await nextTurn()
  assert.equal(seen.acme, 'UPSTREAM_ERROR: 0 models')
  assert.equal(seen.personal, undefined, "one account's failure must not appear under the other")
  stopEnterprise()
  stopPersonal()
})
