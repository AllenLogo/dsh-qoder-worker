import { QODER_PROVIDER_ID } from '../dsh/provider.ts'

/**
 * Whether a provider route belongs to Qoder.
 *
 * A multi-account profile names each route after its account
 * (`dsh-qoder-worker-acme`), so matching the family prefix — not a fixed list —
 * is what keeps the composer controls attached to every account.
 */
export function isQoderProvider(provider?: string): boolean {
  if (provider === undefined) return false
  if (provider === QODER_PROVIDER_ID || provider.startsWith(`${QODER_PROVIDER_ID}-`)) return true
  return ['qoder-official', 'qoder', 'qoder-subscription'].includes(provider)
}
