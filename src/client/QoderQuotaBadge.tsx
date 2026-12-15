/**
 * Remaining quota for the Qoder account that owns the current model, plus the
 * context tier this session will send.
 *
 * The quota is account-scoped, not model-scoped, so the readout follows the Session's
 * selected provider: switching to another account's group shows that account's
 * balance, and selecting a non-Qoder model hides it entirely.
 *
 * It lives in the composer rather than in a settings page because both facts are
 * asked while chatting, and by then the model is already chosen — so the space shows
 * what is left and lets the reader change the input context without hunting for a
 * second control further along the row.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { contextTiersOf, formatContextTokens } from '../qoder/catalog.ts'
import type { QoderAccountInfo } from '../qoder/account.ts'
import { accountRoute } from '../dsh/credential-contract.ts'
import type { QoderRegion } from '../qoder/region.ts'
import type { QoderCredentialCopy } from './locales.ts'
import { isQoderProvider } from './context-selection.ts'
import { modelsOfAccount, regionOf, type QoderCredentialOperations } from './credential-operations.ts'
import { formatQuotaPools, quotaPools } from './quota-summary.ts'
import { QoderQuotaPanel } from './QoderQuotaPanel.tsx'
import { SessionTierState } from './session-tier-state.ts'
import type { QoderRpcCaller } from './rpc-client.ts'
import css from './QoderQuotaBadge.module.css'

/** The only directory facts this badge reads. */
export interface QuotaDirectoryStore {
  getSnapshot(): { current: { provider: string; model: string } | null } | null
  subscribe(listener: () => void): () => void
}

export interface QoderQuotaBadgeProps {
  directory?: QuotaDirectoryStore
  operations?: Pick<QoderCredentialOperations,
    'getModelSnapshot' | 'subscribeModels' | 'setSessionTier' | 'readSessionTier' | 'subscribeSessionTiers'>
  rpc?: QoderRpcCaller
  t?: (key: QoderCredentialCopy, values?: Record<string, string | number>) => string
  sessionId?: string
  /**
   * Host-provided projection reader.
   *
   * The directory snapshot can lag a model switch by a beat, which left this
   * readout showing one account's balance under another provider's model name.
   */
  useProjection?: <T>(key: 'modelSelection') => T | undefined
}

/** What the host publishes about the model the next request will use. */
interface ModelSelectionProjection {
  next?: { provider?: string; model?: string } | null
  lastUsed?: { provider?: string; model?: string } | null
}

/** How often the balance is re-read while the account stays selected. */
const refreshMs = 5 * 60 * 1000

/** One frozen fallback snapshot: `useSyncExternalStore` must see a stable identity. */
const NO_TIER_SNAPSHOT = { loading: false, saving: false, error: false } as const
const noTierSubscription = (): (() => void) => () => {}

