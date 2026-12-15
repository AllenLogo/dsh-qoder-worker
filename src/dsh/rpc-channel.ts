/**
 * Shared Connection channel facts for the Qoder settings RPC.
 *
 * Browser-safe: the host registration and the client caller both import this
 * module so the route path cannot drift between the two halves.
 */

import type { QoderAccountInfo } from '../qoder/account.ts'
import type { QoderAuthorizationView } from '../qoder/authorization.ts'
import type { QoderCatalogChange, QoderCatalogModel } from '../qoder/catalog.ts'
import type { QoderQueueSnapshot } from '../qoder/queue.ts'
import type { QoderRegion } from '../qoder/region.ts'
 
/** Logical channel owning the Qoder settings endpoints. */
export const qoderRpcChannel = '/qoder-subscription'

/**
 * Absolute Fetch-route prefix. Connection mounts its shared, authenticated API
 * channel at `/api`, and every exact Fetch route lives directly below it.
 */
export const qoderRpcApiPath = `/api${qoderRpcChannel}`

/** Endpoints used by Qoder settings and composer controls. */
export const qoderRpcEndpoints = ['account', 'models', 'refreshCatalog', 'editCatalog', 'catalogStatus', 'catalogEvents', 'modelRates', 'queue', 'conversationStatus', 'sessionTier', 'readSessionTier', 'sessionTierEvents', 'authorization', 'beginLogin', 'cancelLogin', 'selectAuthorization', 'bootstrap', 'accounts', 'addAccount', 'updateAccount', 'removeAccount', 'setAccountPat', 'checkInStatus', 'checkInNow', 'modelCapabilities'] as const

export type QoderRpcEndpoint = (typeof qoderRpcEndpoints)[number]

export interface QoderSessionTierScope {
  region: QoderRegion
  sessionId: string
  modelId: string
}

export interface QoderSessionTierSelection extends QoderSessionTierScope {
  tierKey: string
  tokenCount: number
}

export interface QoderSessionTierPayload extends QoderSessionTierScope {
  tierKey: string
}

export interface QoderCatalogStatus {
  region: QoderRegion
  refreshing: boolean
  failure?: 'fetch' | 'save'
  /**
   * Why the last attempt failed.
   *
   * Without it the settings page could only say "could not fetch", which is
   * indistinguishable between a missing credential, an expired sign-in, an empty
   * upstream answer and a network fault.
   */
  message?: string
}

export interface QoderCatalogToggle {
  id: string
  enabled: boolean
}

export type QoderCatalogEdit =
  | ({ action: 'toggle' } & QoderCatalogToggle)
  | { action: 'editBatch'; changes: readonly QoderCatalogChange[] }
  | { action: 'delete'; id: string }
  | { action: 'selectTier'; id: string; tierKey: string }
  /** Set one model's manual image-input choice. */
  | { action: 'setImageCapability'; id: string; capability: 'auto' | 'yes' | 'no' }

/** Ordinary JSON endpoints; the NDJSON event stream is deliberately separate. */
export interface QoderRpcContract {
  /**
   * `settingsLive` reports whether this profile can persist at all.
   *
   * A provider whose settings service was unreachable kept answering this endpoint with
   * a namespace and then failed every write, which read from the page as "the catalog is
   * broken" rather than "saving is broken".
   */
  bootstrap: {
    input: Record<string, never>
    output: { settingsNamespace: string; settingsLive?: boolean; settingsWritable?: boolean }
  }
  /** Configured accounts and the check-in schedule, for the settings card. */
  accounts: { input: Record<string, never>; output: QoderAccountsView }
  /**
   * Add one account.
   *
   * The host owns this because a new account needs a model catalog cloned from a
   * sibling account, and because the optional PAT must be validated against that
   * account's own deployment before anything is stored.
   */
  addAccount: { input: QoderAddAccountInput; output: QoderAccountsView }
  /** Change one account's label, deployment, enablement, or check-in schedule. */
  updateAccount: { input: QoderUpdateAccountInput; output: QoderAccountsView }
  /** Remove one account and its stored PAT. */
  removeAccount: { input: { id: string }; output: QoderAccountsView }
  /** Replace one account's PAT after validating it against that deployment. */
  setAccountPat: { input: { id: string; pat: string }; output: QoderAccountsView }
  /** Persisted check-in log and each account's next scheduled moment. */
  checkInStatus: { input: Record<string, never>; output: QoderCheckInView }
  /** Claim now for one account, bypassing the schedule. */
  checkInNow: { input: { accountId: string }; output: QoderCheckInView }
  /**
   * Effective image capability per model for one account.
   *
   * DSH's own model catalog carries no modality field, so the label cannot learn it
   * from the model entry it is handed; the provider answers for its own models.
   */
  modelCapabilities: { input: { accountId?: string }; output: QoderModelCapabilities }
  account: { input: { force?: boolean; accountId?: string }; output: QoderAccountInfo }
  models: { input: Record<string, never>; output: readonly QoderCatalogModel[] }
  catalogStatus: { input: { region: QoderRegion; accountId?: string }; output: QoderCatalogStatus }
  refreshCatalog: { input: { region: QoderRegion; accountId?: string }; output: readonly QoderCatalogModel[] }
  editCatalog: { input: { region: QoderRegion; edit: QoderCatalogEdit; accountId?: string }; output: readonly QoderCatalogModel[] }
  modelRates: { input: Record<string, never>; output: { region: QoderRegion; rates: readonly QoderModelRate[] } }
  queue: { input: { sessionId: string }; output: QoderQueueSnapshot[] }
  conversationStatus: {
    input: { sessionId: string; dismissedRefusalId?: string }
    output: { queue: QoderQueueSnapshot[]; refused: boolean; refusalId?: string }
  }
  sessionTier: { input: QoderSessionTierPayload; output: QoderSessionTierSelection }
  readSessionTier: { input: QoderSessionTierScope; output: QoderSessionTierSelection }
  // accountId scopes the sign-in to one account's own credential record. Omitted
  // means the primary account, which is what a single-account profile has.
  authorization: { input: { region: QoderRegion; accountId?: string }; output: QoderAuthorizationView }
  beginLogin: { input: { region: QoderRegion; accountId?: string }; output: QoderAuthorizationView }
  cancelLogin: { input: { region: QoderRegion; accountId?: string }; output: QoderAuthorizationView }
  selectAuthorization: {
    input: { region: QoderRegion; method: 'pat' | 'browser' | 'none'; accountId?: string }
    output: QoderAuthorizationView
  }
}

