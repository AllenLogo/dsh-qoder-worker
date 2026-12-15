/** DSH configuration schema and per-account model catalog selection. */

import { defaultModelQueueMaxWaitMs } from '../qoder/queue.ts'
import z from '@deepseek-ai/schemastery'
import { defaultModels, type QoderCatalogModel } from '../qoder/catalog.ts'
import type { QoderRegion } from '../qoder/region.ts'
import { defaultRequestCompression, defaultRequestCompressionMinChars, defaultRequestCompressionLevel, defaultResponseHeaderTimeoutMs, defaultStreamIdleTimeoutMs, type QoderModelTransport } from '../qoder/transport/index.ts'

export interface QoderModelsByRegion {
  global?: QoderCatalogModel[]
  china?: QoderCatalogModel[]
}

/** How one model's image input behaves for one account. */
export type QoderImageCapability = 'auto' | 'yes' | 'no'

export type QoderWebSearchMode = 'auto' | 'always' | 'disabled'
export type { QoderModelTransport }

/** One configured account, as stored in this section. */
export interface QoderAccountConfig {
  /** Stable id naming the provider route and this account's credentials. */
  id: string
  /** Selector label; the region and tenant are appended when this is blank. */
  label?: string
  region: QoderRegion
  /** Enterprise VPC instance (China only); empty means the public site. */
  vpcInstance?: string
  /** Personal or enterprise, used for copy and for the check-in default. */
  kind?: 'enterprise' | 'personal'
  /** Whether this account contributes a provider route and a model group. */
  enabled?: boolean
  /** Per-model catalog with enablement, context and manual image override. */
  models?: QoderCatalogModel[]
  /** Daily check-in for this account; separate from the global switch. */
  autoCheckIn?: boolean
  /** Check-in moment as minutes past midnight in UTC+8 (600 = 10:00). */
  checkInMinute?: number
}

export interface Config {
  modelQueueMaxWaitMs?: number
  /**
   * Accounts that each contribute their own provider route and model group.
   *
   * Omitted keeps the historical single-account behaviour, which continues to read
   * the legacy managed credential and the shared `region` / `modelsByRegion`.
   * An explicit empty array means no accounts are configured; it no longer
   * revives the legacy account.
   */
  accounts?: QoderAccountConfig[]
  /** Legacy single-account deployment, used only when `accounts` is absent. */
  region?: QoderRegion
  /** Legacy single-account deployment's VPC instance. */
  vpcInstance?: string
  /** Selector name for the legacy single account; empty means `Qoder`. */
  providerDisplayName?: string
  modelsByRegion?: QoderModelsByRegion
  streamIdleTimeoutMs?: number
  responseHeaderTimeoutMs?: number
  preserveThinking?: boolean
  replaceSystemPrompt?: boolean
  webSearchMode?: QoderWebSearchMode
  imageSearchEnabled?: boolean
  imageGenEnabled?: boolean
  showModelRates?: boolean
  /** Draw a standalone tier selector as well; the tier also lives in the balance panel. */
  showContextSelect?: boolean
  requestCompression?: boolean
  requestCompressionMinChars?: number
  requestCompressionLevel?: number
  modelTransport?: QoderModelTransport
  /** Enable the daily check-in sweep at all; each account still has its own switch. */
  autoCheckIn?: boolean
  /** Default check-in moment in minutes past midnight UTC+8, for accounts without one. */
  checkInMinute?: number
}

const catalogModel = z.object({
  id: z.string().required(),
  name: z.string().required(),
  description: z.string(),
  enabled: z.boolean(),
  missingFromCatalog: z.boolean(),
  contextWindow: z.number().step(1).min(1),
  maxContextWindow: z.number().step(1).min(1),
  contextTier: z.string(),
  maxTokens: z.number().step(1).min(1),
  source: z.string(),
  isReasoning: z.boolean(),
  supportsEffort: z.boolean(),
  reasoningEfforts: z.array(z.object({
    id: z.string().required(),
    name: z.string().required(),
    description: z.string(),
  })),
  defaultReasoningEffort: z.string(),
  priceFactor: z.number().min(0),
  originalPriceFactor: z.number().min(0),
  isFree: z.boolean(),
  supportsImages: z.boolean(),
  /** Manual image override that outranks the discovered capability. */
  imageCapability: z.union(['auto', 'yes', 'no'] as const),
  contextOptions: z.dict(z.object({
    tokenCount: z.number().step(1).min(1),
    isDefault: z.boolean(),
  })),
}) as z<QoderCatalogModel>

