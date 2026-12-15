/**
 * Daily check-in scheduling for every configured account.
 *
 * One timer per account, because two accounts can be configured with different
 * check-in moments and because an enterprise tenant has no daily campaign at all —
 * attempting one there would spend a request every day to learn nothing.
 *
 * A sweep is idempotent: the persisted state remembers which accounts already
 * claimed which UTC+8 day, so a restart, a re-arm, or a manual run never claims
 * twice. Only an actual claim settles a day; every other outcome stays retryable.
 */

import type { QoderCheckInResult } from '../qoder/transport/checkin.ts'
import { utc8Date } from '../qoder/transport/checkin.ts'
import type { QoderLogger } from '../qoder/transport/logging.ts'

/** Default check-in moment: 10:00 UTC+8, when upstream flips the daily window. */
export const defaultCheckInMinuteOfDay = 600

/** A moment earlier than this cannot work: the window never opens before 10:00. */
export const minCheckInMinuteOfDay = 600

/** Delay added after the configured minute so the request lands after the flip. */
const windowSettleMs = 5_000

/** How many finished attempts one account keeps for display. */
const maxLogEntries = 30

/** One account this scheduler serves. */
export interface QoderCheckInTarget {
  /** Account id, used as the state key. */
  id: string
  /** Selector label, for the log. */
  label: string
  /** Whether this account should claim automatically. */
  enabled(): boolean
  /** Minutes past midnight UTC+8. */
  minuteOfDay(): number
  /** Claim through this account's own transport, which owns its credentials. */
  checkIn(signal?: AbortSignal): Promise<QoderCheckInResult | undefined>
  /** Whether this account has a daily campaign at all. */
  eligible(): boolean
}

/** Persisted outcome of one attempt, for the card's log. */
export interface QoderCheckInLogEntry {
  id: string
  accountId: string
  label: string
  date: string
  atMs: number
  status: QoderCheckInResult['status']
  amount?: number
  message?: string
}

export interface QoderCheckInState {
  version: 1
  /** `<accountId>/<utc8 date>` of every day actually claimed. */
  settled: Record<string, { amount?: number; atMs: number }>
  logs: QoderCheckInLogEntry[]
}

/** Sink for the persisted state; the host owns the file. */
export interface QoderCheckInStore {
  read(): QoderCheckInState
  write(state: QoderCheckInState): void
}

/** In-memory store, used when the host offers no writable location. */
export class MemoryCheckInStore implements QoderCheckInStore {
  private state: QoderCheckInState = emptyState()

  read(): QoderCheckInState {
    return this.state
  }

  write(state: QoderCheckInState): void {
    this.state = state
  }
}

function emptyState(): QoderCheckInState {
  return { version: 1, settled: {}, logs: [] }
}

/** Clamp a configured moment onto one the upstream window can actually honour. */
export function normalizeCheckInMinute(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return defaultCheckInMinuteOfDay
  const whole = Math.trunc(value)
  if (whole < 0 || whole > 1439) return defaultCheckInMinuteOfDay
  return Math.max(minCheckInMinuteOfDay, whole)
}

/**
 * Milliseconds until the next occurrence of `minuteOfDay` on the UTC+8 wall clock.
 *
 * Computed in UTC+8 rather than the host zone: the window is defined in UTC+8, and a
 * host in another zone would otherwise fire at the wrong moment.
 */
export function msUntilCheckIn(minuteOfDay: number, nowMs = Date.now()): number {
  const minute = normalizeCheckInMinute(minuteOfDay)
  const shifted = new Date(nowMs + 8 * 60 * 60 * 1000)
  const target = new Date(shifted.getTime())
  target.setUTCHours(Math.floor(minute / 60), minute % 60, 5, 0)
  let diff = target.getTime() - shifted.getTime()
  if (diff <= 0) {
    target.setUTCDate(target.getUTCDate() + 1)
    diff = target.getTime() - shifted.getTime()
  }
  return diff
}

/** Whether today's configured moment has already passed on the UTC+8 clock. */
export function isPastCheckInMoment(minuteOfDay: number, nowMs = Date.now()): boolean {
  const minute = normalizeCheckInMinute(minuteOfDay)
  const shifted = new Date(nowMs + 8 * 60 * 60 * 1000)
  return shifted.getUTCHours() * 60 + shifted.getUTCMinutes() >= minute
}

export interface QoderCheckInSchedulerOptions {
  targets(): readonly QoderCheckInTarget[]
  /** Global switch; an account is only swept when this and its own switch are on. */
  enabled(): boolean
  store: QoderCheckInStore
  onChange?(): void
  logger?: QoderLogger
  now?(): number
}

/** Schedules, catches up, and records check-ins for every account. */
export class QoderCheckInScheduler {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly inFlight = new Map<string, Promise<void>>()
  private readonly nextRuns = new Map<string, number>()
  private readonly options: QoderCheckInSchedulerOptions
  private disposed = false

