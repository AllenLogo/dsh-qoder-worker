/**
 * Qoder daily benefit check-in.
 *
 * Upstream serves one `CLAIM_BENEFIT` campaign per day on the Open API. The daily
 * window opens at 10:00 UTC+8 and stays open for 24 hours, so a sweep is classified
 * by the window it actually sees rather than by the local calendar date: a sweep at
 * 09:00 still sees yesterday's window, and claiming then would spend a request on a
 * day that is already settled.
 *
 * Only an account that actually claimed is recorded as settled. "No campaign",
 * "window not open yet", and errors stay retryable, because burning a whole day on
 * one early failure is worse than one redundant request.
 */

import type { QoderCredentials } from './wire/credentials.ts'
import { getQoderClaimCampaignUrl, getQoderCampaignsUrl } from './endpoints.ts'
import type { QoderRegionArg } from '../region.ts'
import type { QoderLogger } from './logging.ts'
import { openApiJsonRequest } from './request.ts'

/** Qoder's client identity for campaign routes. */
const campaignClientType = '10'

/** Longest span still treated as a daily window; longer campaigns are not check-in. */
const dailyWindowMaxMs = 24 * 60 * 60 * 1000

const utc8OffsetMs = 8 * 60 * 60 * 1000

/** `YYYY-MM-DD` for the UTC+8 wall clock, which is the day upstream resets on. */
export function utc8Date(atMs: number): string {
  return new Date(atMs + utc8OffsetMs).toISOString().slice(0, 10)
}

/** Outcome of one account's check-in attempt. */
export type QoderCheckInStatus =
  | 'claimed'
  | 'already-claimed'
  | 'before-window'
  | 'no-campaign'
  | 'error'

export interface QoderCheckInResult {
  status: QoderCheckInStatus
  /** UTC+8 date the attempt belongs to. */
  date: string
  atMs: number
  amount?: number
  campaignKey?: string
  message?: string
}

interface Campaign {
  campaignId?: unknown
  campaignKey?: unknown
  actionType?: unknown
  startAt?: unknown
  endAt?: unknown
  claimStatus?: unknown
  benefit?: { amount?: unknown } | null
}

interface CampaignsResponse {
  campaigns?: unknown
}

interface ClaimResponse {
  status?: unknown
  replayed?: unknown
  benefit?: { amount?: unknown } | null
}

/**
 * Attribute a served campaign to a UTC+8 day.
 *
 * `open` is today's window, `earlier` is a previous day still being served (claiming
 * it would settle a day that already passed), `not-open` is a future window, and
 * `unknown` is a campaign whose span is not a daily window at all.
 */
function classifyWindow(
  campaign: Campaign,
  nowMs: number,
): { kind: 'open' | 'earlier' | 'not-open' | 'unknown'; date?: string } {
  const startAt = typeof campaign.startAt === 'number' && Number.isFinite(campaign.startAt) ? campaign.startAt : undefined
  if (startAt === undefined || startAt <= 0) return { kind: 'unknown' }
  const endAt = typeof campaign.endAt === 'number' && Number.isFinite(campaign.endAt) ? campaign.endAt : undefined
  if (endAt !== undefined) {
    const spanMs = (endAt - startAt) * 1000
    if (spanMs <= 0 || spanMs > dailyWindowMaxMs) return { kind: 'unknown' }
  }
  const startMs = startAt * 1000
  if (startMs > nowMs) return { kind: 'not-open' }
  const date = utc8Date(startMs)
  return date === utc8Date(nowMs) ? { kind: 'open', date } : { kind: 'earlier', date }
}

export interface QoderCheckInOptions {
  fetch: typeof fetch
  region: QoderRegionArg
  logger?: QoderLogger
  timeoutMs?: number
}

/** Daily benefit check-in for one deployment. */
export class QoderCheckInClient {
  private readonly options: QoderCheckInOptions

  constructor(options: QoderCheckInOptions) {
    this.options = options
  }