const accountSchema = z.object({
  id: z.string().required(),
  label: z.string(),
  region: z.union(['global', 'china'] as const).default('china'),
  vpcInstance: z.string()
    .description('Qoder CN enterprise VPC instance name (for example "acme"); empty uses the public site'),
  kind: z.union(['enterprise', 'personal'] as const),
  enabled: z.boolean(),
  models: z.array(catalogModel),
  autoCheckIn: z.boolean(),
  checkInMinute: z.number().step(1).min(0).max(1439),
}) as z<QoderAccountConfig>

const modelsByRegionSchema = z.dict(z.array(catalogModel)) as z<QoderModelsByRegion>

/** Default check-in moment: 10:00 UTC+8, when upstream flips the daily window. */
export const defaultCheckInMinute = 600

export const Config: z<Config> = z.object({
  modelQueueMaxWaitMs: z.number().step(1).min(1).max(2_147_483_647).default(defaultModelQueueMaxWaitMs)
    .description('Maximum cumulative model queue wait in milliseconds; changes apply to new calls'),
  accounts: z.array(accountSchema).default(undefined as unknown as QoderAccountConfig[])
    .description('Qoder accounts; each one contributes its own provider route and model group. Omit for legacy single-account mode; an explicit empty list disables all accounts'),
  region: z.union(['global', 'china'] as const).default('global'),
  vpcInstance: z.string()
    .description('Legacy single-account VPC instance; only used when accounts is omitted'),
  providerDisplayName: z.string()
    .description('Selector name for the legacy single account; empty shows "Qoder"'),
  modelsByRegion: modelsByRegionSchema.default({}),
  streamIdleTimeoutMs: z.number().step(1).min(1).default(defaultStreamIdleTimeoutMs),
  responseHeaderTimeoutMs: z.number().step(1).min(1).default(defaultResponseHeaderTimeoutMs),
  preserveThinking: z.boolean().default(true),
  replaceSystemPrompt: z.boolean().default(true),
  webSearchMode: z.union(['auto', 'always', 'disabled'] as const).default('auto'),
  imageSearchEnabled: z.boolean().default(true),
  imageGenEnabled: z.boolean().default(true),
  showModelRates: z.boolean().default(true)
    .description('Display billing rates and promotion tags in model options; false hides them'),
  showContextSelect: z.boolean().default(false)
    .description('Draw a standalone context tier selector next to the chat input; the tier is also available in the composer credit panel'),
  requestCompression: z.boolean().default(defaultRequestCompression),
  requestCompressionMinChars: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(defaultRequestCompressionMinChars),
  requestCompressionLevel: z.number().step(1).min(1).max(22).default(defaultRequestCompressionLevel),
  modelTransport: z.union(['http', 'legacy'] as const).default('legacy'),
  autoCheckIn: z.boolean().default(false)
    .description('Claim the daily Qoder credits automatically at the configured moment'),
  checkInMinute: z.number().step(1).min(0).max(1439).default(defaultCheckInMinute)
    .description('Default check-in moment as minutes past midnight UTC+8; 600 = 10:00'),
})

// DSH profile configuration is live; direct apply calls can also pass plain config.
export type PluginConfig = Config
export const PluginConfig = typeof Config.volatile === 'function' ? Config.volatile() : Config
export type LiveConfig = ReturnType<typeof PluginConfig>

export function readConfig(value: Config | LiveConfig): Config {
  return 'get' in value ? Config(structuredClone(value.get()) as Config | undefined) : value
}

export function resolveModels(models: readonly QoderCatalogModel[] | undefined): QoderCatalogModel[] {
  const resolved = models ?? defaultModels
  const seen = new Set<string>()
  return resolved.map((model) => {
    if (!model.id || !model.name) throw new Error('qoder-worker: model id and name must be non-empty')
    if (seen.has(model.id)) throw new Error(`qoder-worker: duplicate model id "${model.id}"`)
    seen.add(model.id)
    return { ...model }
  })
}

/** Legacy single-account catalog lookup, kept for configurations with omitted accounts. */
export function modelsFor(config: Config, region: QoderRegion): QoderCatalogModel[] {
  return resolveModels(config.modelsByRegion?.[region])
}

/** Catalog for one account; falls back to the legacy region catalog, then defaults. */
export function accountModels(config: Config, account: QoderAccountConfig): QoderCatalogModel[] {
  // An account without its own list uses the shared catalog, so a multi-account
  // configuration does not have to repeat every model once per account.
  const own = resolveModels(account.models)
  return own.length > 0 ? own : resolveModels(config.modelsByRegion?.[account.region])
}

/**
 * Effective image capability after the manual override.
 *
 * The operator's explicit choice outranks what the catalog advertised, because the
 * catalog is advisory: a model can accept images on one tenant and not another.
 */
export function effectiveImageCapability(model: QoderCatalogModel): boolean | undefined {
  if (model.imageCapability === 'yes') return true
  if (model.imageCapability === 'no') return false
  return model.supportsImages
}
