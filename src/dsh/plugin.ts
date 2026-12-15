/**
 * Register the Qoder subscription provider with DSH.
 *
 * One plugin serves one or more accounts. Each enabled account contributes its own
 * provider route and model group, because a Qoder deployment (public region or
 * enterprise VPC tenant) rejects credentials minted by another one and keeps its own
 * model catalog. Selecting an account is therefore selecting a provider group, which
 * is also what lets two sessions run on two accounts at the same time.
 */

import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { QoderQueueLeases, bindQoderQueueLeases } from './queue-leases.ts'
import { QoderQueueStatusStore } from './queue-status.ts'
import { QoderModelRefusals } from './model-refusals.ts'
import { bindQoderImageTools } from './image-tools.ts'
import type { Context, FiberState } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-web'
import { sharedTransportConfig, type QoderRuntimeConfig, type QoderSharedTransportConfig } from './transport-runtime.ts'
import { QoderAdapter } from './adapter.ts'
import { QODER_PROVIDER_ID } from './provider.ts'
import { bindQoderSearch } from './search-provider.ts'
import { QoderCatalogLifecycle } from './catalog-lifecycle.ts'
import type { QoderCatalogModel } from '../qoder/catalog.ts'
import { managedQoderCredentialRef, resolveManagedQoderPat } from './credential.ts'
import type { QoderEndpointScope, QoderRegion } from '../qoder/region.ts'
import { QoderLlmError } from '../qoder/errors.ts'
import { QoderRequestError } from './request-error.ts'
import { redactLogValue } from '../qoder/transport/logging.ts'
import {
  createQoderTransport,
  readQoderUmidCache,
  type QoderTransport,
  type QoderTransportOptions,
} from '../qoder/transport/index.ts'
import { accountModels, modelsFor, readConfig, type Config as QoderConfig, type LiveConfig, type QoderAccountConfig } from './config.ts'
import { bindQoderSettings, qoderSettingsNamespace } from './settings.ts'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings'
import { createQoderRpcHandler } from './rpc-handler.ts'
import { registerQoderRpc } from './rpc.ts'
import { QoderBrowserAuthorizationManager, browserAuthorizationKey, legacyBrowserAuthorizationKey, type QoderAuthorizationTarget } from './browser-authorization.ts'
import { accountDescriptor, accountScope, accountUsesVpc, legacyScope } from './accounts.ts'
import { accountPatRef, accountProviderId, isQoderAccountId, type QoderAccountDescriptor } from './credential-contract.ts'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { parseQoderVpcInstance, resolveQoderEndpoints } from '../qoder/transport/endpoints.ts'
import { AccountTransportRuntime, targetOf } from './account-runtime.ts'
import { QoderCheckInScheduler, normalizeCheckInMinute, type QoderCheckInTarget } from './checkin-scheduler.ts'
import { FileCheckInStore } from './checkin-store.ts'

export const name = 'qoder-worker'
/**
 * `settings` is required, not injected on demand.
 *
 * Reaching it through `ctx.inject(['settings'], …)` captured a child-fiber context in
 * long-lived closures. When the settings service was re-provided, that child fiber was
 * left inactive while the plugin kept serving RPC, so every later write threw
 * `cannot get required service "settings" in inactive context` — the account toggles,
 * the model catalog saves and the provider switches all silently stopped persisting.
 * Declaring it here makes the plugin itself reload with the service, so no closure can
 * outlive the context it reads.
 */
export const inject = ['llm', 'credentials', 'connection', 'attachments', 'settings']

const fiberDisposed: FiberState = 4
const fiberUnloading: FiberState = 5

/** Account id used by the pre-accounts single-account layout. */
const legacyAccountId = 'legacy'

type QoderLogger = NonNullable<QoderTransportOptions['logger']>

/** One wired account inside this plugin instance. */
/** Late-bound: the settings scope outlives any single slot, and slots are rebuilt often. */
type CatalogSettingsBinder = (slot: AccountSlot) => void

interface AccountSlot {
  descriptor: QoderAccountDescriptor
  scope: QoderEndpointScope
  providerId: string
  /** Whether the account targets an enterprise tenant, which forbids the HTTP transport. */
  vpc: boolean
  runtime: AccountTransportRuntime
  catalog: QoderCatalogLifecycle
  adapter: QoderAdapter
  imageTools: { refresh(): void }
  /** This account's own adapter registration: disposer plus atomic route replacement. */
  registration: { (): void; replace(providers: string[]): void }
  /** Region this slot was built for; a slot never migrates across regions. */
  builtRegion: QoderRegion
}

/**
 * Accounts this process should serve.
 *
 * An account whose id is outside the identifier grammar is skipped rather than
 * thrown: a hand-edited profile must not take the whole provider down, and the
 * missing group is visible in the model selector.
 */
