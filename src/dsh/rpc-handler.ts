/** Qoder settings RPC dispatch, validation, and public failure classification. */
import type { QoderCatalogChange, QoderCatalogModel } from '../qoder/catalog.ts'
import type { QoderAddAccountInput, QoderModelCapability, QoderUpdateAccountInput } from './rpc-channel.ts'
import type { QoderAccountInfo } from '../qoder/account.ts'
import type { QoderRegion } from '../qoder/region.ts'
import type { QoderTransport, QoderTransportOptions } from '../qoder/transport/index.ts'
import { QoderLlmError } from '../qoder/errors.ts'
import { redactLogValue } from '../qoder/transport/logging.ts'
import type { QoderCatalogLifecycle } from './catalog-lifecycle.ts'
import type { QoderAdapter } from './adapter.ts'
import type { QoderAuthorizationTarget, QoderBrowserAuthorizationManager } from './browser-authorization.ts'
import type { QoderQueueStatusStore } from './queue-status.ts'
import { QoderCatalogTierUnavailableError, QoderRequestError } from './request-error.ts'
import { isQoderRpcEndpoint, type QoderCatalogEdit, type QoderCatalogStatus, type QoderRpcErrorCode, type QoderJsonRpcEndpoint, type QoderRpcOutput } from './rpc-channel.ts'
import type { QoderRpcHandler } from './rpc.ts'

type QoderLogger = NonNullable<QoderTransportOptions['logger']>

interface QoderRpcHandlerOptions {
  /** Resolve live configuration and transport on each request. */
  region(): QoderRegion
  /**
   * Resolve the authorization target an endpoint addresses.
   *
   * A request names an account when one is configured, so a card can sign in to the
   * account it is showing instead of whichever account happened to be active.
   */
  resolveAuthorizationTarget(accountId: string | undefined, region: QoderRegion): QoderAuthorizationTarget
  resolveTransport(): Pick<QoderTransport, 'readAccount'>
  discoverModels(signal?: AbortSignal): Promise<readonly QoderCatalogModel[]>
  /** Resolved per request: a catalog belongs to one account. */
  catalog?: {
    refreshCatalog(region: QoderRegion, signal?: AbortSignal, accountId?: string): ReturnType<QoderCatalogLifecycle['refreshCatalog']>
    editCatalog(region: QoderRegion, edit: QoderCatalogEdit, accountId?: string): ReturnType<QoderCatalogLifecycle['editCatalog']>
    status(region: QoderRegion, accountId?: string): QoderCatalogStatus
  }
  readModels(): { region: QoderRegion; models: readonly QoderCatalogModel[]; accountId?: string }
  authorization: Pick<QoderBrowserAuthorizationManager, 'begin' | 'cancel' | 'select' | 'describe'>
  /** Resolve the adapter on each request: an account can be rebuilt live. */
  adapter: Pick<QoderAdapter, 'setSessionTier' | 'readSessionTier'> | (() => Pick<QoderAdapter, 'setSessionTier' | 'readSessionTier'>)
  readQueue: QoderQueueStatusStore['read']
  /** Configured accounts and their check-in schedule. */
  readAccounts?(): { accounts: readonly import('./rpc-channel.ts').QoderAccountView[]; autoCheckIn: boolean; checkInMinute: number }
  /** Persisted check-in log and settled days. */
  readCheckIn?(): { logs: readonly import('./rpc-channel.ts').QoderCheckInLog[]; settled: readonly string[] }
  /** Claim now for one account. */
  runCheckIn?(accountId: string): Promise<void>
  /**
   * Resolve the transport of one account.
   *
   * Account status, quota and capability answers are per deployment, so a request
   * naming an account must reach that account's transport rather than whichever
   * transport happens to be active.
   */
  resolveAccountTransport?(accountId: string): { readAccount(options?: { force?: boolean; signal?: AbortSignal }): Promise<QoderAccountInfo> } | undefined
  /** Effective image capability per model for one account. */
  readModelCapabilities?(accountId: string): readonly QoderModelCapability[]
  /** Create one account, cloning a sibling's catalog and optionally storing a PAT. */
  addAccount?(input: QoderAddAccountInput): Promise<void>
  /** Change one account's label, deployment, enablement or check-in schedule. */
  updateAccount?(input: QoderUpdateAccountInput): Promise<void>
  /** Remove one account and its stored PAT. */
  removeAccount?(id: string): Promise<void>
  /** Validate and store one account's PAT. */
  setAccountPat?(id: string, pat: string): Promise<void>
  /**
   * Whether this region is served by a configured account.
   *
   * Tier state is per adapter, so a stale card naming a region that no account
   * serves must be refused rather than applied to whichever account is active.
   */
  servesRegion?(region: QoderRegion): boolean
  readModelRefusal?(sessionId: string): string | undefined
  dismissModelRefusal?(sessionId: string, id: string): void
  /** Join host restoration when needed; the host owns session publication. */
  restoreSession(sessionId: string): Promise<void>
  settingsNamespace?(): string
  /** Health of the settings service, so the page can say when saving is unavailable. */
  settingsState?(): { live: boolean; writable: boolean }
  logger?: QoderLogger
}

type QoderHostRpcResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly code: QoderRpcErrorCode; readonly message: string; readonly details: object } }

function publicError(code: QoderRpcErrorCode, message: string, details: object = { issues: [] }): QoderHostRpcResult<never> {
  return {
    ok: false,
    error: { code, message, details },
  }
}

function validSessionId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 256
}

async function executeRpc<E extends QoderJsonRpcEndpoint>(
  _endpoint: E,
  operation: string,
  task: () => Promise<QoderRpcOutput<E>>,
  signal: AbortSignal,
  logger?: QoderLogger,
): Promise<QoderHostRpcResult<QoderRpcOutput<E>>> {
  try {
    return { ok: true, value: await task() }
  } catch (error) {
    if (signal.aborted || (error instanceof QoderLlmError && error.code === 'ABORTED')) {
      logger?.debug?.(`[Qoder RPC] ${operation} was aborted`)
      return publicError('ABORTED', 'Request aborted')
    }
    let code: QoderRpcErrorCode = 'INTERNAL'
    if (error instanceof QoderLlmError) {
      if (error instanceof QoderCatalogTierUnavailableError) {
        return publicError('CATALOG_TIER_UNAVAILABLE', error.message, { modelIds: error.modelIds })
      }
      if (error instanceof QoderRequestError) {
        code = 'INVALID_REQUEST'
      } else if (error.code === 'CATALOG_REFRESHING' || error.code === 'CATALOG_EDITING') {
        return publicError(error.code, error.message)
      } else if (error.code === 'CATALOG_SAVE_FAILED') {
        code = 'CATALOG_SAVE_FAILED'
      } else if (error.code === 'INTERNAL') {
        code = 'INTERNAL'
      } else if (error.code === 'MISSING_CREDENTIAL' || error.code === 'NO_CREDENTIALS') {
        code = 'NO_CREDENTIALS'
      } else if (error.code === 'AUTH') {
        code = 'UNAUTHENTICATED'
      } else if (error.code === 'TIMEOUT') {
        code = 'TIMEOUT'
      } else {
        code = 'UPSTREAM_ERROR'
      }
    }
    logger?.error?.(`[Qoder RPC] Failed to ${operation}`, redactLogValue(error))
    return publicError(code, error instanceof Error ? error.message : `Failed to ${operation}`)
  }
}

function catalogEdit(value: unknown): QoderCatalogEdit | undefined {
  if (typeof value !== 'object' || value === null) return
  const { action, id, enabled, tierKey, changes } = value as Record<string, unknown>
  if (action === 'editBatch') {
    if (!Array.isArray(changes) || !changes.length) return
    const parsed: QoderCatalogChange[] = []
    const ids = new Set<string>()
    for (const change of changes) {
      if (typeof change !== 'object' || change === null || Array.isArray(change)) return
      const { id, enabled, tierKey, remove } = change as Record<string, unknown>
      if (typeof id !== 'string' || !id.trim() || ids.has(id)) return
      if (enabled !== undefined && typeof enabled !== 'boolean') return
      if (tierKey !== undefined && (typeof tierKey !== 'string' || !tierKey.trim())) return
      if (remove !== undefined && (remove !== true || tierKey !== undefined || enabled === true)) return
      if (enabled === undefined && tierKey === undefined && remove === undefined) return
      ids.add(id)
      parsed.push({ id, enabled, tierKey, remove })
    }
    return { action, changes: parsed }
  }
  if (typeof id !== 'string' || !id.trim()) return
  if (action === 'delete') return { action, id }
  if (action === 'toggle' && typeof enabled === 'boolean') return { action, id, enabled }
  if (action === 'selectTier' && typeof tierKey === 'string' && tierKey.trim()) return { action, id, tierKey }
  if (action === 'setImageCapability') {
    const capability = (value as Record<string, unknown>).capability
    if (capability === 'auto' || capability === 'yes' || capability === 'no') {
      return { action, id, capability }
    }
  }
}

