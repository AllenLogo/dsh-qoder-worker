/** Instance-shared authorization lifecycle. Provider I/O is delegated to Qoder transport. */
import { randomUUID } from 'node:crypto'
import { credentialKey, type CredentialProvider, type CredentialRecord } from '@deepseek-ai/dsh-credentials'
import type { QoderAuthorizationTransport, QoderAuthorizationView, QoderBrowserGrant, QoderCredentialLease, QoderLoginPhase } from '../qoder/authorization.ts'
import type { QoderRegion } from '../qoder/region.ts'
import { QoderLlmError } from '../qoder/errors.ts'
import { resolveManagedQoderPat } from './credential.ts'

/**
 * Credential record holding one account's browser grant.
 *
 * Keyed by account id, not region: two accounts on the same region must not
 * overwrite each other's grant. The historical region key stays readable so an
 * upgrade keeps a signed-in single account.
 */
export const browserAuthorizationKey = (accountId: string) => credentialKey('qoder-worker', accountId)

/** Legacy per-region record written before accounts existed. */
export const legacyBrowserAuthorizationKey = (region: QoderRegion) => credentialKey('qoder-worker', region)

/** Which account a manager operation addresses. */
export interface QoderAuthorizationTarget {
  /** Account id naming the credential record. */
  id: string
  /** Public region, which also selects the login origin. */
  region: QoderRegion
  /** Enterprise VPC instance; absent selects the public site. */
  vpcInstance?: string
  /** Read the legacy region record instead of the account record. */
  legacy?: boolean
}

/**
 * Accept either an explicit account target or a bare region.
 *
 * The region form is the historical single-account API: it addresses the legacy
 * per-region record, which is what an upgraded profile still holds.
 */
export type QoderAuthorizationSubject = QoderAuthorizationTarget | QoderRegion

/** Normalize a subject onto an explicit target. */
export function authorizationTargetOf(subject: QoderAuthorizationSubject): QoderAuthorizationTarget {
  if (typeof subject === 'string') return { id: subject, region: subject, legacy: true }
  return subject
}

/** Record key for one target. */
function targetKey(target: QoderAuthorizationTarget): ReturnType<typeof credentialKey> {
  return target.legacy === true ? legacyBrowserAuthorizationKey(target.region) : browserAuthorizationKey(target.id)
}

interface SavedAuthorization {
  version: 1
  method: 'pat' | 'browser' | 'none'
  grant?: QoderBrowserGrant
  expired?: boolean
}
interface Attempt {
  id: string
  phase: QoderLoginPhase
  controller: AbortController
  expiresAt: number
  url?: string
  done?: Promise<void>
  cleanupFailed?: boolean
  failure?: 'storage' | 'connection' | 'authorization'
}
interface VolatileGrant { baseToken: string; grant: QoderBrowserGrant }

function decode(record: CredentialRecord | undefined, region: QoderRegion): SavedAuthorization {
  if (record === undefined) return { version: 1, method: 'pat' }
  const value = record.kind === 'grant' ? record.payload as Partial<SavedAuthorization> | null : null
  if (!value || value.version !== 1 || !['pat', 'browser', 'none'].includes(value.method ?? '')) {
    throw new QoderLlmError('Saved Qoder authorization is invalid. Remove it and sign in again.', 'AUTH')
  }
  if (value.grant) {
    const grant = value.grant
    if (grant.region !== region || typeof grant.id !== 'string' || !grant.id
      || typeof grant.refreshToken !== 'string' || !grant.refreshToken || !Number.isFinite(grant.expiresAt)
      || !grant.credentials || typeof grant.credentials.userID !== 'string' || !grant.credentials.userID
      || typeof grant.credentials.authToken !== 'string' || !grant.credentials.authToken) {
      throw new QoderLlmError('Saved Qoder browser authorization is invalid.', 'AUTH')
    }
    for (const field of ['machineToken', 'machineType', 'machineCode'] as const) {
      const value = grant.credentials[field]
      if (value === undefined) continue
      if (typeof value !== 'string') {
        throw new QoderLlmError('Saved Qoder browser authorization is invalid.', 'AUTH')
      }
      const normalized = value.trim()
      if (normalized.length === 0) delete grant.credentials[field]
      else grant.credentials[field] = normalized
    }
  }
  return value as SavedAuthorization
}
// Optional TypeScript properties may be undefined, but credential records must be JSON values.
const record = (payload: SavedAuthorization): CredentialRecord => ({ kind: 'grant', payload: JSON.parse(JSON.stringify(payload)) })
const pending = (attempt?: Attempt) => attempt !== undefined && ['waiting', 'verifying', 'saving'].includes(attempt.phase)
const cancelled = () => new QoderLlmError('Qoder authorization changed or was cancelled.', 'ABORTED')

