/**
 * Shared DSH host/browser contract for Qoder accounts.
 *
 * One deployment-backed account owns three separate pieces of state, and each
 * lives where it belongs rather than in the template's single slot:
 *
 * - the *descriptor* (label, region, VPC instance, auth method) is ordinary
 *   configuration, so it lives in the plugin's settings section and travels to
 *   the browser unchanged;
 * - the *PAT* is a secret, so it lives in the credential store behind one
 *   reference per account;
 * - a *browser grant* is a renewal bundle rather than a value, so it lives in a
 *   credential record keyed by account.
 *
 * Keeping the descriptor out of the credential store is what lets the settings
 * page list accounts (and their model allow-lists) without reading any secret.
 */

import type { QoderRegion } from '../qoder/region.ts'

/** Stable per-account identifier grammar; also a valid credential-key segment. */
const accountIdPattern = /^[a-z0-9][a-z0-9-]*$/

/** Longest identifier accepted from stored configuration. */
const maxAccountIdLength = 40

/**
 * Whether a stored id is usable as an account identifier.
 *
 * The id becomes a credential-key segment and part of the provider route name, so
 * anything outside the grammar could not address either of them.
 */
export function isQoderAccountId(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxAccountIdLength
    && accountIdPattern.test(value)
}

/** Auth method that currently backs one account. */
export type QoderAccountMethod = 'pat' | 'browser' | 'none'

/** One configured Qoder account, as stored in settings and sent to the browser. */
export interface QoderAccountDescriptor {
  /** Stable id; names the provider route and every stored credential. */
  id: string
  /** Operator-facing label shown in the model selector; never empty. */
  label: string
  /** Public service region, which also selects the login origin. */
  region: QoderRegion
  /**
   * Enterprise VPC instance, China accounts only.
   *
   * Absent means the public site. Normalized to a bare DNS label, so a typo falls
   * back to the public site instead of sending a credential to an unnamed host.
   */
  vpcInstance?: string
  /** Whether this account was created for the enterprise or the personal site. */
  kind?: 'enterprise' | 'personal'
  /** Auth method the operator selected last; the record is the authority at call time. */
  method?: QoderAccountMethod
}

/**
 * Credential reference holding one account's PAT.
 *
 * The reference grammar is ENV-shaped, so the account id is folded into the name
 * rather than appended as a path segment.
 */
export function accountPatRef(accountId: string): string {
  return `QODER_PAT_${accountId.toUpperCase().replace(/[^A-Z0-9]/gu, '_')}`
}

/** Legacy single-account reference, still read so an upgrade keeps the saved PAT. */
export const qoderCredentialRef = 'QODER_MANAGED_CREDENTIAL'

/** DSH's local provider uses `env` and `*-env` for ambient credential layers. */
export function isEnvironmentCredentialSource(source: string | undefined): boolean {
  return source === 'env' || source?.endsWith('-env') === true
}

/** Provider route name for one account, unique among Qoder accounts. */
export function accountProviderId(accountId: string): string {
  return `dsh-qoder-worker-${accountId}`
}

/**
 * Provider route of a configured account.
 *
 * The single pre-accounts account keeps the plugin's own route name, which is what
 * an upgraded profile already has selected in its Sessions.
 */
export function accountRoute(accountId: string): string {
  return accountId === 'legacy' ? 'dsh-qoder-worker' : accountProviderId(accountId)
}

/**
 * Account id encoded in a provider route name, or `undefined` for another route.
 *
 * The plugin also serves its historical single route, so callers must not assume
 * every route it owns carries an account id.
 */
export function accountIdOfProvider(provider: string): string | undefined {
  const prefix = 'dsh-qoder-worker-'
  if (!provider.startsWith(prefix)) return undefined
  const id = provider.slice(prefix.length)
  return isQoderAccountId(id) ? id : undefined
}
