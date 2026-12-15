/**
 * Remaining-quota summary shown beside each account's models.
 *
 * The composer labels are rendered per option, so the account status is read once
 * and shared: one RPC call per account feeds every model row of that account, and a
 * refresh replaces the whole map rather than patching one entry.
 *
 * Quota is account-level, not model-level: upstream reports its credit pools per
 * subscription, so a per-model remainder would be invented data. The map is
 * therefore keyed by provider route, which is exactly one account, and carries every
 * pool that account reports rather than a single combined figure.
 */

import type { QoderAccountInfo, QoderQuota } from '../qoder/account.ts'
import type { QoderCredentialCopy } from './locales.ts'
import type { QoderRpcCaller } from './rpc-client.ts'

/** What one model row shows beside its name. */
export interface QoderModelExtras {
  /** Effective image capability for this very model, after the manual override. */
  supportsImages?: boolean
}

/** Which upstream bucket a pool came from; only the label depends on it. */
export type QoderQuotaPoolKey = 'base' | 'addon' | 'org' | 'dedicated'

/** One credit pool of one account. */
export interface QoderQuotaPool {
  key: QoderQuotaPoolKey
  remaining?: number
  total?: number
  /** Consumed amount, when upstream reports it, so a panel can show both sides. */
  used?: number
  unit: string
}

/** One account's contribution to the labels. */
export interface QoderQuotaSummary {
  /** Every credit pool the account reports, in display order. */
  pools?: readonly QoderQuotaPool[]
  /** Per-model extras, keyed by model id. */
  models?: ReadonlyMap<string, QoderModelExtras>
}

/** How often the shared summary is refreshed; upstream bills one call per read. */
const defaultRefreshMs = 5 * 60 * 1000

export interface QoderQuotaTarget {
  /** Account id the RPC addresses. */
  accountId: string
  /** Provider route the composer label is keyed by. */
  providerId: string
}

export interface QoderQuotaSummaryOptions {
  /**
   * Accounts to summarize.
   *
   * Both identifiers are carried because they are different keys: the label looks a
   * row up by provider route, while the RPC addresses an account by id.
   */
  targets?(): readonly QoderQuotaTarget[]
  refreshMs?: number
}

/**
 * Every credit pool the account reports.
 *
 * A plan keeps its subscription quota and a separately purchased package in two
 * buckets (`userQuota` and `addOnQuota`), so reporting only the first one silently
 * hides credits the subscriber still holds — a trial account shows 205/300 while
 * 900/900 sits unused.
 */
export function quotaPools(info: QoderAccountInfo | undefined): QoderQuotaPool[] {
  const usage = info?.usage
  if (usage === undefined) return []
  const candidates: readonly (readonly [QoderQuotaPoolKey, QoderQuota | undefined])[] = [
    ['base', usage.userQuota],
    ['addon', usage.addOnQuota],
    ['org', usage.orgResourcePackage],
    ...(usage.dedicatedResourcePackages ?? [])
      .map(pkg => ['dedicated', pkg] as const satisfies readonly [QoderQuotaPoolKey, QoderQuota]),
  ]
  const pools: QoderQuotaPool[] = []
  for (const [key, pool] of candidates) {
    if (pool === undefined) continue
    if (pool.remaining === undefined && pool.total === undefined) continue
    pools.push({
      key,
      ...pool.remaining === undefined ? {} : { remaining: pool.remaining },
      ...pool.total === undefined ? {} : { total: pool.total },
      ...pool.used === undefined ? {} : { used: pool.used },
      unit: pool.unit,
    })
  }
  return pools
}

/** Locale key naming each pool, so no label invents a provider term. */
export const quotaPoolLabelKeys: Readonly<Record<QoderQuotaPoolKey, QoderCredentialCopy>> = {
  base: 'quotaPoolBase',
  addon: 'quotaPoolAddOn',
  org: 'quotaPoolOrg',
  dedicated: 'quotaPoolDedicated',
}

function poolValue(pool: QoderQuotaPool): string {
  if (pool.remaining !== undefined && pool.total !== undefined) return `${pool.remaining}/${pool.total}`
  if (pool.total !== undefined) return String(pool.total)
  return pool.remaining === undefined ? '' : String(pool.remaining)
}

/** "基础 205/300 · 个人资源包 900/900 credits" */
export function formatQuotaPools(
  pools: readonly QoderQuotaPool[],
  t: (key: QoderCredentialCopy, values?: Record<string, string | number>) => string,
): string {
  if (pools.length === 0) return ''
  const parts = pools.map(pool => `${t(quotaPoolLabelKeys[pool.key])} ${poolValue(pool)}`.trim())
  const unit = pools[0]?.unit
  return unit === undefined ? parts.join(' · ') : `${parts.join(' · ')} ${unit}`
}

/** Shared, subscribable quota summary per provider route. */
export function createQuotaSummary(rpc: QoderRpcCaller, options: QoderQuotaSummaryOptions = {}) {
  let summaries = new Map<string, QoderQuotaSummary>()
  const listeners = new Set<() => void>()
  let pending: AbortController | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  const refreshMs = options.refreshMs ?? defaultRefreshMs

  const publish = (next: Map<string, QoderQuotaSummary>) => {
    if (next === summaries) return
    summaries = next
    for (const listener of listeners) listener()
  }

  const refresh = () => {
    const targets = options.targets?.() ?? []
    pending?.abort()
    pending = undefined
    if (targets.length === 0) {
      publish(new Map())
      return
    }
    const controller = new AbortController()
    pending = controller
    void (async () => {
      const next = new Map<string, QoderQuotaSummary>()
      for (const target of targets) {
        const result = await rpc.call('account', { accountId: target.accountId }, controller.signal)
        if (controller.signal.aborted) return
        if (!result.ok) continue
        const pools = quotaPools(result.value)
        next.set(target.providerId, pools.length === 0 ? {} : { pools })
      }
      if (pending !== controller) return
      pending = undefined
      publish(next)
    })()
  }

  return {
    refresh,
    dispose() {
      pending?.abort()
      pending = undefined
      if (timer !== undefined) clearInterval(timer)
      timer = undefined
      summaries = new Map()
      listeners.clear()
    },
    getSnapshot: (): ReadonlyMap<string, QoderQuotaSummary> => summaries,
    subscribe(listener: () => void) {
      listeners.add(listener)
      if (listeners.size === 1) {
        refresh()
        timer = setInterval(refresh, refreshMs)
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size !== 0) return
        if (timer !== undefined) clearInterval(timer)
        timer = undefined
        pending?.abort()
        pending = undefined
        summaries = new Map()
      }
    },
  }
}