  /** Read the campaigns currently served to this subscriber. */
  private async campaigns(token: string, signal?: AbortSignal): Promise<Campaign[]> {
    const url = getQoderCampaignsUrl(this.options.region)
    const data = await openApiJsonRequest<CampaignsResponse>(this.options.fetch, {
      url,
      token,
      headers: { origin: new URL(url).origin, 'cosy-clienttype': campaignClientType },
      signal,
      ...this.options.timeoutMs === undefined ? {} : { timeoutMs: this.options.timeoutMs },
      logger: this.options.logger,
      operation: 'Campaigns',
    })
    return Array.isArray(data?.campaigns) ? data.campaigns as Campaign[] : []
  }

  /** Claim one campaign. */
  private async claim(token: string, campaignId: string, signal?: AbortSignal): Promise<ClaimResponse> {
    const url = getQoderClaimCampaignUrl(this.options.region, campaignId)
    return await openApiJsonRequest<ClaimResponse>(this.options.fetch, {
      url,
      method: 'POST',
      token,
      headers: { origin: new URL(url).origin, 'cosy-clienttype': campaignClientType },
      signal,
      ...this.options.timeoutMs === undefined ? {} : { timeoutMs: this.options.timeoutMs },
      logger: this.options.logger,
      operation: 'ClaimCampaign',
    })
  }

  /**
   * Attempt today's check-in.
   *
   * The caller supplies the resolved credential rather than a PAT: the job token is
   * what authorizes the campaign route, and exchanging here would duplicate the
   * transport's cache and cancellation rules.
   */
  async checkIn(credentials: QoderCredentials, signal?: AbortSignal): Promise<QoderCheckInResult> {
    const nowMs = Date.now()
    const today = utc8Date(nowMs)
    const token = credentials.authToken
    const base = { date: today, atMs: nowMs }
    try {
      const campaigns = await this.campaigns(token, signal)
      const benefit = campaigns.find(campaign => campaign.actionType === 'CLAIM_BENEFIT')
      if (benefit === undefined) {
        return { ...base, status: 'no-campaign', message: 'No claimable benefit campaign is served today' }
      }
      const campaignKey = typeof benefit.campaignKey === 'string' ? benefit.campaignKey : undefined
      const window = classifyWindow(benefit, nowMs)
      if (window.kind === 'not-open' || window.kind === 'earlier') {
        return {
          ...base,
          status: 'before-window',
          ...campaignKey === undefined ? {} : { campaignKey },
          message: window.kind === 'not-open'
            ? "Today's benefit window has not opened yet"
            : `Upstream is still serving the benefit window of ${window.date}`,
        }
      }
      const amount = typeof benefit.benefit?.amount === 'number' ? benefit.benefit.amount : undefined
      if (benefit.claimStatus === 'CLAIMED') {
        return {
          ...base,
          status: 'already-claimed',
          ...campaignKey === undefined ? {} : { campaignKey },
          ...amount === undefined ? {} : { amount },
          message: 'Already claimed today',
        }
      }
      const campaignId = typeof benefit.campaignId === 'string' ? benefit.campaignId : undefined
      if (campaignId === undefined) {
        return { ...base, status: 'error', message: 'Benefit campaign carries no campaign id' }
      }
      const claimed = await this.claim(token, campaignId, signal)
      if (claimed?.status !== 'CLAIMED') {
        return {
          ...base,
          status: 'error',
          ...campaignKey === undefined ? {} : { campaignKey },
          message: `Claim returned status ${String(claimed?.status ?? 'unknown')}`,
        }
      }
      const claimedAmount = typeof claimed.benefit?.amount === 'number' ? claimed.benefit.amount : amount
      const replayed = claimed.replayed === true
      return {
        ...base,
        status: replayed ? 'already-claimed' : 'claimed',
        ...campaignKey === undefined ? {} : { campaignKey },
        ...claimedAmount === undefined ? {} : { amount: claimedAmount },
        message: replayed ? 'Already claimed today' : `Claimed ${String(claimedAmount ?? '')} credits`,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.options.logger?.error?.(`[Qoder CheckIn] Check-in failed: ${message}`)
      return { ...base, status: 'error', message }
    }
  }
}