  constructor(options: QoderCheckInSchedulerOptions) {
    this.options = options
  }

  /** Start: run the missed-day catch-up, then arm every account's timer. */
  start(): void {
    if (this.disposed) return
    void this.sweep(true)
    this.rearm()
  }

  /**
   * Re-run the catch-up once settings are readable.
   *
   * `start()` runs before the settings section hands over its stored values, so the
   * first sweep may see every switch off. The sweep is idempotent, so re-running it
   * costs one upstream read per qualifying account at worst.
   */
  catchUp(): void {
    if (this.disposed) return
    void this.sweep(true)
    this.rearm()
  }

  dispose(): void {
    this.disposed = true
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    this.nextRuns.clear()
  }

  /** When each account's timer is next due, for the card to display. */
  nextRunAt(accountId: string): number | undefined {
    return this.nextRuns.get(accountId)
  }

  /**
   * (Re)place every account's timer.
   *
   * Timers are placed for every account, including disabled ones: whether work is
   * due is decided inside the sweep, so a switch flipped on later does not need a
   * separate re-arm path.
   */
  rearm(): void {
    if (this.disposed) return
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    this.nextRuns.clear()
    const nowMs = this.options.now?.() ?? Date.now()
    for (const target of this.options.targets()) {
      if (!target.eligible()) continue
      const delay = msUntilCheckIn(target.minuteOfDay(), nowMs)
      this.nextRuns.set(target.id, nowMs + delay)
      const timer = setTimeout(() => {
        this.timers.delete(target.id)
        void this.sweep(false, target.id).finally(() => this.rearm())
      }, delay)
      // A pending check-in must not keep the process alive.
      timer.unref?.()
      this.timers.set(target.id, timer)
    }
  }

  /**
   * Claim for every eligible account, or just one.
   *
   * `catchUp` relaxes the "is it time yet" question: after a restart the moment for
   * today may already have passed, and the user still wants today's credits.
   */
  async sweep(catchUp: boolean, only?: string): Promise<void> {
    if (this.disposed || (!catchUp && !this.options.enabled())) return
    for (const target of this.options.targets()) {
      if (only !== undefined && target.id !== only) continue
      if (!target.eligible()) continue
      if (!this.options.enabled()) continue
      if (!target.enabled()) continue
      if (!catchUp && !isPastCheckInMoment(target.minuteOfDay(), this.options.now?.() ?? Date.now())) continue
      const running = this.inFlight.get(target.id)
      if (running !== undefined) {
        await running
        continue
      }
      const run = this.runOne(target).finally(() => this.inFlight.delete(target.id))
      this.inFlight.set(target.id, run)
      await run
    }
  }

  /** Run one account's claim now, ignoring whether today already looks settled. */
  async runNow(accountId: string): Promise<QoderCheckInLogEntry | undefined> {
    const target = this.options.targets().find(entry => entry.id === accountId)
    if (target === undefined || !target.eligible()) return undefined
    await this.runOne(target)
    return this.options.store.read().logs.find(entry => entry.accountId === accountId)
  }

  /** Skip a day that is already settled, then attempt and record one claim. */
  private async runOne(target: QoderCheckInTarget): Promise<void> {
    const nowMs = this.options.now?.() ?? Date.now()
    const today = utc8Date(nowMs)
    const state = this.options.store.read()
    const key = `${target.id}/${today}`
    if (state.settled[key] !== undefined) return

    let result: QoderCheckInResult
    try {
      const claimed = await target.checkIn()
      result = claimed ?? { status: 'no-campaign', date: today, atMs: nowMs, message: 'This deployment serves no daily campaign' }
    } catch (error) {
      result = {
        status: 'error',
        date: today,
        atMs: nowMs,
        message: error instanceof Error ? error.message : String(error),
      }
    }

    const next: QoderCheckInState = {
      version: 1,
      settled: { ...state.settled },
      logs: [
        {
          id: `${key}-${result.atMs}`,
          accountId: target.id,
          label: target.label,
          date: result.date,
          atMs: result.atMs,
          status: result.status,
          ...result.amount === undefined ? {} : { amount: result.amount },
          ...result.message === undefined ? {} : { message: result.message },
        },
        ...state.logs.filter(entry => entry.id !== `${key}-${result.atMs}`),
      ].slice(0, maxLogEntries),
    }
    // Only a real claim settles the day; everything else stays retryable.
    if (result.status === 'claimed' || result.status === 'already-claimed') {
      next.settled[key] = { atMs: result.atMs, ...result.amount === undefined ? {} : { amount: result.amount } }
    }
    this.options.store.write(next)
    this.options.onChange?.()
    if (result.status === 'error') {
      this.options.logger?.warn?.(`[Qoder CheckIn] ${target.label}: ${result.message ?? 'failed'}`)
    }
  }
}
