/**
 * The panel behind the composer balance readout.
 *
 * A model is already chosen by the time this row is on screen, so a figure alone
 * wastes the space: the same popover carries the credit pools and the context tier
 * the session will actually send. Both are per-conversation facts, which is why they
 * share one control rather than two adjacent ones competing for the same pixels.
 */

import { useRef, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { formatContextTokens } from '../qoder/catalog.ts'
import type { QoderCredentialCopy } from './locales.ts'
import { quotaPoolLabelKeys, type QoderQuotaPool } from './quota-summary.ts'
import css from './QoderQuotaPanel.module.css'

/** One selectable context tier, mirroring the catalog's own shape. */
export interface QuotaPanelTier {
  key: string
  tokenCount: number
  isDefault?: boolean
}

export interface QoderQuotaPanelProps {
  accountLabel: string
  planName?: string
  pools: readonly QoderQuotaPool[]
  tiers?: readonly QuotaPanelTier[]
  selectedTierKey?: string
  pending?: boolean
  failed?: boolean
  onSelectTier?(tierKey: string): void
  onRefresh?(): void
  t: (key: QoderCredentialCopy, values?: Record<string, string | number>) => string
}

function poolValue(pool: QoderQuotaPool): string {
  const left = pool.remaining ?? '—'
  const right = pool.total ?? '—'
  return `${left}/${right} ${pool.unit}`
}

export function QoderQuotaPanel(props: QoderQuotaPanelProps) {
  const { accountLabel, planName, pools, tiers, selectedTierKey, pending, failed, onSelectTier, onRefresh, t } = props
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([])
  const options = tiers ?? []
  const defaultSuffix = t('contextTierDefaultSuffix').replace(/[（）()]/g, '')

  const focusOption = (index: number) => {
    if (options.length === 0) return
    const next = (index + options.length) % options.length
    itemRefs.current[next]?.focus()
  }

  const handleTierKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (options.length === 0 || pending === true) return
    const current = itemRefs.current.findIndex(element => element === (event.target as HTMLElement))
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      focusOption(current + 1)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      focusOption(current - 1)
    } else if (event.key === 'Home') {
      event.preventDefault()
      focusOption(0)
    } else if (event.key === 'End') {
      event.preventDefault()
      focusOption(options.length - 1)
    }
  }

  return <div className={css.panel} role="dialog" aria-label={t('quotaPanelTitle')}>
    <div className={css.header}>
      <span className={css.account} title={accountLabel}>{accountLabel}</span>
      {planName === undefined ? null : <span className={css.plan}>{planName}</span>}
    </div>

    <div className={css.sectionLabel}>{t('quotaPanelPoolsHeader')}</div>
    <ul className={css.pools}>
      {pools.map(pool => <li key={pool.key} className={css.pool}>
        <span className={css.poolName}>{t(quotaPoolLabelKeys[pool.key])}</span>
        <span className={css.poolValue} title={pool.used === undefined ? undefined : t('quotaUsedOnly', { used: pool.used, unit: pool.unit })}>
          {poolValue(pool)}
        </span>
      </li>)}
    </ul>

    {options.length <= 1 ? null : <>
      <div className={css.divider} />
      <div className={css.sectionLabel}>{t('contextSelectMenuHeader')}</div>
      {/* Radio semantics: exactly one tier is in force for this session. */}
      <div className={css.tiers} role="menu" aria-label={t('contextSelectTitle')} onKeyDown={handleTierKeyDown}>
        {options.map((tier, index) => {
          const selected = tier.key === selectedTierKey
          return <button
            key={tier.key}
            ref={element => { itemRefs.current[index] = element }}
            type="button"
            role="menuitemradio"
            aria-checked={selected}
            className={`${css.tier} ${selected ? css.tierSelected : ''}`}
            disabled={pending === true}
            onClick={() => { if (!selected || failed === true) onSelectTier?.(tier.key) }}
          >
            <span className={css.tierValue}>{formatContextTokens(tier.tokenCount)}</span>
            {tier.isDefault === true ? <span className={css.tierTag}>{defaultSuffix}</span> : null}
            {selected ? <span className={css.check} aria-hidden="true">✓</span> : null}
          </button>
        })}
      </div>
    </>}

    {failed === true ? <div className={css.error} role="alert">{t('contextSelectFailed')}</div> : null}

    <div className={css.footer}>
      <button type="button" className={css.refresh} disabled={pending === true} onClick={() => onRefresh?.()}>
        {pending === true ? t('refreshing') : t('refresh')}
      </button>
    </div>
  </div>
}
