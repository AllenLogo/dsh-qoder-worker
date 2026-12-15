import type { QoderCatalogStatus } from '../dsh/rpc-channel.ts'
import type { QoderRegion } from '../qoder/region.ts'
import type { QoderRpcCaller } from './rpc-client.ts'
import { createQoderChangeEvents } from './session-tier-events.ts'

type CatalogListener = (status?: QoderCatalogStatus) => void

/**
 * One subscription exists per account and region.
 *
 * Status used to be keyed by region alone, so two accounts in one region shared a
 * single record: the settings page could only ever describe whichever account the
 * host answered for, which is why a healthy account showed another one's failure.
 */
function subscriptionKey(region: QoderRegion, accountId?: string): string {
  return `${accountId ?? ''}|${region}`
}

interface CatalogSubscription {
  region: QoderRegion
  accountId?: string
  listeners: Set<CatalogListener>
  status?: QoderCatalogStatus
  poll?: AbortController
  retry?: ReturnType<typeof setTimeout>
}

function decodeStatus(item: Record<string, unknown>): QoderCatalogStatus | undefined {
  const { region, refreshing, failure, message } = item
  if ((region === 'global' || region === 'china') && typeof refreshing === 'boolean') {
    return {
      region,
      refreshing,
      failure: failure === 'fetch' || failure === 'save' ? failure : undefined,
      ...typeof message === 'string' && message.length > 0 ? { message } : {},
    }
  }
}

export function createCatalogEvents(rpc: QoderRpcCaller, send?: typeof fetch) {
  const events = createQoderChangeEvents('catalogEvents', decodeStatus, send)
  const subscriptions = new Map<string, CatalogSubscription>()
  let unsubscribeStream: (() => void) | undefined

  function publish(subscription: CatalogSubscription, status?: QoderCatalogStatus) {
    if (subscription.status?.refreshing === status?.refreshing && subscription.status?.failure === status?.failure
      && subscription.status?.message === status?.message) return
    subscription.status = status
    for (const listener of subscription.listeners) {
      try { listener(status) } catch { /* Continue notifying mounted settings pages. */ }
    }
  }

  function stopPolling(subscription: CatalogSubscription) {
    subscription.poll?.abort()
    subscription.poll = undefined
    clearTimeout(subscription.retry)
    subscription.retry = undefined
  }

  async function poll(region: QoderRegion, accountId: string | undefined, subscription: CatalogSubscription): Promise<void> {
    if (subscriptions.get(subscriptionKey(region, accountId)) !== subscription || subscription.poll || subscription.retry !== undefined) return
    const controller = new AbortController()
    subscription.poll = controller
    const timeout = setTimeout(() => controller.abort(), 3000)
    try {
      // The account travels with the read: the host answers for the account that was
      // asked about, and its failure message belongs to that account only.
      const result = await rpc.call('catalogStatus', {
        region, ...accountId === undefined ? {} : { accountId },
      }, controller.signal)
      if (!controller.signal.aborted && result.ok && result.value?.region === region
        && typeof result.value.refreshing === 'boolean') publish(subscription, result.value)
    } catch {
      // The next poll or stream reconnect can recover the status.
    } finally {
      clearTimeout(timeout)
      if (subscription.poll === controller) {
        subscription.poll = undefined
        subscription.retry = setTimeout(() => {
          subscription.retry = undefined
          void poll(region, accountId, subscription)
        }, 1000)
      }
    }
  }

  /**
   * The stream is an invalidation hint, never the answer.
   *
   * It carries the host's own view, which is the primary account's; publishing it would
   * put one account's status under another account's heading. Every event therefore
   * triggers a scoped re-read instead.
   */
  function onEvent(): void {
    for (const subscription of subscriptions.values()) {
      // An in-flight read already reports the change; a scheduled one is pulled forward
      // so the next paint reflects the event without waiting out the interval.
      if (subscription.poll !== undefined) continue
      clearTimeout(subscription.retry)
      subscription.retry = undefined
      void poll(subscription.region, subscription.accountId, subscription)
    }
  }

  return {
    subscribe(region: QoderRegion, listener: CatalogListener, accountId?: string) {
      const key = subscriptionKey(region, accountId)
      let subscription = subscriptions.get(key)
      if (!subscription) {
        subscription = { region, ...accountId === undefined ? {} : { accountId }, listeners: new Set() }
        subscriptions.set(key, subscription)
      }
      subscription.listeners.add(listener)
      listener(subscription.status)
      unsubscribeStream ??= events.subscribe(onEvent)
      void poll(region, accountId, subscription)
      return () => {
        if (!subscription.listeners.delete(listener) || subscription.listeners.size) return
        stopPolling(subscription)
        subscriptions.delete(key)
        if (!subscriptions.size) {
          unsubscribeStream?.()
          unsubscribeStream = undefined
        }
      }
    },
    dispose() {
      events.dispose()
      unsubscribeStream = undefined
      for (const subscription of subscriptions.values()) stopPolling(subscription)
      subscriptions.clear()
    },
  }
}