export class QoderBrowserAuthorizationManager {
  private readonly credentials: CredentialProvider
  private readonly transport: (target: QoderAuthorizationTarget) => QoderAuthorizationTransport
  private readonly changed: () => void
  private readonly attempts = new Map<string, Attempt>()
  private readonly volatile = new Map<string, VolatileGrant>()
  private readonly invalid = new Set<string>()
  private readonly renewals = new Set<Promise<QoderBrowserGrant>>()
  private readonly lifecycle = new AbortController()
  private activeRegion?: QoderRegion
  private regionGeneration = 0
  private disposed = false

  constructor(options: { credentials: CredentialProvider; region?: QoderRegion; transport(target: QoderAuthorizationTarget): QoderAuthorizationTransport; changed(): void }) {
    this.credentials = options.credentials
    this.transport = options.transport
    this.changed = options.changed
    this.activeRegion = options.region
  }

  activateRegion(region: QoderRegion): void {
    if (this.activeRegion === region) return
    this.activeRegion = region
    this.regionGeneration++
    // Every in-flight attempt belongs to an account, so a region switch cancels
    // the attempts themselves instead of guessing one account per region.
    for (const attempt of this.attempts.values()) attempt.controller.abort()
  }

  private assertRegion(target: QoderAuthorizationTarget, generation: number): void {
    if (this.disposed || this.regionGeneration !== generation
      || (this.activeRegion !== undefined && this.activeRegion !== target.region)) throw cancelled()
  }

  private async resolvePat(target: QoderAuthorizationTarget): Promise<string> {
    return resolveManagedQoderPat(this.credentials, target.legacy === true ? { id: target.id, legacy: true } : { id: target.id })
  }

  private async read(target: QoderAuthorizationTarget): Promise<SavedAuthorization> {
    // Older host assemblies without records retain PAT support, but cannot offer browser login.
    return decode(await this.credentials.readRecord?.(targetKey(target)), target.region)
  }

  async describe(subject: QoderAuthorizationSubject): Promise<QoderAuthorizationView> {
    const target: QoderAuthorizationTarget = authorizationTargetOf(subject)
    const writable = await this.credentials.describeRecord?.(targetKey(target))
    let saved: SavedAuthorization
    try { saved = await this.read(target) } catch (error) {
      if (!(error instanceof QoderLlmError) || error.code !== 'AUTH') throw error
      return { region: target.region, method: 'none', configured: false, writable: writable?.writable ?? false, expired: true }
    }
    const live = this.volatile.get(target.id)
    const grant = live && live.grant.id === saved.grant?.id && live.baseToken === saved.grant?.credentials.authToken ? live.grant : saved.grant
    const attempt = this.attempts.get(target.id)
    const expired = grant !== undefined && (saved.expired === true || this.invalid.has(grant.id)
      || (grant.refreshExpiresAt !== undefined && grant.refreshExpiresAt <= Date.now()))
    return {
      region: target.region, method: saved.method, writable: writable?.writable ?? false,
      configured: saved.method === 'pat' ? Boolean(await this.resolvePat(target))
        : saved.method === 'browser' && grant !== undefined && !expired,
      ...grant ? { profile: { id: grant.credentials.userID, name: grant.credentials.name, email: grant.credentials.email },
        expired: saved.method === 'browser' && expired,
        unsaved: live?.grant === grant } : {},
      ...attempt ? { attempt: { id: attempt.id, phase: attempt.phase, expiresAt: attempt.expiresAt,
        ...attempt.failure ? { failure: attempt.failure } : {},
        ...pending(attempt) ? { url: attempt.url } : {} } } : {},
    }
  }