/** Create a handler without registering routes or taking ownership of dependencies. */
export function createQoderRpcHandler(options: QoderRpcHandlerOptions): QoderRpcHandler {
  const { resolveTransport, discoverModels, authorization, adapter, readQueue, restoreSession, logger } = options
  const settingsNamespace = options.settingsNamespace ?? (() => 'qoder-worker')
  /** Current accounts view, shared by every account mutation reply. */
  const readAccountsView = () => {
    const view = options.readAccounts?.() ?? { accounts: [], autoCheckIn: false, checkInMinute: 600 }
    return { ...view, accounts: [...view.accounts] }
  }
  /** A region is addressable when an account serves it. */
  /** Read the adapter on each use, so a rebuilt account is not served by a stale one. */
  const adapterOf = (): Pick<QoderAdapter, 'setSessionTier' | 'readSessionTier'> => typeof options.adapter === 'function'
    ? options.adapter()
    : options.adapter
  const regionServed = (region: QoderRegion): boolean => options.servesRegion !== undefined
    ? options.servesRegion(region)
    : region === options.region()
  return async (endpoint, payload, signal) => {
    if (!isQoderRpcEndpoint(endpoint)) return publicError('UNKNOWN_ENDPOINT', `Unknown endpoint: ${endpoint}`)
    if (signal.aborted) return publicError('ABORTED', 'Request aborted')
    if (endpoint === 'sessionTierEvents' || endpoint === 'catalogEvents') return publicError('UNKNOWN_ENDPOINT', 'This endpoint requires the event stream handler')
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return publicError('INVALID_REQUEST', 'An object payload is required')
    const data = payload as Record<string, unknown>

    if (endpoint === 'bootstrap') {
      const namespace = settingsNamespace()
      if (!namespace.trim()) return publicError('INTERNAL', 'Qoder settings namespace is unavailable')
      const state = options.settingsState?.()
      return {
        ok: true,
        value: {
          settingsNamespace: namespace,
          ...state === undefined ? {} : { settingsLive: state.live, settingsWritable: state.writable },
        },
      }
    }

    if (endpoint === 'authorization' || endpoint === 'beginLogin' || endpoint === 'cancelLogin' || endpoint === 'selectAuthorization') {
      const region = data?.region
      if (region !== 'global' && region !== 'china') {
        return publicError('INVALID_REQUEST', 'A valid Qoder service region is required')
      }
      const accountId = typeof data.accountId === 'string' && data.accountId.length > 0 ? data.accountId : undefined
      // Resolving an account can reject a stale card, which must read as a refusal
      // envelope rather than an escaped exception.
      let target: QoderAuthorizationTarget
      try {
        target = options.resolveAuthorizationTarget(accountId, region)
      } catch (error) {
        if (error instanceof QoderLlmError && error.code === 'INVALID_REQUEST') {
          return publicError('INVALID_REQUEST', error.message)
        }
        throw error
      }
      const method = data.method
      if (endpoint === 'selectAuthorization' && method !== 'pat' && method !== 'browser' && method !== 'none') return publicError('INVALID_REQUEST', 'Invalid authorization method.')
      return executeRpc(endpoint, 'manage Qoder authorization', async () => {
        if (endpoint === 'beginLogin') return authorization.begin(target)
        if (endpoint === 'cancelLogin') { await authorization.cancel(target); return authorization.describe(target) }
        if (endpoint === 'selectAuthorization') {
          return authorization.select(target, method as 'pat' | 'browser' | 'none')
        }
        return authorization.describe(target)
      }, signal, logger)
    }

    if (endpoint === 'queue' || endpoint === 'conversationStatus') {
      const sessionId = data.sessionId
      if (!validSessionId(sessionId)) return publicError('INVALID_REQUEST', 'A valid sessionId is required')
      if (endpoint === 'queue') return { ok: true, value: readQueue(sessionId) }
      const dismissedRefusalId = data.dismissedRefusalId
      if (dismissedRefusalId !== undefined) {
        if (typeof dismissedRefusalId !== 'string' || !dismissedRefusalId || dismissedRefusalId.length > 64) {
          return publicError('INVALID_REQUEST', 'Invalid dismissedRefusalId')
        }
        options.dismissModelRefusal?.(sessionId, dismissedRefusalId)
      }
      const refusalId = options.readModelRefusal?.(sessionId)
      return { ok: true, value: { queue: readQueue(sessionId), refused: refusalId !== undefined,
        ...refusalId === undefined ? {} : { refusalId } } }
    }

    if (endpoint === 'accounts') {
      return await executeRpc(endpoint, 'read Qoder accounts', async () => readAccountsView(), signal, logger)
    }

    if (endpoint === 'addAccount' || endpoint === 'updateAccount' || endpoint === 'removeAccount' || endpoint === 'setAccountPat') {
      const accountId = typeof data.id === 'string' ? data.id.trim() : ''
      if (accountId.length === 0 || accountId.length > 40 || !/^[a-z0-9][a-z0-9-]*$/.test(accountId)) {
        return publicError('INVALID_REQUEST', 'A lowercase account id (letters, digits, hyphens) is required')
      }

      if (endpoint === 'addAccount') {
        const run = options.addAccount
        if (run === undefined) return publicError('INTERNAL', 'Qoder account management is unavailable')
        const label = data.label
        if (label !== undefined && (typeof label !== 'string' || label.length > 60)) {
          return publicError('INVALID_REQUEST', 'label must be a string of at most 60 characters')
        }
        const region = data.region
        if (region !== undefined && region !== 'global' && region !== 'china') {
          return publicError('INVALID_REQUEST', 'A valid region is required')
        }
        const vpcInstance = data.vpcInstance
        if (vpcInstance !== undefined && (typeof vpcInstance !== 'string' || vpcInstance.length > 63)) {
          return publicError('INVALID_REQUEST', 'vpcInstance must be a string of at most 63 characters')
        }
        const kind = data.kind
        if (kind !== undefined && kind !== 'enterprise' && kind !== 'personal') {
          return publicError('INVALID_REQUEST', 'kind must be enterprise or personal')
        }
        const pat = data.pat
        if (pat !== undefined && (typeof pat !== 'string' || pat.length > 256)) {
          return publicError('INVALID_REQUEST', 'pat must be a string')
        }
        const copyModelsFrom = data.copyModelsFrom
        if (copyModelsFrom !== undefined && typeof copyModelsFrom !== 'string') {
          return publicError('INVALID_REQUEST', 'copyModelsFrom must be an account id')
        }
        return await executeRpc(endpoint, 'add a Qoder account', async () => {
          await run({
            id: accountId,
            ...typeof label === 'string' ? { label } : {},
            ...region === undefined ? {} : { region },
            ...typeof vpcInstance === 'string' ? { vpcInstance } : {},
            ...kind === undefined ? {} : { kind },
            ...typeof pat === 'string' && pat.trim().length > 0 ? { pat: pat.trim() } : {},
            ...typeof copyModelsFrom === 'string' ? { copyModelsFrom } : {},
          })
          return readAccountsView()
        }, signal, logger)
      }

      if (endpoint === 'updateAccount') {
        const run = options.updateAccount
        if (run === undefined) return publicError('INTERNAL', 'Qoder account management is unavailable')
        const label = data.label
        if (label !== undefined && (typeof label !== 'string' || label.length > 60)) {
          return publicError('INVALID_REQUEST', 'label must be a string of at most 60 characters')
        }
        const vpcInstance = data.vpcInstance
        if (vpcInstance !== undefined && vpcInstance !== null && (typeof vpcInstance !== 'string' || vpcInstance.length > 63)) {
          return publicError('INVALID_REQUEST', 'vpcInstance must be a string or null')
        }
        const kind = data.kind
        if (kind !== undefined && kind !== 'enterprise' && kind !== 'personal') {
          return publicError('INVALID_REQUEST', 'kind must be enterprise or personal')
        }
        const enabled = data.enabled
        if (enabled !== undefined && typeof enabled !== 'boolean') return publicError('INVALID_REQUEST', 'enabled must be a boolean')
        const autoCheckIn = data.autoCheckIn
        if (autoCheckIn !== undefined && typeof autoCheckIn !== 'boolean') return publicError('INVALID_REQUEST', 'autoCheckIn must be a boolean')
        const checkInMinute = data.checkInMinute
        if (checkInMinute !== undefined && (typeof checkInMinute !== 'number' || !Number.isFinite(checkInMinute) || checkInMinute < 0 || checkInMinute > 1439)) {
          return publicError('INVALID_REQUEST', 'checkInMinute must be 0..1439')
        }
        return await executeRpc(endpoint, 'update a Qoder account', async () => {
          await run({
            id: accountId,
            ...typeof label === 'string' ? { label } : {},
            ...vpcInstance === undefined ? {} : { vpcInstance: vpcInstance as string | null },
            ...kind === undefined ? {} : { kind },
            ...typeof enabled === 'boolean' ? { enabled } : {},
            ...typeof autoCheckIn === 'boolean' ? { autoCheckIn } : {},
            ...typeof checkInMinute === 'number' ? { checkInMinute: Math.trunc(checkInMinute) } : {},
          })
          return readAccountsView()
        }, signal, logger)
      }

      if (endpoint === 'removeAccount') {
        const run = options.removeAccount
        if (run === undefined) return publicError('INTERNAL', 'Qoder account management is unavailable')
        return await executeRpc(endpoint, 'remove a Qoder account', async () => {
          await run(accountId)
          return readAccountsView()
        }, signal, logger)
      }

      const run = options.setAccountPat
      if (run === undefined) return publicError('INTERNAL', 'Qoder account management is unavailable')
      const pat = typeof data.pat === 'string' ? data.pat.trim() : ''
      if (pat.length === 0 || pat.length > 256) return publicError('INVALID_REQUEST', 'A PAT is required')
      return await executeRpc(endpoint, 'store a Qoder account PAT', async () => {
        await run(accountId, pat)
        return readAccountsView()
      }, signal, logger)
    }

    if (endpoint === 'checkInStatus' || endpoint === 'checkInNow') {
      if (endpoint === 'checkInNow') {
        const accountId = typeof data.accountId === 'string' ? data.accountId.trim() : ''
        if (!accountId || accountId.length > 64) return publicError('INVALID_REQUEST', 'A valid accountId is required')
        const run = options.runCheckIn
        if (run === undefined) return publicError('INTERNAL', 'Qoder check-in is unavailable')
        return await executeRpc(endpoint, 'claim the Qoder daily benefit', async () => {
          await run(accountId)
          const accounts = options.readAccounts?.() ?? { accounts: [], autoCheckIn: false, checkInMinute: 600 }
          const checkIn = options.readCheckIn?.() ?? { logs: [], settled: [] }
          return { logs: [...checkIn.logs], settled: [...checkIn.settled], accounts: [...accounts.accounts] }
        }, signal, logger)
      }
      return await executeRpc(endpoint, 'read Qoder check-in status', async () => {
        const accounts = options.readAccounts?.() ?? { accounts: [], autoCheckIn: false, checkInMinute: 600 }
        const checkIn = options.readCheckIn?.() ?? { logs: [], settled: [] }
        return { logs: [...checkIn.logs], settled: [...checkIn.settled], accounts: [...accounts.accounts] }
      }, signal, logger)
    }

    if (endpoint === 'models') {
      return await executeRpc(endpoint, 'discover Qoder models', () => discoverModels(signal), signal, logger)
    }

    if (endpoint === 'refreshCatalog' || endpoint === 'editCatalog' || endpoint === 'catalogStatus') {
      const { region } = data
      const accountId = typeof data.accountId === 'string' ? data.accountId : undefined
      const catalog = options.catalog
      if (!catalog) return publicError('INTERNAL', 'Qoder catalog settings are unavailable.')
      if (region !== 'global' && region !== 'china') return publicError('INVALID_REQUEST', 'A valid Qoder service region is required.')
      if (endpoint === 'catalogStatus') return { ok: true, value: catalog.status(region, accountId) }
      if (endpoint === 'refreshCatalog') {
        return executeRpc(endpoint, 'refresh the Qoder model catalog', () => catalog.refreshCatalog(region, signal, accountId), signal, logger)
      }
      const edit = catalogEdit(data.edit)
      if (!edit) return publicError('INVALID_REQUEST', 'Invalid Qoder catalog edit.')
      return executeRpc(endpoint, 'edit the Qoder model catalog', () => catalog.editCatalog(region, edit, accountId), signal, logger)
    }

    if (endpoint === 'modelRates') {
      return await executeRpc(endpoint, 'read Qoder model rates', async () => {
        const { region, models } = options.readModels()
        const rates = models.map(({ id, priceFactor, originalPriceFactor, isFree }) => ({
          id, priceFactor, originalPriceFactor, isFree,
        }))
        return { region, rates }
      }, signal, logger)
    }

    if (endpoint === 'sessionTier' || endpoint === 'readSessionTier') {
      if (validSessionId(data.sessionId) && typeof data.modelId === 'string' && data.modelId.trim() && (endpoint === 'readSessionTier' || (typeof data.tierKey === 'string' && data.tierKey.trim())) && (data.region === 'global' || data.region === 'china')) {
        const { sessionId, modelId, tierKey, region } = data
        return await executeRpc(endpoint, endpoint === 'sessionTier' ? 'select session context tier' : 'read session context tier', async () => {
          if (!sessionId.trim() || !regionServed(region)) {
            throw new QoderRequestError('The active Qoder service region is required.')
          }
          try {
            await restoreSession(sessionId)
          } catch (error) {
            throw new Error('Failed to restore the host session.', { cause: error })
          }
          signal.throwIfAborted()
          if (endpoint === 'sessionTier') adapterOf().setSessionTier(sessionId, modelId, tierKey as string, region)
          return adapterOf().readSessionTier({ sessionId, modelId, region })
        }, signal, logger)
      }
      return publicError('INVALID_REQUEST', 'Invalid session Context Tier payload')
    }

    if (endpoint === 'modelCapabilities') {
      const accountId = typeof data.accountId === 'string' && data.accountId.trim().length > 0 ? data.accountId.trim() : undefined
      return await executeRpc(endpoint, 'read Qoder model capabilities', async () => {
        const target = accountId ?? options.readModels().accountId ?? 'default'
        const models = options.readModelCapabilities?.(target) ?? []
        return { accountId: target, models: [...models] }
      }, signal, logger)
    }

    if ('force' in data && typeof data.force !== 'boolean') return publicError('INVALID_REQUEST', 'force must be a boolean')
    if ('accountId' in data && data.accountId !== undefined && typeof data.accountId !== 'string') {
      return publicError('INVALID_REQUEST', 'accountId must be a string')
    }
    const force = data.force === true
    const requestedAccount = typeof data.accountId === 'string' && data.accountId.trim().length > 0 ? data.accountId.trim() : undefined
    // A named account must exist; silently serving another account's status would
    // show the wrong quota against the wrong models.
    const accountTransport = requestedAccount === undefined
      ? undefined
      : options.resolveAccountTransport?.(requestedAccount)
    if (requestedAccount !== undefined && accountTransport === undefined) {
      return publicError('INVALID_REQUEST', 'Unknown Qoder account.')
    }
    logger?.debug?.('[Qoder RPC] Reading subscriber account', { force, account: requestedAccount ?? 'default' })
    const outcome = await executeRpc(
      endpoint,
      'load Qoder account',
      () => (accountTransport ?? resolveTransport()).readAccount({ force, signal }),
      signal,
      logger,
    )
    if (outcome.ok) logger?.debug?.('[Qoder RPC] Subscriber account resolved')
    return outcome
  }
}
