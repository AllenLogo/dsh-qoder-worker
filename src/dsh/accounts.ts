/**
 * Per-account runtime: one transport, one catalog, one provider route.
 *
 * A Qoder account is not a credential attached to a shared transport. The
 * deployment (public region or enterprise VPC tenant) decides every endpoint, and
 * a PAT from one deployment is rejected by another, so each account owns its own
 * transport, catalog, and provider route. Selecting an account is therefore
 * selecting a provider group rather than mutating shared state, which also lets two
 * accounts serve two sessions concurrently.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { QoderCatalogModel } from '../qoder/catalog.ts'
import { parseQoderVpcInstance } from '../qoder/transport/endpoints.ts'
import { isQoderVpcEndpoints, resolveQoderEndpoints } from '../qoder/transport/endpoints.ts'
import type { QoderEndpointScope, QoderRegion } from '../qoder/region.ts'
import { accountModels, effectiveImageCapability, type Config, type QoderAccountConfig } from './config.ts'
import { accountProviderId, isQoderAccountId, type QoderAccountDescriptor } from './credential-contract.ts'

/** One resolved account ready to own a transport. */
export interface QoderAccountRuntimeConfig {
  descriptor: QoderAccountDescriptor
  /** Deployment this account talks to, including the tenant for a VPC account. */
  scope: QoderEndpointScope
  /** Whether this account must use the `legacy` model transport. */
  vpc: boolean
  /** Catalog entries with the manual image override applied. */
  models: readonly QoderCatalogModel[]
}

/**
 * Resolve the deployment of one account.
 *
 * The tenant belongs to the account rather than to a global switch: a personal
 * account on the public China site and an enterprise account on a VPC tenant are
 * both `china`, and one global switch would send one of them to the wrong host.
 */
export function accountScope(account: QoderAccountConfig): QoderEndpointScope {
  const instance = parseQoderVpcInstance(account.vpcInstance)
  return {
    region: account.region,
    ...instance === undefined ? {} : { vpcInstance: instance },
  }
}

/** Whether this account targets an enterprise VPC tenant. */
export function accountUsesVpc(scope: QoderEndpointScope): boolean {
  return scope.vpcInstance !== undefined && isQoderVpcEndpoints(resolveQoderEndpoints(scope))
}

/**
 * Selector label for one account.
 *
 * A bare `Qoder` repeated once per account would make the model menu unreadable, so
 * an unlabelled account is described by what actually distinguishes it: the tenant
 * for an enterprise account, the region otherwise.
 */
export function accountLabel(account: QoderAccountConfig): string {
  const explicit = account.label?.trim()
  if (explicit) return explicit
  const instance = parseQoderVpcInstance(account.vpcInstance)
  if (instance !== undefined) return `Qoder ${instance} VPC`
  return account.region === 'china' ? 'Qoder CN' : 'Qoder Global'
}

/** Descriptor for one configured account. */
export function accountDescriptor(account: QoderAccountConfig): QoderAccountDescriptor {
  const scope = accountScope(account)
  return {
    id: account.id,
    label: accountLabel(account),
    region: scope.region,
    ...scope.vpcInstance === undefined ? {} : { vpcInstance: scope.vpcInstance },
    kind: account.kind ?? (scope.vpcInstance === undefined ? 'personal' : 'enterprise'),
  }
}

/**
 * Every enabled account, with its catalog resolved.
 *
 * Duplicate ids and ids outside the identifier grammar are dropped rather than
 * thrown: a hand-edited profile must not take the whole provider down, and a
 * dropped account is visible as a missing group.
 */
export function accountRuntimes(config: Config): QoderAccountRuntimeConfig[] {
  const seen = new Set<string>()
  const runtimes: QoderAccountRuntimeConfig[] = []
  for (const account of config.accounts ?? []) {
    if (!isQoderAccountId(account.id) || seen.has(account.id)) continue
    if (account.enabled === false) continue
    seen.add(account.id)
    const scope = accountScope(account)
    const models = accountModels(config, account).map(model => ({
      ...model,
      // Reflect the manual choice in the advertised capability so the model
      // selector and the request validator agree on what this account accepts.
      ...model.imageCapability === undefined || model.imageCapability === 'auto'
        ? {}
        : { supportsImages: effectiveImageCapability(model) === true },
    }))
    runtimes.push({
      descriptor: accountDescriptor(account),
      scope,
      vpc: accountUsesVpc(scope),
      models,
    })
  }
  return runtimes
}

/** Provider route owned by one account. */
export function providerRouteOf(account: QoderAccountConfig): string {
  return accountProviderId(account.id)
}

/**
 * The historical single-account deployment.
 *
 * Configurations created before accounts existed carry `region` / `vpcInstance` and
 * one managed PAT; they keep exactly one route named after the plugin so an upgrade
 * neither loses the saved credential nor the selected model.
 */
export function legacyScope(config: Config): QoderEndpointScope {
  const instance = parseQoderVpcInstance(config.vpcInstance)
  return {
    region: config.region ?? 'global',
    ...instance === undefined ? {} : { vpcInstance: instance },
  }
}

/** Whether a deployment description targets an enterprise tenant. */
export function usesVpc(scope: QoderEndpointScope): boolean {
  return accountUsesVpc(scope)
}

/** Region of a deployment description, for local paths such as the machine id. */
export function scopeRegion(scope: QoderEndpointScope): QoderRegion {
  return scope.region
}

/** Account id, for logging and credential routing, of an owning context. */
export function contextAccountId(ctx: Context): string | undefined {
  const id = (ctx.fiber.entry?.options.id ?? '') as string
  return isQoderAccountId(id) ? id : undefined
}