export function QoderQuotaBadge({ directory, operations, rpc, t, sessionId, useProjection }: QoderQuotaBadgeProps) {
  const dir = useSyncExternalStore(
    listener => (directory ? directory.subscribe(listener) : () => {}),
    () => (directory ? directory.getSnapshot() : null),
  )
  const modelSnapshot = useSyncExternalStore(
    listener => (operations ? operations.subscribeModels(listener) : () => {}),
    () => (operations ? operations.getModelSnapshot() : null),
  )

  const projected = useProjection?.<ModelSelectionProjection>('modelSelection')
  const selection = projected?.next ?? projected?.lastUsed ?? undefined
  const provider = selection?.provider ?? dir?.current?.provider
  // The host may publish the id as `provider/model`; the catalog is keyed by the bare id.
  const published = selection?.model ?? dir?.current?.model
  const modelId = published?.includes('/') ? published.slice(published.indexOf('/') + 1) : published
  const accounts = modelSnapshot?.value?.accounts ?? []
  const account = provider === undefined
    ? undefined
    : accounts.find(candidate => (candidate.providerId ?? accountRoute(candidate.id)) === provider)

  // Accounts never cross regions, so the profile region selects the catalog; it is
  // pinned in config because the schema default is 'global'.
  const region: QoderRegion = regionOf(modelSnapshot?.value)
  const activeModel = modelId === undefined
    ? undefined
    : modelsOfAccount(modelSnapshot?.value, account, region).find(candidate => candidate.id === modelId)
  const tiers = activeModel === undefined ? [] : contextTiersOf(activeModel)
  // A single tier is not a choice, so the control would be a disabled button.
  const tierScope = sessionId === undefined || activeModel === undefined || tiers.length <= 1
    ? undefined
    : { region, sessionId, modelId: activeModel.id }

  const tierState = useMemo(
    () => tierScope === undefined || operations === undefined ? undefined : new SessionTierState(tierScope, operations),
    // The scope object is rebuilt every render; its three facts are the real identity.
    [tierScope?.region, tierScope?.sessionId, tierScope?.modelId, operations],
  )
  const tierSnapshot = useSyncExternalStore(
    tierState?.subscribe ?? noTierSubscription,
    tierState?.getSnapshot ?? getNoTierSnapshot,
  )
  useLayoutEffect(() => {
    if (tierState === undefined) return
    tierState.activate()
    return () => { tierState.dispose() }
  }, [tierState])

  const [info, setInfo] = useState<QoderAccountInfo>()
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const accountId = account?.id

  const load = async () => {
    if (accountId === undefined || rpc === undefined) return
    const result = await rpc.call('account', { accountId })
    // A failed read hides the readout rather than showing a stale balancing claim.
    setInfo(result.ok ? result.value : undefined)
  }

  useEffect(() => {
    if (accountId === undefined || rpc === undefined) {
      setInfo(undefined)
      return
    }
    let active = true
    const run = async () => {
      const result = await rpc.call('account', { accountId })
      if (!active) return
      setInfo(result.ok ? result.value : undefined)
    }
    void run()
    const timer = setInterval(() => { void run() }, refreshMs)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [accountId, rpc])

  useEffect(() => {
    if (!open) return
    const handlePointerDown = (event: MouseEvent) => {
      if (rootRef.current !== null && !rootRef.current.contains(event.target as Node)) setOpen(false)
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [open])

  // A non-Qoder model owns the composer now: the balance is not this row's business.
  if (provider !== undefined && !isQoderProvider(provider)) return null
  const pools = quotaPools(info)
  if (accountId === undefined || pools.length === 0 || t === undefined) return null
  // Every pool that still holds credits keeps the readout calm; only an account
  // whose reported pools are all spent shows the warning colour.
  const exhausted = pools.every(pool => pool.remaining !== undefined && pool.remaining <= 0)
  const label = account?.label ?? accountId
  const tierText = selectedTierText(tierState, tierSnapshot.selection, tiers)
  const text = `${formatQuotaPools(pools, t)}${tierText === undefined ? '' : ` · ${tierText}`}`
  const planName = info?.plan?.planTierName
  const menuTiers = tierState === undefined ? undefined : tiers.map(tier => ({ ...tier }))

  // Plain composer text rather than a filled pill: the balance is secondary to the
  // message box, and the sibling connector readout sets that expectation. A fill
  // appears on hover, because the row is also the door to the tier picker.
  return <div className={css.root} ref={rootRef}>
    <button
      type="button"
      className={css.readout}
      title={`${label} · ${text}`}
      aria-label={`${label}: ${text}`}
      aria-haspopup="dialog"
      aria-expanded={open}
      data-qoder-account={accountId}
      data-exhausted={exhausted ? 'true' : 'false'}
      onClick={() => setOpen(previous => !previous)}
    >
      <span className={css.text}>{text}</span>
    </button>
    {open ? <QoderQuotaPanel
      accountLabel={label}
      {...planName === undefined ? {} : { planName }}
      pools={pools}
      {...menuTiers === undefined ? {} : { tiers: menuTiers }}
      {...tierSnapshot.selection?.tierKey === undefined ? {} : { selectedTierKey: tierSnapshot.selection.tierKey }}
      pending={tierSnapshot.loading || tierSnapshot.saving}
      failed={tierSnapshot.error}
      {...tierState === undefined ? {} : { onSelectTier: (tierKey: string) => { void tierState.select(tierKey) } }}
      onRefresh={() => {
        void load()
        void tierState?.refresh()
      }}
      t={t}
    /> : null}
  </div>
}

function getNoTierSnapshot(): typeof NO_TIER_SNAPSHOT {
  return NO_TIER_SNAPSHOT
}

/** The tier the session will actually send, once the host has answered. */
function selectedTierText(
  state: SessionTierState | undefined,
  selection: { tierKey?: string } | undefined,
  tiers: readonly { key: string; tokenCount: number }[],
): string | undefined {
  if (state === undefined || tiers.length <= 1) return undefined
  const selectedKey = selection?.tierKey
  const tier = selectedKey === undefined ? undefined : tiers.find(candidate => candidate.key === selectedKey)
  // Unresolved is drawn as a placeholder rather than the catalog default, which the
  // session may already have overridden.
  return tier === undefined ? '…' : formatContextTokens(tier.tokenCount)
}