  async begin(subject: QoderAuthorizationSubject): Promise<QoderAuthorizationView> {
    const target = authorizationTargetOf(subject)
    const generation = this.regionGeneration
    await this.assertWritable(target)
    this.assertRegion(target, generation)
    if (pending(this.attempts.get(target.id))) return this.describe(target)
    const attempt: Attempt = { id: randomUUID(), phase: 'waiting', controller: new AbortController(), expiresAt: Date.now() + 300_000 }
    this.attempts.set(target.id, attempt)
    attempt.done = this.login(target, attempt)
    // begin() creates the URL without waiting for website verification.
    await Promise.resolve()
    return this.describe(target)
  }

  private async login(target: QoderAuthorizationTarget, attempt: Attempt): Promise<void> {
    let previous: CredentialRecord | undefined
    let installed: string | undefined
    try {
      const flow = await this.transport(target).begin(attempt.controller.signal)
      this.assertAttempt(target, attempt)
      attempt.url = flow.url
      attempt.expiresAt = flow.expiresAt
      const grant = await flow.complete()
      this.assertAttempt(target, attempt)
      attempt.phase = 'saving'
      await this.credentials.modifyRecord(targetKey(target), async current => {
        this.assertAttempt(target, attempt)
        previous = current
        installed = grant.id
        return record({ version: 1, method: 'browser', grant })
      })
      this.assertAttempt(target, attempt)
      this.volatile.delete(target.id)
      attempt.phase = 'complete'
      this.changed()
    } catch (error) {
      attempt.failure = attempt.phase === 'saving' ? 'storage'
        : error instanceof QoderLlmError && ['TRANSPORT', 'SERVER', 'TIMEOUT'].includes(error.code) ? 'connection' : 'authorization'
      // Cancellation can race the store commit after its mutation callback returned.
      if (installed && attempt.controller.signal.aborted) {
        await this.credentials.modifyRecord(targetKey(target), async current => {
          if (decode(current, target.region).grant?.id !== installed) return undefined
          return previous ?? record({ version: 1, method: 'pat' })
        }).catch(() => { attempt.cleanupFailed = true })
      }
      attempt.phase = attempt.cleanupFailed ? 'failed' : attempt.controller.signal.aborted ? 'cancelled'
        : error instanceof QoderLlmError && error.code === 'TIMEOUT' && Date.now() >= attempt.expiresAt ? 'timeout' : 'failed'
    } finally {
      attempt.url = undefined
    }
  }

  private assertAttempt(target: QoderAuthorizationTarget, attempt: Attempt): void {
    if (this.disposed || attempt.controller.signal.aborted || this.attempts.get(target.id) !== attempt) throw cancelled()
  }

  async cancel(subject: QoderAuthorizationSubject): Promise<void> {
    const target = authorizationTargetOf(subject)
    const attempt = this.attempts.get(target.id)
    if (!pending(attempt)) return
    attempt!.controller.abort()
    await attempt!.done
    if (attempt!.cleanupFailed) throw new QoderLlmError('Could not restore the previous Qoder authorization after cancellation. Reload account status.', 'INTERNAL')
  }

  async select(subject: QoderAuthorizationSubject, method: 'pat' | 'browser' | 'none'): Promise<QoderAuthorizationView> {
    const target = authorizationTargetOf(subject)
    const generation = this.regionGeneration
    await this.assertWritable(target)
    await this.cancel(target)
    await this.credentials.modifyRecord(targetKey(target), async current => {
      this.assertRegion(target, generation)
      const saved = method === 'none' ? { version: 1 as const, method } : decode(current, target.region)
      if (method === 'browser' && !saved.grant) throw new QoderLlmError('Sign in to Qoder first.', 'MISSING_CREDENTIAL')
      return record(method === 'none' ? { version: 1, method } : { ...saved, method })
    })
    if (method === 'none') this.volatile.delete(target.id)
    this.attempts.delete(target.id)
    this.changed()
    return this.describe(target)
  }