function enabledAccounts(config: QoderConfig): QoderAccountConfig[] {
  const seen = new Set<string>()
  const accounts: QoderAccountConfig[] = []
  for (const account of config.accounts ?? []) {
    if (!isQoderAccountId(account.id) || account.enabled === false || seen.has(account.id)) continue
    seen.add(account.id)
    accounts.push(account)
  }
  return accounts
}

export function apply(ctx: Context, input: QoderConfig | LiveConfig = {}): void {
  const leases = new QoderQueueLeases()
  const queueStatus = new QoderQueueStatusStore()
  const modelRefusals = new QoderModelRefusals()
  let disposed = false
  let authorization: QoderBrowserAuthorizationManager
  ctx.effect(() => async () => {
    disposed = true
    modelRefusals.dispose()
    queueStatus.dispose()
    // Cordis disposes separate effects concurrently. Preserve captured browser
    // credentials until the abandoned runs have finished their bounded reports.
    try { await leases.dispose() } finally { await authorization?.dispose() }
  }, 'qoder-worker: run and authorization lifecycle')
  bindQoderQueueLeases(ctx, leases)
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start') modelRefusals.clear(session.id)
  })
  // Every account's adapter holds per-session Context Tier state, so the whole set
  // must forget a disposed session.
  ctx.on('session/disposed', session => {
    for (const slot of slots.values()) slot.adapter.forgetSession(session.id)
    modelRefusals.clear(session.id)
  })

  const initial = readConfig(input)
  const settingsNamespace = qoderSettingsNamespace(ctx)
  const logger = (ctx as Context & { logger?: QoderLogger }).logger
  const shared = sharedTransportConfig(initial)

  /** Live configuration; the settings form replaces this after binding. */
  let current = (): QoderConfig => initial
  /**
   * Persistence for account edits.
   *
   * Assigned inside the settings injection: account management is only meaningful
   * once a writable profile patch exists.
   */
  let persistAccounts: ((accounts: QoderAccountConfig[]) => Promise<void>) | undefined

  /**
   * The settings service, read at call time.
   *
   * `undefined` means this profile cannot persist (read-only), which callers treat as
   * "no catalog to save". A service that is momentarily unreachable is reported as such
   * rather than leaking the cordis wording about an inactive context.
   */
  const liveSettings = (): typeof ctx.settings | undefined => {
    try { return ctx.settings } catch { return undefined }
  }

  /** Persist a settings patch, naming the real reason when the service is unreachable. */
  const updateSettings = async (ns: SettingsNamespace, patch: object, revision?: number): Promise<void> => {
    try {
      await ctx.settings.update(ns, patch, revision)
    } catch (error) {
      if (error instanceof Error && error.message.includes('inactive context')) {
        throw new QoderRequestError('Qoder settings are temporarily unavailable. Retry in a moment.')
      }
      throw error
    }
  }

  /** Wired accounts, keyed by account id. */
  const slots = new Map<string, AccountSlot>()
  let bindCatalogSettings: CatalogSettingsBinder = () => {}

  const authorizationTransports = new Map<string, NonNullable<QoderTransport['authorization']>>()
  authorization = new QoderBrowserAuthorizationManager({
    credentials: ctx.credentials,
    transport: (target: QoderAuthorizationTarget) => {
      const key = target.legacy === true ? legacyAccountId : target.id
      let transport = authorizationTransports.get(key)
      if (transport === undefined) {
        transport = createQoderTransport({
          region: target.vpcInstance === undefined
            ? target.region
            : { region: target.region, vpcInstance: target.vpcInstance },
          resolvePat: () => Promise.resolve(''),
          resolveMachineIdentity: () => readQoderUmidCache(target.region),
        }).authorization!
        authorizationTransports.set(key, transport)
      }
      return transport
    },
    changed: () => {
      for (const slot of slots.values()) void slot.catalog.refresh()
    },
  })

  /**
   * Persist the authorization method for one account.
   *
   * Adapters tolerate a missing record, but writing it makes the method explicit and
   * gives sign-out something to clear. A failure stays non-fatal: the token itself is
   * what authorizes requests.
   */
  const selectAccountAuthorization = async (
    account: QoderAccountConfig | undefined,
    descriptor: QoderAccountDescriptor | undefined,
  ): Promise<void> => {
    const target = descriptor ?? (account === undefined ? undefined : accountDescriptor(account))
    if (target === undefined) return
    try {
      await authorization.select(target, 'pat')
    } catch (error) {
      logger?.warn?.('[Qoder] PAT stored but its authorization method could not be recorded', redactLogValue(error))
    }
  }

  /**
   * Check one PAT against the deployment it is meant for.
   *
   * A token minted for the public site is rejected by an enterprise tenant and the
   * other way round, so validation must use the account's own endpoints rather than
   * a shared one. Exchange is the cheapest call that proves the credential.
   */
  const validatePat = async (scope: QoderEndpointScope, pat: string): Promise<void> => {
    const { openApiUrl } = resolveQoderEndpoints(scope)
    const response = await fetch(`${openApiUrl}/api/v1/jobToken/exchange`, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'qoder/1.1.98', 'cosy-version': '1.1.98', 'cosy-clienttype': '5' },
      body: JSON.stringify({ personal_token: pat }),
      signal: AbortSignal.timeout(20_000),
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new QoderRequestError(`The Qoder deployment rejected this PAT (HTTP ${response.status}). Check that the token was issued by the same site or tenant.`)
    }
    await response.body?.cancel()
  }

  /** Provider route one descriptor owns. */
  const providerRouteFor = (descriptor: QoderAccountDescriptor): string => descriptor.id === legacyAccountId
    ? QODER_PROVIDER_ID
    : accountProviderId(descriptor.id)

  /** Catalog for one account, falling back to the legacy region catalog. */
  const catalogFor = (accountId: string, region: QoderRegion): readonly QoderCatalogModel[] => {
    const value = current()
    if (accountId !== legacyAccountId) {
      const account = (value.accounts ?? []).find(entry => entry.id === accountId)
      if (account !== undefined) return accountModels(value, account)
    }
    // The legacy layout falls back to the built-in catalog, exactly as it did before
    // accounts existed; an empty list would hide every model on a fresh profile.
    return modelsFor(value, region)
  }

  const buildSlot = (
    descriptor: QoderAccountDescriptor,
    scope: QoderEndpointScope,
    vpc: boolean,
    replacingDeployment = false,
  ): AccountSlot => {
    const providerId = providerRouteFor(descriptor)
    const accountShared: QoderSharedTransportConfig = {
      ...shared,
      // Enterprise VPC exposes no model-server route, so the HTTP model transport
      // would address a 404 there. Force the legacy (gateway) transport.
      modelTransport: vpc ? 'legacy' : shared.modelTransport,
    }
    const accountTarget = targetOf(descriptor, descriptor.id === legacyAccountId)
    // Re-announce this account's route; defined before the catalog can call it.
    let announce: (route: string) => void = () => {}
    // Every transport knob must reach the transport: omitting them silently falls
    // back to the library defaults, including the 60-minute queue budget.
    const createTransport = (config: QoderRuntimeConfig): QoderTransport => createQoderTransport({
      ...config,
      // The account's deployment is authoritative over the shared config's region.
      region: scope,
      // The machine id is a local file keyed by the public region, not the tenant.
      resolveMachineIdentity: () => readQoderUmidCache(scope.region),
      resolvePat: () => resolveManagedQoderPat(ctx.credentials, {
        id: descriptor.id,
        ...descriptor.id === legacyAccountId ? { legacy: true } : {},
      }),
      resolveCredential: signal => authorization.lease(accountTarget, signal),
      logger,
      attachments: ctx.attachments,
      onQueueUpdate: queueStatus.update,
      onModelRefusal: (sessionId, run) => {
        if (disposed || (run && leases.capture(sessionId)?.run !== run)) return
        modelRefusals.report(sessionId)
      },
      captureQueueLeaseOwner: leases.capture,
    })
    const runtime = new AccountTransportRuntime(scope, descriptor, {
      ctx, logger, leases, queueStatus, modelRefusals,
      isDisposed: () => disposed,
      authorization: () => authorization,
      shared: accountShared,
    }, config => createTransport(config))
    const catalog = new QoderCatalogLifecycle({
      resolveTransport: () => runtime.transport,
      region: () => scope.region,
      configuredModels: region => catalogFor(descriptor.id, region),
      onDiscovered: () => {
        // A discovered catalog only becomes visible once the route is announced
        // again, so the host re-reads the group.
        announce(providerId)
      },
      onPersistenceError: error => logger?.error?.('[Qoder Settings] Failed to synchronize model catalog', redactLogValue(error)),
    })
    ctx.effect(() => () => catalog.dispose(), `qoder-worker: catalog lifecycle (${descriptor.id})`)
    const adapter = new QoderAdapter({
      resolveTransport: () => runtime.transport,
      catalog,
      region: () => scope.region,
      providerId,
      providerName: descriptor.label,
      sessions: ctx.get('sessions'),
      agents: ctx.get('agents'),
    })
    // A slot replaces its predecessor only when the deployment changed, so the new
    // adapter must not inherit the previous deployment's request window.
    if (replacingDeployment) adapter.detachHistory()
    const imageTools = bindQoderImageTools(ctx, {
      logger,
      resolveTransport: () => runtime.transport,
      getImageSearchEnabled: () => current().imageSearchEnabled ?? true,
      getImageGenEnabled: () => current().imageGenEnabled ?? true,
      captureHostRun: sessionId => leases.capture(sessionId)?.run,
    })
    const registration = ctx.llm.registerAdapter([providerId], adapter)
    announce = () => registration.replace([providerId])
    return { descriptor, scope, providerId, vpc, runtime, catalog, adapter, imageTools, registration, builtRegion: scope.region }
  }

  /**
   * Rebuild the account set from live configuration.
   *
   * A slot survives a settings change when its deployment is unchanged, so an
   * unrelated edit does not discard a warm catalog or an in-flight run.
   */
  const syncAccounts = (): void => {
    const value = current()
    const accounts = enabledAccounts(value)

    /** Deployment identity of one slot, for reuse decisions. */
    const identity = (scope: QoderEndpointScope): string => `${scope.region}/${scope.vpcInstance ?? ''}`

    // Decide which slots survive first, so a replaced slot's route is released
    // before its successor tries to claim the same provider id.
    const wanted = new Map<string, { descriptor: QoderAccountDescriptor; scope: QoderEndpointScope; vpc: boolean }>()
    // Only an omitted `accounts` field means the historical single-account
    // layout. An explicit `accounts: []` means the operator removed every
    // account, so no legacy route may be resurrected from stale credentials.
    if (value.accounts === undefined) {
      const scope = legacyScope(value)
      wanted.set(legacyAccountId, {
        descriptor: {
          id: legacyAccountId,
          label: value.providerDisplayName?.trim() || 'Qoder',
          region: scope.region,
          ...scope.vpcInstance === undefined ? {} : { vpcInstance: scope.vpcInstance },
          kind: scope.vpcInstance === undefined ? 'personal' : 'enterprise',
        },
        scope,
        vpc: accountUsesVpc(scope),
      })
    } else {
      for (const account of accounts) {
        const scope = accountScope(account)
        wanted.set(account.id, { descriptor: accountDescriptor(account), scope, vpc: accountUsesVpc(scope) })
      }
    }

    const reusable = new Set<string>()
    for (const [id, target] of wanted) {
      const existing = slots.get(id)
      // A slot survives only while its deployment is unchanged. Region and tenant
      // both feed the transport, catalog and session-tier state, so a switch must
      // rebuild rather than carry a context-tier selection across deployments.
      if (existing !== undefined
        && identity(existing.scope) === identity(target.scope)
        && existing.descriptor.label === target.descriptor.label
        && existing.providerId === providerRouteFor(target.descriptor)
        && existing.builtRegion === target.scope.region) {
        reusable.add(id)
      }
    }
    /** Accounts that already existed and are being rebuilt, so history must be dropped. */
    const replaced = new Set<string>()
    for (const [id, slot] of [...slots]) {
      if (reusable.has(id)) continue
      replaced.add(id)
      slot.catalog.dispose()
      try { slot.registration() } catch (error) { logger?.warn?.('[Qoder] Failed to release an account route', redactLogValue(error)) }
      slots.delete(id)
    }
    for (const [id, target] of wanted) {
      if (reusable.has(id)) continue
      const slot = buildSlot(target.descriptor, target.scope, target.vpc, replaced.has(id))
      slots.set(id, slot)
      bindCatalogSettings(slot)
    }
  }

  /** Swap each account's transport and models after a settings change. */
  const refreshAccounts = (reason: 'browser-authorization' | 'managed-pat' | 'settings-binding' | 'settings-changed'): void => {
    for (const slot of slots.values()) {
      // One resolution path for both catalog construction and refresh, so the
      // legacy built-in fallback cannot be lost on a settings change.
      const models = catalogFor(slot.descriptor.id, slot.scope.region)
      slot.adapter.replaceModels(models)
      slot.catalog.hostChanged(reason, () => {
        slot.adapter.replaceModels(models)
        slot.registration.replace([slot.providerId])
        slot.imageTools.refresh()
      })
    }
  }

  syncAccounts()

  const refreshAuthentication = (reason: 'browser-authorization' | 'managed-pat'): void => {
    refreshAccounts(reason)
  }
  ctx.on('credentials/record-updated', key => {
    // Only the account that owns the record may re-discover: a grant stored for one
    // account says nothing about another account's models.
    const record = String(key)
    const accountId = record.startsWith('qoder-worker/') ? record.slice('qoder-worker/'.length) : undefined
    if (accountId === undefined) return
    const owner = [...slots.values()].find(slot => slot.descriptor.id === accountId
      || (slot.descriptor.id === legacyAccountId && slot.scope.region === accountId))
    if (owner === undefined) return
    refreshAuthentication('browser-authorization')
  })
  ctx.on('credentials/reference-updated', ref => {
    if (String(ref).startsWith('QODER_PAT_') || String(ref) === 'QODER_MANAGED_CREDENTIAL') refreshAuthentication('managed-pat')
  })

  /**
   * Check-in targets for the accounts that have a daily campaign.
   *
   * Enterprise tenants serve no campaign, so they are skipped instead of spending a
   * request every day to be told there is nothing to claim.
   */
  const checkInTargets = (): QoderCheckInTarget[] => {
    const value = current()
    const globalSwitch = value.autoCheckIn === true
    const defaultMinute = normalizeCheckInMinute(value.checkInMinute)
    return [...slots.values()].map((slot) => {
      const account = (value.accounts ?? []).find(entry => entry.id === slot.descriptor.id)
      const corporate = slot.vpc || account?.kind === 'enterprise'

      return {
        id: slot.descriptor.id,
        label: slot.descriptor.label,
        eligible: () => !corporate,
        enabled: () => globalSwitch && (account?.autoCheckIn ?? false),
        minuteOfDay: () => normalizeCheckInMinute(account?.checkInMinute ?? defaultMinute),
        // The account's own transport already caches the job token and knows this
        // account's deployment, so it performs the claim rather than the scheduler.
        checkIn: signal => slot.runtime.transport.checkIn?.(signal) ?? Promise.resolve(undefined),
      }
    })
  }

  /** Listeners told when the check-in log changes, so the card can re-read it. */
  const checkInListeners = new Set<() => void>()
  const checkInStore = new FileCheckInStore()
  const checkIn = new QoderCheckInScheduler({
    targets: checkInTargets,
    enabled: () => current().autoCheckIn === true,
    store: checkInStore,
    onChange: () => {
      for (const listener of checkInListeners) listener()
    },
    logger,
  })
  ctx.effect(() => () => checkIn.dispose(), 'qoder-worker: daily check-in scheduler')

  {
    const { scope, namespace } = bindQoderSettings(ctx, ctx, input, {
      validate: (value) => {
        for (const region of Object.keys(value.modelsByRegion ?? {})) {
          if (region !== 'global' && region !== 'china') {
            throw new Error(`qoder-worker: unsupported model catalog region "${region}"`)
          }
        }
        for (const account of value.accounts ?? []) {
          if (!isQoderAccountId(account.id)) throw new Error(`qoder-worker: invalid account id "${account.id}"`)
          if (account.region !== 'global' && account.region !== 'china') {
            throw new Error(`qoder-worker: unsupported account region "${account.region}"`)
          }
        }
        // Duplicate ids would collide on the same provider route.
        const ids = (value.accounts ?? []).map(account => account.id)
        if (new Set(ids).size !== ids.length) throw new Error('qoder-worker: duplicate account id')
      },
    })
    current = () => scope.get()
    persistAccounts = accounts => updateSettings(namespace, { accounts })
    // Any slot built after this point must inherit the binding, otherwise its catalog
    // can list models but never save a refresh: the account sync below rebuilds slots
    // on every settings change, and an unbound catalog reports "settings unavailable".
    bindCatalogSettings = slot => slot.catalog.bindSettings({
        read: region => {
          const settings = liveSettings()
          if (settings === undefined || !settings.writable) return undefined
          const snapshot = settings.describe().find(section => section.ns === namespace)
          return snapshot === undefined ? undefined : {
            models: [...catalogFor(slot.descriptor.id, region)], revision: snapshot.revision,
          }
        },
        write: (region, models, revision) => {
          const account = (current().accounts ?? []).find(entry => entry.id === slot.descriptor.id)
          // Accounts in one region share `modelsByRegion`, so writing it here let the
          // account that refreshed last replace every sibling's catalog. An account's
          // discovery belongs to that account only; the region list stays the template a
          // new account is seeded from.
          return updateSettings(namespace, account === undefined
            ? { modelsByRegion: { [region]: models } }
            : {
                accounts: (current().accounts ?? []).map(entry => entry.id === account.id ? { ...entry, models } : entry),
              }, revision)
        },
      })
    for (const slot of slots.values()) bindCatalogSettings(slot)
    syncAccounts()
    refreshAccounts('settings-binding')
    // The stored switches are readable now, so the missed-day catch-up can run.
    checkIn.catchUp()
    scope.watch(() => {
      if (ctx.fiber.state === fiberUnloading || ctx.fiber.state === fiberDisposed) return
      syncAccounts()
      refreshAccounts('settings-changed')
    })
    ctx.effect(() => () => {
      bindCatalogSettings = () => {}
      for (const slot of slots.values()) slot.catalog.bindSettings(undefined)
      if (ctx.fiber.state === fiberUnloading || ctx.fiber.state === fiberDisposed) return
      current = () => initial
      refreshAccounts('settings-binding')
    })
  }

  /** Discovery for one account, honouring a one-shot PAT supplied by a settings form. */
  const discoverModels = async (signal?: AbortSignal, suppliedPat?: string, accountId?: string): Promise<readonly QoderCatalogModel[]> => {
    // Without an account id this used to resolve the legacy slot, which a multi-account
    // profile never has — the call then answered with an empty catalog and looked like a
    // discovery failure. The first configured account is the fallback.
    const slot = (accountId === undefined ? undefined : slots.get(accountId))
      ?? slots.get(legacyAccountId)
      ?? [...slots.values()][0]
    if (slot === undefined) return []
    const normalizedPat = suppliedPat?.trim()
    if (normalizedPat) {
      const managedPat = (await resolveManagedQoderPat(ctx.credentials, { id: slot.descriptor.id })).trim()
      if (normalizedPat !== managedPat) {
        return createQoderTransport({
          ...shared,
          region: slot.scope,
          resolvePat: () => Promise.resolve(normalizedPat),
          resolveMachineIdentity: () => readQoderUmidCache(slot.scope.region),
        }).discoverModels(signal)
      }
    }
    return slot.catalog.discover(signal, slot.runtime.transport)
  }

  ctx.llm.registerModelDiscovery(settingsNamespace, async (request, signal) => {
    const route = request.provider
    if (route !== undefined && ![...slots.values()].some(slot => slot.providerId === route)) {
      throw new QoderLlmError(`Qoder discovery does not own provider "${route}".`, 'INVALID_PROVIDER')
    }
    const slot = route === undefined ? undefined : [...slots.values()].find(entry => entry.providerId === route)
    return (await discoverModels(signal, request.apiKey, slot?.descriptor.id)).map(model => ({
      id: model.id,
      name: model.name,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
    }))
  })

  /**
   * Authorization target for one RPC request.
   *
   * The card names the account it is showing; without an id the request addresses
   * the single legacy account, which is also how a pre-accounts profile stays usable.
   */
  const resolveAuthorizationTarget = (accountId: string | undefined, region: QoderRegion): QoderAuthorizationTarget => {
    if (accountId !== undefined) {
      const slot = slots.get(accountId)
      // A card may outlive its account, so an unknown id is a refusal rather than a
      // request served by whichever account happens to be active.
      if (slot === undefined) throw new QoderRequestError('Unknown Qoder account.')
      return targetOf(slot.descriptor, slot.descriptor.id === legacyAccountId)
    }
    const slot = slots.get(legacyAccountId) ?? [...slots.values()][0]
    if (slot === undefined) throw new QoderRequestError('No Qoder account is configured.')
    // Without an account id the request addresses the single configured account, so
    // a region that disagrees with it is a stale card rather than a real request.
    if (slot.scope.region !== region && slots.size === 1) throw new QoderRequestError('The configured Qoder account serves a different region.')
    return targetOf(slot.descriptor, slot.descriptor.id === legacyAccountId)
  }

  /** Account list plus schedule, for the settings card. */
  const readAccounts = () => {
    const value = current()
    const defaultMinute = normalizeCheckInMinute(value.checkInMinute)
    const accounts = [...slots.values()].map((slot) => {
      const account = (value.accounts ?? []).find(entry => entry.id === slot.descriptor.id)
      const corporate = slot.vpc || account?.kind === 'enterprise'
      const autoCheckIn = account?.autoCheckIn ?? false
      const minute = normalizeCheckInMinute(account?.checkInMinute ?? defaultMinute)
      const eligible = !corporate
      const next = eligible && autoCheckIn && value.autoCheckIn === true
        ? checkIn.nextRunAt(slot.descriptor.id)
        : undefined
      return {
        id: slot.descriptor.id,
        label: slot.descriptor.label,
        region: slot.scope.region,
        ...slot.descriptor.vpcInstance === undefined ? {} : { vpcInstance: slot.descriptor.vpcInstance },
        kind: corporate ? 'enterprise' as const : 'personal' as const,
        providerId: slot.providerId,
        // A disabled account keeps no route, so the card must show why it is absent.
        enabled: account?.enabled !== false,
        checkInEligible: eligible,
        autoCheckIn,
        checkInMinute: minute,
        ...next === undefined ? {} : { nextCheckInAt: next },
      }
    })
    return { accounts, autoCheckIn: value.autoCheckIn === true, checkInMinute: defaultMinute }
  }

  const readCheckIn = () => {
    const state = checkInStore.read()
    return { logs: state.logs, settled: Object.keys(state.settled) }
  }

  const catalogOf = (accountId?: string): QoderCatalogLifecycle => {
    const slot = (accountId === undefined ? undefined : slots.get(accountId))
      ?? slots.get(legacyAccountId)
      ?? [...slots.values()][0]
    if (slot === undefined) throw new QoderRequestError('No Qoder account is configured.')
    return slot.catalog
  }
  const handler = createQoderRpcHandler({
    // The configured region is only a default; the account that answers owns the
    // deployment, and a mismatch makes every region-addressed RPC fail.
    region: () => slots.get(legacyAccountId)?.scope.region
      ?? [...slots.values()][0]?.scope.region
      ?? current().region
      ?? 'global',
    resolveAuthorizationTarget,
    resolveTransport: () => {
      const slot = slots.get(legacyAccountId) ?? [...slots.values()][0]
      return slot?.runtime.transport ?? { readAccount: async () => { throw new QoderLlmError('Qoder account is not configured.', 'MISSING_CREDENTIAL') } }
    },
    discoverModels: signal => discoverModels(signal),
    // Resolve per request for the same reason as the adapter: with accounts configured
    // there is no legacy slot, and a snapshot taken here left the model catalog
    // unavailable for every multi-account profile.
    catalog: {
      refreshCatalog: (region, signal, accountId) => catalogOf(accountId).refreshCatalog(region, signal),
      editCatalog: (region, edit, accountId) => catalogOf(accountId).editCatalog(region, edit),
      status: (region, accountId) => catalogOf(accountId).status(region),
    },
    settingsState: () => {
      const settings = liveSettings()
      return { live: settings !== undefined, writable: settings?.writable === true }
    },
    readModels: () => {
      const slot = slots.get(legacyAccountId) ?? [...slots.values()][0]
      return slot === undefined
        ? { region: 'global' as const, models: [] }
        : { region: slot.scope.region, models: slot.catalog.models(), accountId: slot.descriptor.id }
    },
    authorization,
    // Resolve per request: a region or settings change rebuilds the account.
    adapter: () => {
      const slot = slots.get(legacyAccountId) ?? [...slots.values()][0]
      if (slot === undefined) throw new QoderRequestError('No Qoder account is configured.')
      return slot.adapter
    },
    readQueue: sessionId => queueStatus.read(sessionId),
    readAccounts,
    readCheckIn,
    /**
     * Create one account.
     *
     * The model catalog is cloned from a sibling account on the same deployment so a
     * new account inherits the enable/context/image choices already made, instead of
     * appearing with an empty menu and looking broken.
     */
    addAccount: async (input) => {
      const value = current()
      const accounts = [...(value.accounts ?? [])]
      if (accounts.some(account => account.id === input.id)) {
        throw new QoderRequestError(`An account with id "${input.id}" already exists.`)
      }
      const region = input.region ?? value.region ?? 'china'
      const vpcInstance = parseQoderVpcInstance(input.vpcInstance)
      // Seed from the requested account, else the closest deployment match.
      const source = (input.copyModelsFrom === undefined ? undefined : accounts.find(account => account.id === input.copyModelsFrom))
        ?? accounts.find(account => account.region === region && (parseQoderVpcInstance(account.vpcInstance) === vpcInstance))
        ?? accounts.find(account => account.region === region)
        ?? accounts[0]
      const models = source?.models ?? value.modelsByRegion?.[region] ?? []
      const account: QoderAccountConfig = {
        id: input.id,
        label: input.label?.trim(),
        region,
        ...vpcInstance === undefined ? {} : { vpcInstance },
        kind: input.kind ?? (vpcInstance === undefined ? 'personal' : 'enterprise'),
        enabled: true,
        // An enterprise tenant serves no daily campaign, so it starts switched off.
        autoCheckIn: input.kind === 'enterprise' || vpcInstance !== undefined ? false : true,
        checkInMinute: 600,
        models: models.map(model => ({ ...model })),
      }
      if (input.pat !== undefined) {
        await validatePat(accountScope(account), input.pat)
        await ctx.credentials.set(credentialRef(accountPatRef(input.id)), input.pat)
        await selectAccountAuthorization(account, undefined)
      }
      if (persistAccounts === undefined) throw new QoderRequestError('Qoder settings are not writable in this profile.')
      await persistAccounts([...accounts, account])
    },
    /** Change one account's descriptive and schedule fields. */
    updateAccount: async (input) => {
      if (persistAccounts === undefined) throw new QoderRequestError('Qoder settings are not writable in this profile.')
      const accounts = current().accounts ?? []
      if (!accounts.some(account => account.id === input.id)) {
        throw new QoderRequestError('Unknown Qoder account.')
      }
      await persistAccounts(accounts.map((account) => {
        if (account.id !== input.id) return account
        const next: QoderAccountConfig = { ...account }
        if (input.label !== undefined) next.label = input.label.trim()
        if (input.kind !== undefined) next.kind = input.kind
        if (input.enabled !== undefined) next.enabled = input.enabled
        if (input.autoCheckIn !== undefined) next.autoCheckIn = input.autoCheckIn
        if (input.checkInMinute !== undefined) next.checkInMinute = input.checkInMinute
        if (input.vpcInstance !== undefined) {
          // `null` moves the account back onto the public site.
          if (input.vpcInstance === null) delete next.vpcInstance
          else next.vpcInstance = input.vpcInstance
        }
        return next
      }))
    },
    /** Remove one account and the PAT stored for it. */
    removeAccount: async (id) => {
      if (persistAccounts === undefined) throw new QoderRequestError('Qoder settings are not writable in this profile.')
      const accounts = current().accounts ?? []
      if (!accounts.some(account => account.id === id)) throw new QoderRequestError('Unknown Qoder account.')
      const remaining = accounts.filter(account => account.id !== id)
      await persistAccounts(remaining)
      // The credential is removed only after the account is gone, so a failed write
      // never leaves a live account without its token.
      try { await ctx.credentials.unset(credentialRef(accountPatRef(id))) } catch (error) {
        logger?.warn?.('[Qoder] Account removed but its stored PAT could not be cleared', redactLogValue(error))
      }
      // A browser grant remembers more than a token. Left behind, it would sign a new
      // account that reuses this id in as the previous tenant.
      try { await ctx.credentials.deleteRecord(browserAuthorizationKey(id)) } catch (error) {
        logger?.warn?.('[Qoder] Account removed but its authorization record could not be cleared', redactLogValue(error))
      }
      if (remaining.length === 0) {
        // The explicit empty list ends account management; drop the historical
        // single-account credentials too so no stale identity survives the removal.
        try { await ctx.credentials.unset(managedQoderCredentialRef) } catch (error) {
          logger?.warn?.('[Qoder] Last account removed but the legacy PAT could not be cleared', redactLogValue(error))
        }
        for (const region of ['global', 'china'] as const) {
          try { await ctx.credentials.deleteRecord(legacyBrowserAuthorizationKey(region)) } catch (error) {
            logger?.warn?.('[Qoder] Last account removed but a legacy authorization record could not be cleared', redactLogValue(error))
          }
        }
      }
    },
    /** Validate one account's PAT against its deployment, then store it. */
    setAccountPat: async (id, pat) => {
      const account = (current().accounts ?? []).find(entry => entry.id === id)
      const slot = slots.get(id)
      const scope = account !== undefined
        ? accountScope(account)
        : slot?.scope
      if (scope === undefined) throw new QoderRequestError('Unknown Qoder account.')
      await validatePat(scope, pat)
      await ctx.credentials.set(credentialRef(accountPatRef(id)), pat)
      // Record the method, not just the token: a missing record decodes as 'pat' by
      // accident, and signing out later needs a record to clear.
      await selectAccountAuthorization(account, slot?.descriptor)
    },
    /** Account status is per deployment, so route to the account that was named. */
    resolveAccountTransport: accountId => slots.get(accountId)?.runtime.transport,
    /** Effective image capability of one account's models, after manual overrides. */
    readModelCapabilities: (accountId) => {
      const slot = slots.get(accountId)
      if (slot === undefined) return []
      const models = catalogFor(slot.descriptor.id, slot.scope.region)
      return models.map(model => ({
        id: model.id,
        ...typeof model.supportsImages === 'boolean' ? { supportsImages: model.supportsImages } : {},
      }))
    },
    // A tier request names a region, so one must actually be served by an account.
    servesRegion: region => [...slots.values()].some(slot => slot.scope.region === region),
    runCheckIn: async accountId => {
      await checkIn.runNow(accountId)
      checkIn.rearm()
    },
    readModelRefusal: sessionId => modelRefusals.read(sessionId),
    dismissModelRefusal: (sessionId, id) => modelRefusals.dismiss(sessionId, id),
    restoreSession: async sessionId => {
      const sessions = ctx.get('sessions')
      if (!sessions || sessions.get(SessionId(sessionId))) return
      const controller = ctx.get('sessionController')
      if (!controller) return
      const result = await controller.resolveAgent(SessionId(sessionId))
      if ('error' in result) throw result.error
    },
    settingsNamespace: () => settingsNamespace,
    logger,
  })

  try {
    const first = slots.get(legacyAccountId) ?? [...slots.values()][0]
    ctx.effect(() => registerQoderRpc(ctx, handler,
      listener => first?.adapter.subscribeSessionTiers(listener) ?? (() => {}),
      listener => first?.catalog.subscribe(listener) ?? (() => {})), 'qoder-worker: settings RPC routes')
  } catch (error) {
    // The settings RPC is an optional surface: a registration failure must not
    // take the model adapters or the web-search router down with it.
    logger?.error?.('[Qoder RPC] Failed to register the settings RPC routes', redactLogValue(error))
  }

  bindQoderSearch(ctx, {
    resolveTransport: () => {
      const slot = slots.get(legacyAccountId) ?? [...slots.values()][0]
      if (slot === undefined) throw new QoderLlmError('Qoder account is not configured.', 'MISSING_CREDENTIAL')
      return slot.runtime.transport
    },
    getWebSearchMode: () => current().webSearchMode ?? 'auto',
  })
}
