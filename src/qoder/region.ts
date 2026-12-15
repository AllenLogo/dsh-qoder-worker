/** Qoder upstream deployment selected for one immutable transport instance. */

export type QoderRegion = 'global' | 'china'

/**
 * Which Qoder deployment one account talks to.
 *
 * Historically the transport was region-scoped, and a region alone still selects
 * the public site. An enterprise tenant adds a `vpcInstance` (for example
 * `acme`), which rewrites the China endpoints onto that tenant's own dedicated
 * hosts. Enterprise VPC is a China-only product, so the instance is honoured only
 * for `china`.
 */
export interface QoderEndpointScope {
  region: QoderRegion
  /** Enterprise VPC instance name; absent or empty selects the public site. */
  vpcInstance?: string
}

/** Anything that names a deployment: a bare public region or a scoped account. */
export type QoderRegionArg = QoderRegion | QoderEndpointScope

/** Read the public region out of either deployment description. */
export function regionOf(arg: QoderRegionArg | undefined): QoderRegion {
  if (arg === undefined) return 'global'
  return typeof arg === 'string' ? arg : arg.region
}

/** Narrow a deployment description to the scope form. */
export function scopeOf(arg: QoderRegionArg | undefined): QoderEndpointScope {
  if (arg === undefined) return { region: 'global' }
  return typeof arg === 'string' ? { region: arg } : arg
}

/** Render a deployment for logs, keeping the public shape stable. */
export function describeScope(arg: QoderRegionArg | undefined): QoderRegion | QoderEndpointScope {
  return arg ?? 'global'
}

/**
 * Stable identity scope for one deployment.
 *
 * Two accounts on different deployments must never share an upstream session or
 * turn identity, so the tenant is part of the key rather than being dropped when a
 * scope replaces a bare region.
 */
export function scopeKey(arg: QoderRegionArg | undefined): string {
  const scope = scopeOf(arg)
  return scope.vpcInstance === undefined || scope.vpcInstance.length === 0
    ? scope.region
    : `${scope.region}:${scope.vpcInstance}`
}
