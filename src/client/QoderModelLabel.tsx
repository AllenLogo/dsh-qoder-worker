/**
 * Composer model label for every Qoder account.
 *
 * Three facts are shown beside the model name, and each comes from a different
 * place: the billing rate from the discovered catalog, the image capability from the
 * account's own manual override, and the remaining quota from the account that owns
 * the model. They share one row so a reader can compare models without opening
 * settings, which is why the label is one component rather than three slots.
 */

import { useSyncExternalStore } from 'react'
import { Tag, type TagTone } from '@deepseek-ai/dsh-client-ui-primitives'
import type { QoderModelRate } from '../dsh/rpc-channel.ts'
import { formatRateFactor } from '../qoder/catalog.ts'
import type { QoderCredentialInjected } from './credential-operations.ts'
import type { createModelRates } from './model-rates.ts'
import { formatQuotaPools, type QoderQuotaPool } from './quota-summary.ts'
import type { createQuotaSummary } from './quota-summary.ts'
import css from './QoderModelLabel.module.css'

type ModelBadge = {
  text: string | { readonly en: string; readonly [locale: string]: string }
  tone: Extract<TagTone, 'neutral' | 'info' | 'success' | 'warning'>
}

export interface ModelLabelOwner {
  provider: { id: string; name: string }
  model: { id: string; name: string; badge?: ModelBadge }
  placement: 'trigger' | 'menu' | 'option'
  selected: boolean
}

interface ModelLabelProps extends ModelLabelOwner, Pick<QoderCredentialInjected, 't'> {
  rates: ReturnType<typeof createModelRates>
  /**
   * Quota summary per account.
   *
   * Optional so a host or test that offers no account status still renders the
   * label; the extra facts simply do not appear.
   */
  quota?: ReturnType<typeof createQuotaSummary>
  resolveBadgeText(text: ModelBadge['text']): string
}

/** A snapshot source that never changes, used when no quota source is supplied. */
const emptyQuota = {
  subscribe: () => () => {},
  getSnapshot: () => new Map(),
}

/**
 * Whether this route belongs to a Qoder account.
 *
 * A profile can hold several accounts, each with its own route named after its id,
 * so the label matches the family rather than one constant.
 */
export function isQoderProvider(providerId: string): boolean {
  return providerId === 'dsh-qoder-worker' || providerId.startsWith('dsh-qoder-worker-')
}

export function QoderModelLabel({ provider, model, placement, rates, quota, t, resolveBadgeText }: ModelLabelProps) {
  if (isQoderProvider(provider.id)) {
    return <QoderModelLabelContent provider={provider} model={model} placement={placement} rates={rates} quota={quota} t={t} resolveBadgeText={resolveBadgeText} />
  }
  if (!model.badge) return model.name
  const badge = <Tag className={css.badge} tone={model.badge.tone}>{resolveBadgeText(model.badge.text)}</Tag>
  return <span className={css.label}>
    {placement === 'trigger' ? badge : null}
    <span className={css.name}>{model.name}</span>
    {placement === 'trigger' ? null : badge}
  </span>
}

function QoderModelLabelContent({ provider, model, placement, rates, quota, t, resolveBadgeText }: Required<Pick<ModelLabelProps, 'provider' | 'model' | 'rates' | 't' | 'resolveBadgeText'>> & Pick<ModelLabelProps, 'quota' | 'placement'>) {
  const source = quota ?? emptyQuota
  const rate = useSyncExternalStore(rates.subscribe, rates.getSnapshot).get(model.id)
  const summary = useSyncExternalStore(source.subscribe, source.getSnapshot).get(provider.id)
  const extras = summary?.models?.get(model.id)
  // The adapter publishes the same rate as a catalog badge for hosts whose
  // model-label slot is owned by another plugin; when the RPC rate is not
  // loaded yet, show that badge rather than dropping the rate entirely.
  const badge = model.badge
  const label = rate === undefined && badge !== undefined
    ? renderBadgeName(model.name, badge, placement, resolveBadgeText)
    : renderQoderModelRate(rate, t, model.name)
  if (placement !== 'option') return label
  const rendered = renderQoderModelExtras(extras, summary?.pools, t)
  if (rendered === null) return label
  return <span className={css.label}>{label}{rendered}</span>
}

function renderBadgeName(name: string, badge: ModelBadge, placement: ModelLabelOwner['placement'], resolveBadgeText: ModelLabelProps['resolveBadgeText']) {
  const chip = <Tag className={css.badge} tone={badge.tone}>{resolveBadgeText(badge.text)}</Tag>
  return <span className={css.label}>
    {placement === 'trigger' ? chip : null}
    <span className={css.name}>{name}</span>
    {placement === 'trigger' ? null : chip}
  </span>
}

/**
 * Image capability and remaining quota, as compact trailing facts.
 *
 * The image marker states the capability only when the account has an opinion: an
 * explicit override wins, and a catalog that never mentioned images shows nothing
 * rather than claiming the model cannot read them. Every credit pool the account
 * reports is listed, so a separately purchased package is never hidden behind the
 * subscription quota.
 */
export function renderQoderModelExtras(
  extras: { supportsImages?: boolean } | undefined,
  pools: readonly QoderQuotaPool[] | undefined,
  t: QoderCredentialInjected['t'],
) {
  const parts: JSX.Element[] = []
  if (extras?.supportsImages === true) {
    parts.push(<Tag key="image" className={css.badge} tone="neutral">{t('modelSupportsImages')}</Tag>)
  } else if (extras?.supportsImages === false) {
    parts.push(<Tag key="image" className={css.badge} tone="neutral">{t('modelNoImages')}</Tag>)
  }
  if (pools !== undefined && pools.length > 0) {
    const exhausted = pools.every(pool => pool.remaining !== undefined && pool.remaining <= 0)
    parts.push(
      <Tag key="quota" className={css.badge} tone={exhausted ? 'warning' : 'success'}>{formatQuotaPools(pools, t)}</Tag>,
    )
  }
  if (parts.length === 0) return null
  return <span className={css.extras}>{parts}</span>
}

export function renderQoderModelRate(
  rate: Omit<QoderModelRate, 'id'> | undefined,
  t: QoderCredentialInjected['t'],
  name?: string,
) {
  const price = rate?.priceFactor ?? (rate?.isFree ? 0 : undefined)
  if (price === undefined) return name ?? null
  if (price === 0) return <>{name} · {t('modelRateFree')}</>

  const current = `${formatRateFactor(price)}×`
  const original = rate?.originalPriceFactor
  if (original === undefined || original <= price) {
    return <>{name} · {current}</>
  }

  const originalRate = `${formatRateFactor(original)}×`
  return <span className={css.label}>
    {name === undefined ? null : <span className={css.name}>{name}</span>}
    <span aria-hidden="true" className={css.label}>
      <span>· <del>{originalRate}</del></span>
      <Tag className={css.badge} tone="success">{current}</Tag>
    </span>
    <span className={css.visuallyHidden}>{t('modelRatePromotionLabel', { original: originalRate, current })}</span>
  </span>
}
