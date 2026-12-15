/** Own the transport configuration shared by every account. */

import type { Config } from './config.ts'
import { defaultModelQueueMaxWaitMs } from '../qoder/queue.ts'
import type { QoderEndpointScope, QoderRegion } from '../qoder/region.ts'
import { defaultRequestCompression, defaultRequestCompressionMinChars, defaultRequestCompressionLevel, defaultResponseHeaderTimeoutMs, defaultStreamIdleTimeoutMs, type QoderModelTransport } from '../qoder/transport/index.ts'

/** Transport knobs that are not deployment-specific. */
export interface QoderSharedTransportConfig {
  streamIdleTimeoutMs: number
  responseHeaderTimeoutMs: number
  modelQueueMaxWaitMs: number
  preserveThinking: boolean
  replaceSystemPrompt: boolean
  requestCompression: boolean
  requestCompressionMinChars: number
  requestCompressionLevel: number
  modelTransport: QoderModelTransport
}

/** One deployment plus those shared knobs. */
export interface QoderRuntimeConfig extends QoderSharedTransportConfig {
  region: QoderRegion
  /** Enterprise VPC instance; absent selects the public site. */
  vpcInstance?: string
}

/** Extract the knobs every account shares. */
export function sharedTransportConfig(value: Config): QoderSharedTransportConfig {
  return {
    streamIdleTimeoutMs: value.streamIdleTimeoutMs ?? defaultStreamIdleTimeoutMs,
    responseHeaderTimeoutMs: value.responseHeaderTimeoutMs ?? defaultResponseHeaderTimeoutMs,
    modelQueueMaxWaitMs: value.modelQueueMaxWaitMs ?? defaultModelQueueMaxWaitMs,
    preserveThinking: value.preserveThinking ?? true,
    replaceSystemPrompt: value.replaceSystemPrompt ?? true,
    requestCompression: value.requestCompression ?? defaultRequestCompression,
    requestCompressionMinChars: value.requestCompressionMinChars ?? defaultRequestCompressionMinChars,
    requestCompressionLevel: value.requestCompressionLevel ?? defaultRequestCompressionLevel,
    modelTransport: value.modelTransport ?? 'legacy',
  }
}

/** Bind the shared knobs to one deployment. */
export function runtimeConfigFor(shared: QoderSharedTransportConfig, scope: QoderEndpointScope): QoderRuntimeConfig {
  return {
    ...shared,
    region: scope.region,
    ...scope.vpcInstance === undefined ? {} : { vpcInstance: scope.vpcInstance },
  }
}

/** Legacy single-deployment view, kept for callers that still pass a whole Config. */
export function transportConfig(value: Config): QoderRuntimeConfig {
  return {
    region: value.region ?? 'global',
    ...value.vpcInstance === undefined || value.vpcInstance.trim().length === 0 ? {} : { vpcInstance: value.vpcInstance },
    ...sharedTransportConfig(value),
  }
}

/** Deployment description for a runtime config. */
export function scopeOfRuntime(config: QoderRuntimeConfig): QoderEndpointScope {
  return {
    region: config.region,
    ...config.vpcInstance === undefined ? {} : { vpcInstance: config.vpcInstance },
  }
}

/**
 * Shared-config runtime over the historical single-deployment layout.
 *
 * Retained for callers that drive one transport from a whole Config, and exercised
 * by the regression suite: a changed field must rebuild the transport atomically,
 * while a failed construction must leave the previous snapshot in place.
 */
export class QoderTransportRuntime<T = unknown> {
  private snapshot: { config: QoderRuntimeConfig; transport: T }
  private readonly create: (config: QoderRuntimeConfig) => T

  constructor(value: Partial<Config>, create: (config: QoderRuntimeConfig) => T) {
    // Assign explicitly: the test runner strips types, which forbids parameter properties.
    this.create = create
    const config = Object.freeze(transportConfig(value as Config))
    this.snapshot = { config, transport: this.create(config) }
  }

  get config(): Readonly<QoderRuntimeConfig> {
    return this.snapshot.config
  }

  get transport(): T {
    return this.snapshot.transport
  }

  /** Replace the transport when any transport field changed, or when forced. */
  update(value: Partial<Config>, force = false): boolean {
    const config = Object.freeze(transportConfig(value as Config))
    if (!force && (Object.keys(config) as Array<keyof QoderRuntimeConfig>).every(key => config[key] === this.config[key])) return false
    // Construct before publishing, so a failed construction keeps the old snapshot.
    const transport = this.create(config)
    this.snapshot = { config, transport }
    return true
  }
}
