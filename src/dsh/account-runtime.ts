/**
 * One account's complete runtime: transport, catalog, adapter, and provider route.
 *
 * Accounts are isolated on purpose. A Qoder deployment rejects credentials minted by
 * another one, and the model catalog, image-capability overrides, and queue state are
 * all per-account facts, so sharing one transport across accounts would let whichever
 * account was consulted first decide what a second account is allowed to do.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { QoderEndpointScope } from '../qoder/region.ts'
import { createQoderTransport, readQoderUmidCache, type QoderTransport } from '../qoder/transport/index.ts'
import type { QoderBrowserAuthorizationManager, QoderAuthorizationTarget } from './browser-authorization.ts'
import { resolveManagedQoderPat } from './credential.ts'
import type { QoderAccountDescriptor } from './credential-contract.ts'
import type { QoderRuntimeConfig, QoderSharedTransportConfig } from './transport-runtime.ts'
import { runtimeConfigFor } from './transport-runtime.ts'
import type { QoderQueueLeases } from './queue-leases.ts'
import type { QoderQueueStatusStore } from './queue-status.ts'
import type { QoderModelRefusals } from './model-refusals.ts'

type QoderLogger = Parameters<typeof createQoderTransport>[0]['logger']

/** Everything one account needs from the owning plugin. */
export interface AccountRuntimeDeps {
  ctx: Context
  logger?: QoderLogger
  leases: QoderQueueLeases
  queueStatus: QoderQueueStatusStore
  modelRefusals: QoderModelRefusals
  isDisposed(): boolean
  /** Shared browser-authorization manager; grants are stored per account. */
  authorization: () => QoderBrowserAuthorizationManager
  /** Extra knobs shared by every account (queue budget, compression, transport). */
  shared: QoderSharedTransportConfig
}

/** One account, fully wired but not yet registered with the host. */
export interface AccountRuntime {
  descriptor: QoderAccountDescriptor
  scope: QoderEndpointScope
  providerId: string
  runtime: AccountTransportRuntime
}

/** Mutable transport holder so a settings change can swap it without rebuilding the adapter. */
export class AccountTransportRuntime {
  private configValue: QoderRuntimeConfig
  private transportValue: QoderTransport

  private readonly value: QoderEndpointScope
  private readonly descriptor: QoderAccountDescriptor
  private readonly deps: AccountRuntimeDeps
  private readonly create: (config: QoderRuntimeConfig) => QoderTransport

  constructor(
    value: QoderEndpointScope,
    descriptor: QoderAccountDescriptor,
    deps: AccountRuntimeDeps,
    create: (config: QoderRuntimeConfig) => QoderTransport,
  ) {
    this.value = value
    this.descriptor = descriptor
    this.deps = deps
    this.create = create
    this.configValue = runtimeConfigFor(deps.shared, value)
    this.transportValue = this.create(this.configValue)
  }

  get config(): Readonly<QoderRuntimeConfig> {
    return this.configValue
  }

  get transport(): QoderTransport {
    return this.transportValue
  }

  /** Replace the transport; the caller decides whether the change matters. */
  update(config: QoderRuntimeConfig, force = false): boolean {
    const frozen = Object.freeze({ ...config })
    if (!force && (Object.keys(frozen) as Array<keyof QoderRuntimeConfig>).every(key => frozen[key] === this.configValue[key])) return false
    this.transportValue = this.create(frozen)
    this.configValue = frozen
    return true
  }
}

/** Authorization target addressing one account's stored grant. */
export function targetOf(descriptor: QoderAccountDescriptor, legacy = false): QoderAuthorizationTarget {
  return {
    id: descriptor.id,
    region: descriptor.region,
    ...descriptor.vpcInstance === undefined ? {} : { vpcInstance: descriptor.vpcInstance },
    ...legacy ? { legacy: true } : {},
  }
}

/**
 * Build the transport factory used by one account.
 *
 * The account's own credential is resolved first, then the legacy single-account
 * reference, so a profile upgraded from the pre-accounts layout keeps working.
 */
export function accountTransportFactory(
  deps: AccountRuntimeDeps,
  descriptor: QoderAccountDescriptor,
  scope: QoderEndpointScope,
): (resolvePat?: () => Promise<string>) => QoderTransport {
  return (resolvePat?: () => Promise<string>) => createQoderTransport({
    region: scope,
    // The machine id is a local file keyed by the public region, not by tenant.
    resolveMachineIdentity: () => readQoderUmidCache(scope.region),
    resolvePat: resolvePat ?? (() => resolveManagedQoderPat(deps.ctx.credentials, { id: descriptor.id })),
    resolveCredential: resolvePat ? undefined : signal => deps.authorization().lease(targetOf(descriptor, descriptor.id === 'legacy'), signal),
    logger: deps.logger,
    attachments: deps.ctx.attachments,
    onQueueUpdate: deps.queueStatus.update,
    onModelRefusal: (sessionId, run) => {
      if (deps.isDisposed() || (run && deps.leases.capture(sessionId)?.run !== run)) return
      deps.modelRefusals.report(sessionId)
    },
    captureQueueLeaseOwner: deps.leases.capture,
  })
}
