import type { QoderModelCatalogEditor } from './model-catalog-editor.ts'
import type { OperationResult } from './operation-result.ts'
import type { QoderAccountInfo } from '../qoder/account.ts'
import { defaultModels, type QoderCatalogModel } from '../qoder/catalog.ts'
import type { QoderRegion } from '../qoder/region.ts'
import type { QoderWebSearchMode } from '../dsh/config.ts'
import type { QoderCatalogEdit, QoderCatalogStatus, QoderSessionTierScope, QoderSessionTierSelection, QoderRpcResult } from '../dsh/rpc-channel.ts'
import type { QoderCredentialCopy } from './locales.ts'
import type { QoderAuthorizationView } from '../qoder/authorization.ts'

export interface QoderAuthorizationOperations {
  /** `accountId` addresses one account's credential record; absent means the primary one. */
  read(region: QoderRegion, accountId?: string): Promise<QoderRpcResult<QoderAuthorizationView>>
  begin(region: QoderRegion, accountId?: string): Promise<QoderRpcResult<QoderAuthorizationView>>
  cancel(region: QoderRegion, accountId?: string): Promise<QoderRpcResult<QoderAuthorizationView>>
  select(region: QoderRegion, method: 'pat' | 'browser' | 'none', accountId?: string): Promise<QoderRpcResult<QoderAuthorizationView>>
}

export interface QoderCredentialOperations {
  authorization?: QoderAuthorizationOperations
  /**
   * Credential state for one account. The id selects which record is read or written:
   * an account keeps its own PAT, so signing in without it would write the wrong one.
   */
  describePat?(accountId?: string): Promise<OperationResult<QoderCredentialStatus>>
  describe(accountId?: string): Promise<OperationResult<QoderCredentialStatus>>
  store(value: string, accountId?: string): Promise<OperationResult<void>>
  remove(accountId?: string): Promise<OperationResult<void>>
  /** Read one account's profile and quota; the id defaults to the primary account. */
  getAccount(force?: boolean, accountId?: string): Promise<QoderAccountResult | undefined>
  /** The configured accounts, so a settings page can offer one tab per account. */
  getAccounts?(): Promise<QoderRpcResult<readonly { id: string; label: string; region: QoderRegion; kind: 'enterprise' | 'personal'; enabled: boolean; vpcInstance?: string }[]>>
  getModelSnapshot(): QoderModelSettingsSnapshot
  subscribeModels(listener: () => void): () => void
  storeModels(region: QoderRegion, models: QoderCatalogModel[]): Promise<OperationResult<void>>
  storeRegion(region: QoderRegion): Promise<OperationResult<void>>
  storeWebSearchMode(mode: QoderWebSearchMode): Promise<OperationResult<void>>
  storeImageSearchEnabled(enabled: boolean): Promise<OperationResult<void>>
  storeImageGenEnabled(enabled: boolean): Promise<OperationResult<void>>
  storeShowContextSelect(enabled: boolean): Promise<OperationResult<void>>
  getCatalogEditor?(region: QoderRegion, models: readonly QoderCatalogModel[], accountId?: string): QoderModelCatalogEditor
  refreshCatalog?(region: QoderRegion, accountId?: string): Promise<QoderRpcResult<readonly QoderCatalogModel[]>>
  editCatalog?(region: QoderRegion, edit: QoderCatalogEdit, accountId?: string): Promise<QoderRpcResult<readonly QoderCatalogModel[]>>
  subscribeCatalog?(region: QoderRegion, listener: (status?: QoderCatalogStatus) => void, accountId?: string): () => void
  setSessionTier?(sessionId: string, modelId: string, tierKey: string, region: QoderRegion): Promise<OperationResult<QoderSessionTierSelection>>
  readSessionTier?(scope: QoderSessionTierScope): Promise<OperationResult<QoderSessionTierSelection>>
  subscribeSessionTiers?(scope: QoderSessionTierScope, listener: () => void): () => void
  subscribe(listener: () => void): () => void
}

export interface QoderModelSettingsSection {
  region?: QoderRegion
  /** Configured accounts, as the label needs their provider routes. */
  accounts?: ReadonlyArray<{
    id: string
    providerId?: string
    label?: string
    region?: QoderRegion
    /** An account's own catalog; empty or absent falls back to the region catalog. */
    models?: QoderCatalogModel[]
  }>
  modelsByRegion?: Partial<Record<QoderRegion, QoderCatalogModel[]>>
  webSearchMode?: QoderWebSearchMode
  imageSearchEnabled?: boolean
  imageGenEnabled?: boolean
  showModelRates?: boolean
  showContextSelect?: boolean
}

export function regionOf(value: unknown): QoderRegion {
  if (typeof value !== 'object' || value === null) return 'global'
  return (value as { region?: unknown }).region === 'china' ? 'china' : 'global'
}

export function modelsOf(section: QoderModelSettingsSection | undefined, region: QoderRegion): QoderCatalogModel[] {
  const scoped = section?.modelsByRegion?.[region]
  return Array.isArray(scoped) ? scoped : defaultModels.map(model => ({ ...model }))
}

/**
 * The catalog that describes one account.
 *
 * Accounts in the same region share the region catalog, but each one may carry its own
 * discovered list — the composer readout needs that list to know the model's tiers.
 */
export function modelsOfAccount(
  section: QoderModelSettingsSection | undefined,
  account: { models?: QoderCatalogModel[]; region?: QoderRegion } | undefined,
  region: QoderRegion,
): QoderCatalogModel[] {
  const own = account?.models
  if (Array.isArray(own) && own.length > 0) return own
  return modelsOf(section, account?.region ?? region)
}

export interface QoderModelSettingsSnapshot {
  status: 'loading' | 'ready' | 'unavailable'
  value: QoderModelSettingsSection | undefined
  base: unknown
  user: unknown
  revision: number | undefined
  writable: boolean
  mode?: 'host' | 'memory'
}

export interface QoderCredentialStatus {
  configured: boolean
  browserSubscriberId?: string
  source?: string
  writable: boolean
}

export type QoderAccountResult = QoderRpcResult<QoderAccountInfo>

export interface QoderCredentialInjected {
  operations: QoderCredentialOperations
  t(key: QoderCredentialCopy, values?: Record<string, string | number>): string
  /**
   * Read the active UI locale at render time so a language switch is reflected
   * immediately; never snapshot it once during plugin setup.
   */
  activeLocale(): string
}
