/** DSH host-side resolution of one account's managed Qoder credential. */

import { credentialRef, type CredentialProvider } from '@deepseek-ai/dsh-credentials'
import { accountPatRef, isEnvironmentCredentialSource, qoderCredentialRef } from './credential-contract.ts'

/** Credential reference for the historical single-account PAT. */
export const managedQoderCredentialRef = credentialRef(qoderCredentialRef)

/** Credential reference holding one account's PAT. */
export function managedQoderAccountRef(accountId: string) {
  return credentialRef(accountPatRef(accountId))
}

export interface QoderPatSource {
  /** Account id whose own reference is read first. */
  id: string
  /** Read the legacy single-account reference instead of an account reference. */
  legacy?: boolean
}

/**
 * Resolve one account's PAT from provider-managed storage.
 *
 * Ambient environment layers are intentionally unsupported: an environment value
 * cannot be attributed to one of several accounts, and reading it for whichever
 * account happens to be asking would send one tenant's token to another's host.
 * A named account reads only its own reference. The legacy single-account
 * reference is read only for the historical legacy slot, never as an implicit
 * fallback for a named account: deleting an account must not let a stale legacy
 * PAT authorize its route.
 */
export async function resolveManagedQoderPat(
  credentials: CredentialProvider,
  source?: QoderPatSource,
): Promise<string> {
  const refs = source?.legacy === true
    ? [managedQoderCredentialRef]
    : source === undefined
      ? [managedQoderCredentialRef]
      : [managedQoderAccountRef(source.id)]
  for (const ref of refs) {
    const hit = await credentials.resolve(ref)
    if (hit === undefined || isEnvironmentCredentialSource(hit.source)) continue
    const value = hit.value.trim()
    if (value.length > 0) return value
  }
  return ''
}
