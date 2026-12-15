#!/usr/bin/env node
/**
 * Live chat diagnostic: one tiny completion per account, with raw HTTP capture.
 * Prints every upstream request/response so a queue answer is evidence, not a claim.
 *
 *   node --experimental-strip-types scripts/diag-chat.ts personal
 *   node --experimental-strip-types scripts/diag-chat.ts <accountId>
 */

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import yaml from 'yaml'
import { randomUUID } from 'node:crypto'

const dshHome = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
const profileDir = process.env.DSH_PROFILE_DIR?.trim() || join(dshHome, 'profiles', 'web')
const credPath = join(dshHome, '.credentials.yaml')

const accountId = process.argv[2] ?? 'personal'
const modelId = process.argv[3]
const budgetMs = Number(process.argv[4] ?? 90_000)
const modelTransport = (process.argv[5] as 'http' | 'legacy' | undefined) ?? undefined

const credsText = readFileSync(credPath, 'utf8')
const patKey = `QODER_PAT_${accountId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`
const pat = (credsText.match(new RegExp(`\\n  ${patKey}: (\\S+)`)) || [])[1]
if (!pat) throw new Error(`missing ${patKey} in ${credPath}`)

const patch = yaml.parse(readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8').replace(/!!js\s+/g, ''))
const entry = patch.find(item => item && item.id === 'qoder-worker')
const account = entry.config.accounts.find(a => a.id === accountId)
if (!account) throw new Error(`unknown account ${accountId}`)
const model = modelId ?? (account.models ?? []).find(m => m.enabled !== false)?.id
console.log(`[diag] account=${accountId} region=${account.region} vpc=${account.vpcInstance ?? '-'} model=${model} budget=${budgetMs}ms`)

const t0 = Date.now()
const stamp = () => `${String(Date.now() - t0).padStart(6)}ms`

const rawFetch: typeof fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
  const method = init?.method ?? 'GET'
  const label = `${stamp()} --> ${method} ${url}`
  console.log(label)
  const response = await fetch(input as never, init)
  const type = response.headers.get('content-type') ?? '-'
  console.log(`${stamp()} <-- ${response.status} ${response.statusText} ct=${type}`)
  if (!response.ok || type.includes('application/json')) {
    const clone = response.clone()
    const text = await clone.text().catch(() => '<unreadable>')
    console.log(`${stamp()} ${response.ok ? '   ' : '!! '}body: ${text.slice(0, 2000)}`)
  }
  if (url.includes('ask/queue/status')) {
    for (const [tag, mutate] of [
      ['ALT fresh requestSetId', (u: URL) => u.searchParams.set('requestSetId', randomUUID())],
      ['ALT drop queueType', (u: URL) => u.searchParams.delete('queueType')],
      ['ALT queueType=p1', (u: URL) => u.searchParams.set('queueType', 'p1')],
    ] as const) {
      const alt = new URL(url)
      mutate(alt)
      const h = new Headers(init?.headers as HeadersInit)
      h.set('x-request-id', randomUUID())
      h.set('X-Request-Id', randomUUID())
      try {
        const probe = await fetch(alt, { method: 'GET', headers: h })
        const body = await probe.text()
        console.log(`${stamp()} [${tag}] ${probe.status} ${body.slice(0, 400)}`)
      } catch (error) {
        console.log(`${stamp()} [${tag}] failed ${(error as Error).message}`)
      }
    }
  }
  return response
}

const { createQoderTransport, readQoderUmidCache } = await import('../src/qoder/transport/index.ts')
const { accountScope } = await import('../src/dsh/accounts.ts')
const { createUserMessage } = await import('@deepseek-ai/dsh-llm')

const transport = createQoderTransport({
  region: accountScope(account),
  resolvePat: async () => pat,
  resolveMachineIdentity: () => readQoderUmidCache(account.region),
  fetch: rawFetch,
  modelQueueMaxWaitMs: budgetMs,
  ...(modelTransport ? { modelTransport } : {}),
  logger: {
    debug: (...args: unknown[]) => console.log(`${stamp()} [debug]`, ...args),
    warn: (...args: unknown[]) => console.log(`${stamp()} [warn]`, ...args),
    error: (...args: unknown[]) => console.log(`${stamp()} [error]`, ...args),
  },
} as never)

const controller = new AbortController()
const timer = setTimeout(() => controller.abort(), budgetMs + 30_000)

let chunks = 0
let text = ''
try {
  for await (const chunk of transport.stream({
    provider: `dsh-qoder-worker-${accountId}`,
    model,
    messages: [createUserMessage({ content: [{ type: 'text', text: 'Reply with exactly: OK' }], source: { kind: 'user' } })],
    signal: controller.signal,
  } as never)) {
    chunks++
    if (chunk.type === 'text-delta' || chunk.type === 'text') text += chunk.text ?? ''
    if (chunks <= 6 || chunk.type === 'finish') console.log(`${stamp()} chunk#${chunks}`, JSON.stringify(chunk).slice(0, 300))
  }
  console.log(`\n[diag] RESULT ok chunks=${chunks} text=${JSON.stringify(text.slice(0, 200))} elapsed=${Date.now() - t0}ms`)
} catch (error) {
  const e = error as Record<string, unknown>
  console.log(`\n[diag] RESULT failed elapsed=${Date.now() - t0}ms`)
  console.log('  name   :', e.name)
  console.log('  message:', e.message)
  console.log('  code   :', e.code)
  for (const key of ['httpStatus', 'upstreamCode', 'failure', 'source', 'queue', 'details']) {
    if (e[key] !== undefined) console.log(`  ${key.padEnd(7)}:`, JSON.stringify(e[key]).slice(0, 1500))
  }
  if (e.cause) console.log('  cause  :', (e.cause as Error)?.message ?? JSON.stringify(e.cause))
  process.exitCode = 1
} finally {
  clearTimeout(timer)
}