  async lease(subject: QoderAuthorizationSubject, signal?: AbortSignal): Promise<QoderCredentialLease | undefined> {
    const target = authorizationTargetOf(subject)
    if (signal?.aborted || this.disposed) throw cancelled()
    const saved = await this.read(target)
    if (saved.method === 'pat') return undefined
    const grant = saved.grant
    if (saved.method !== 'browser' || !grant) throw new QoderLlmError('Sign in to Qoder or select a Managed Qoder PAT.', 'MISSING_CREDENTIAL')
    if (saved.expired || this.invalid.has(grant.id)) throw new QoderLlmError('Qoder browser authorization expired. Sign in again.', 'AUTH')
    let captured = grant
    return { key: `browser:${grant.id}`, resolve: async (nextSignal, rejectedToken) => {
      // A started operation may finish with its captured token after an account change.
      if (nextSignal?.aborted || this.disposed) throw cancelled()
      const latest = await this.read(target)
      if (latest.method !== 'browser' || latest.grant?.id !== grant.id) {
        if (rejectedToken !== undefined || captured.expiresAt <= Date.now()) throw cancelled()
        return captured.credentials
      }
      const combined = nextSignal ? AbortSignal.any([nextSignal, this.lifecycle.signal]) : this.lifecycle.signal
      const renewal = this.renew(target, grant.id, combined, rejectedToken)
      this.renewals.add(renewal)
      try { captured = await renewal } finally { this.renewals.delete(renewal) }
      if (combined.aborted) throw cancelled()
      return captured.credentials
    } }
  }

  private async renew(target: QoderAuthorizationTarget, id: string, signal?: AbortSignal, rejectedToken?: string): Promise<QoderBrowserGrant> {
    if (this.invalid.has(id)) throw new QoderLlmError('Qoder browser authorization expired. Sign in again.', 'AUTH')
    const snapshot = await this.read(target)
    const fresh = snapshot.method === 'browser' && snapshot.grant?.id === id ? snapshot.grant : undefined
    if (fresh && !snapshot.expired && !this.volatile.has(target.id) && fresh.expiresAt > Date.now() + 300_000
      && rejectedToken !== fresh.credentials.authToken) return fresh
    let rotated: QoderBrowserGrant | undefined
    let baseToken: string | undefined
    try {
      await this.credentials.modifyRecord(targetKey(target), async current => {
        const saved = decode(current, target.region)
        if (this.disposed || signal?.aborted || saved.method !== 'browser' || saved.grant?.id !== id) throw cancelled()
        if (saved.expired) throw new QoderLlmError('Qoder browser authorization expired. Sign in again.', 'AUTH')
        const volatile = this.volatile.get(target.id)
        baseToken = saved.grant.credentials.authToken
        const source = volatile?.grant.id === id && volatile.baseToken === baseToken ? volatile.grant : saved.grant
        // Caller cancellation must not discard a rotation already accepted upstream.
        rotated = await this.transport(target).refresh(source, this.lifecycle.signal, rejectedToken)
        // Once upstream rotated a credential, save it even if its caller just cancelled.
        return rotated === saved.grant ? undefined : record({ ...saved, grant: rotated })
      })
      this.volatile.delete(target.id)
      return rotated!
    } catch (error) {
      if (error instanceof QoderLlmError && error.code === 'AUTH') {
        this.invalid.add(id)
        await this.credentials.modifyRecord(targetKey(target), async current => {
          const saved = decode(current, target.region)
          return saved.grant?.id === id ? record({ ...saved, expired: true }) : undefined
        }).catch(() => {})
      }
      // A successful token rotation must survive a failed disk write in this process.
      if (rotated && baseToken) {
        const saved = await this.read(target)
        if (saved.method === 'browser' && saved.grant?.id === id && saved.grant.credentials.authToken === rotated.credentials.authToken) return saved.grant
        if (saved.method === 'browser' && saved.grant?.id === id && saved.grant.credentials.authToken === baseToken) {
          this.volatile.set(target.id, { baseToken, grant: rotated })
          return rotated
        }
      }
      throw error
    }
  }

  private async assertWritable(target: QoderAuthorizationTarget): Promise<void> {
    const info = await this.credentials.describeRecord?.(targetKey(target))
    if (!info?.writable) throw new QoderLlmError('Qoder authorization storage is read-only or unsupported.', 'INTERNAL')
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.lifecycle.abort()
    for (const attempt of this.attempts.values()) attempt.controller.abort()
    await Promise.all([...this.attempts.values()].map(attempt => attempt.done))
    await Promise.allSettled(this.renewals)
    this.volatile.clear()
    this.invalid.clear()
  }
}