export type QoderModelRate = Pick<QoderCatalogModel, 'id' | 'priceFactor' | 'originalPriceFactor' | 'isFree'>

/** One configured account as the settings card sees it. */
export interface QoderAccountView {
  id: string
  label: string
  region: QoderRegion
  vpcInstance?: string
  kind: 'enterprise' | 'personal'
  /** Provider route, so the card can correlate a model group with an account. */
  providerId: string
  /** Whether the account contributes a provider route and model group. */
  enabled: boolean
  /** Whether the deployment serves a daily campaign. */
  checkInEligible: boolean
  autoCheckIn: boolean
  checkInMinute: number
  /** Next scheduled claim, epoch ms; absent while the sweep is off or ineligible. */
  nextCheckInAt?: number
}

/** Fields a card may submit when creating an account. */
export interface QoderAddAccountInput {
  /** Lowercase identifier naming the route and the credential reference. */
  id: string
  label?: string
  region?: QoderRegion
  /** Enterprise VPC instance; absent means the public site. */
  vpcInstance?: string
  kind?: 'enterprise' | 'personal'
  /** Optional PAT, validated before it is stored. */
  pat?: string
  /** Account whose model catalog seeds the new one; defaults to the same region. */
  copyModelsFrom?: string
}

/** Fields a card may change on an existing account. */
export interface QoderUpdateAccountInput {
  id: string
  label?: string
  vpcInstance?: string | null
  kind?: 'enterprise' | 'personal'
  enabled?: boolean
  autoCheckIn?: boolean
  checkInMinute?: number
}

export interface QoderAccountsView {
  accounts: readonly QoderAccountView[]
  /** Whether the daily sweep is enabled at all. */
  autoCheckIn: boolean
  checkInMinute: number
}

/** One recorded claim attempt. */
export interface QoderCheckInLog {
  id: string
  accountId: string
  label: string
  date: string
  atMs: number
  status: 'claimed' | 'already-claimed' | 'before-window' | 'no-campaign' | 'error'
  amount?: number
  message?: string
}

/** One model's effective image capability. */
export interface QoderModelCapability {
  id: string
  /** `true`/`false` when known, absent when neither the catalog nor the user said. */
  supportsImages?: boolean
}

export interface QoderModelCapabilities {
  /** Account the answer belongs to. */
  accountId: string
  models: readonly QoderModelCapability[]
}

export interface QoderCheckInView {
  logs: readonly QoderCheckInLog[]
  /** `<accountId>/<date>` of every day already settled. */
  settled: readonly string[]
  accounts: readonly QoderAccountView[]
}

export type QoderJsonRpcEndpoint = keyof QoderRpcContract
export type QoderRpcInput<E extends QoderJsonRpcEndpoint> = QoderRpcContract[E]['input']
export type QoderRpcOutput<E extends QoderJsonRpcEndpoint> = QoderRpcContract[E]['output']

/** Absolute Fetch-route path of one endpoint. */
export function qoderRpcPath(endpoint: QoderRpcEndpoint): string {
  return `${qoderRpcApiPath}/${endpoint}`
}

/** Type guard for an untrusted endpoint name. */
export function isQoderRpcEndpoint(value: unknown): value is QoderRpcEndpoint {
  return typeof value === 'string' && (qoderRpcEndpoints as readonly string[]).includes(value)
}

/** Standard diagnostic codes carried in a settings RPC failure envelope. */
export const qoderRpcErrorCodes = [
  'NO_CREDENTIALS',
  'UNAUTHENTICATED',
  'UPSTREAM_ERROR',
  'CATALOG_REFRESHING',
  'CATALOG_EDITING',
  'CATALOG_TIER_UNAVAILABLE',
  'CATALOG_SAVE_FAILED',
  'TIMEOUT',
  'ABORTED',
  'UNKNOWN_ENDPOINT',
  'INTERNAL',
  'INVALID_REQUEST',
] as const

export type QoderRpcErrorCode = (typeof qoderRpcErrorCodes)[number]

/** Type guard for an untrusted error code. */
export function isQoderRpcErrorCode(value: unknown): value is QoderRpcErrorCode {
  return typeof value === 'string' && (qoderRpcErrorCodes as readonly string[]).includes(value)
}

/** Successful outcome for a Qoder settings RPC request. */
export interface QoderRpcSuccess<T> {
  readonly ok: true
  readonly value: T
}

/** Structured failure detail carried in a Qoder settings RPC failure outcome. */
export interface QoderRpcErrorDetail {
  readonly code: QoderRpcErrorCode
  readonly message: string
  readonly details?: object
}

/** Failed outcome for a Qoder settings RPC request. */
export interface QoderRpcFailure {
  readonly ok: false
  readonly error: QoderRpcErrorDetail
}

/** Standard result envelope for the Qoder settings RPC. */
export type QoderRpcResult<T> = QoderRpcSuccess<T> | QoderRpcFailure
