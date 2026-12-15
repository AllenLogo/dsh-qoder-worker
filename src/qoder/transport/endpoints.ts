/** Qoder transport endpoints for Global, China, and China enterprise VPC deployments. */

import { regionOf, type QoderEndpointScope, type QoderRegion, type QoderRegionArg } from '../region.ts'

export type { QoderEndpointScope, QoderRegion, QoderRegionArg } from '../region.ts'

export interface QoderRegionEndpoints {
  baseUrl: string
  openApiUrl: string
  /** Center service that owns durable image objects for multimodal input. */
  centerUrl: string
  /** Browser login page origin that starts the device-authorization flow. */
  loginOrigin: string
  /** model-server HTTP endpoint used by the optional `http` model transport. */
  modelServerUrl: string
}

export const qoderRegionEndpoints: Record<QoderRegion, QoderRegionEndpoints> = {
  global: {
    baseUrl: 'https://api3.qoder.sh/',
    openApiUrl: 'https://openapi.qoder.sh',
    centerUrl: 'https://center.qoder.sh',
    loginOrigin: 'https://qoder.com',
    modelServerUrl: 'https://api2-v2.qoder.sh/model/v1/chat/completions',
  },
  china: {
    baseUrl: 'https://gateway.qoder.com.cn/',
    openApiUrl: 'https://openapi.qoder.com.cn',
    centerUrl: 'https://gateway.qoder.com.cn',
    loginOrigin: 'https://qoder.cn',
    modelServerUrl: 'https://gateway.qoder.com.cn/model/v1/chat/completions',
  },
}

/** Suffix of every Qoder enterprise VPC host. */
export const qoderVpcDomain = 'vpc.qoder.com.cn'

/**
 * Normalize a tenant name or URL onto the bare instance name.
 *
 * Accepts `acme`, `ACME`, `https://acme.vpc.qoder.com.cn`, or one of the
 * derived `-gateway` / `-openapi` hosts. Anything that is not a single DNS-safe
 * label resolves to `undefined`, so a typo falls back to the public site instead of
 * sending credentials to a host the user did not name.
 */
export function parseQoderVpcInstance(value: string | undefined): string | undefined {
  const normalized = value?.trim().toLowerCase()
  if (!normalized) return undefined
  let candidate = normalized
  try {
    candidate = new URL(normalized.includes('://') ? normalized : `https://${normalized}`).hostname
  } catch {
    return undefined
  }
  const suffix = `.${qoderVpcDomain}`
  if (candidate.endsWith(suffix)) {
    candidate = candidate.slice(0, -suffix.length)
    if (candidate.endsWith('-gateway')) candidate = candidate.slice(0, -'-gateway'.length)
    else if (candidate.endsWith('-openapi')) candidate = candidate.slice(0, -'-openapi'.length)
  } else if (candidate.includes('.')) {
    // A foreign domain is not a Qoder VPC instance.
    return undefined
  }
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(candidate) ? candidate : undefined
}

/**
 * Endpoint set for one account.
 *
 * Enterprise VPC is a China-only product, so a `vpcInstance` is honoured only for
 * `china`; a `global` account keeps its public endpoints rather than silently
 * sending international traffic to a tenant host.
 */
export function resolveQoderEndpoints(
  scope: QoderRegionArg = 'global',
): QoderRegionEndpoints {
  const region = regionOf(scope)
  const publicEndpoints = qoderRegionEndpoints[region] ?? qoderRegionEndpoints.global
  const instance = typeof scope === 'string' ? undefined : parseQoderVpcInstance(scope.vpcInstance)
  if (instance === undefined || region !== 'china') return publicEndpoints
  const host = `${instance}`.toLowerCase()
  return {
    baseUrl: `https://${host}-gateway.${qoderVpcDomain}/`,
    openApiUrl: `https://${host}-openapi.${qoderVpcDomain}`,
    centerUrl: `https://${host}-gateway.${qoderVpcDomain}`,
    // The tenant dashboard host, not an API host: it only serves the login page.
    loginOrigin: `https://${host}.${qoderVpcDomain}`,
    // Enterprise VPC exposes no model-server route, so the `http` model transport
    // must stay off for these accounts; `legacy` (the default) uses `baseUrl`.
    modelServerUrl: `https://${host}-gateway.${qoderVpcDomain}/model/v1/chat/completions`,
  }
}

/**
 * Anything an endpoint accessor accepts: a bare region (public site), an account
 * scope, or an already-resolved endpoint set.
 */
export type QoderEndpointArg = QoderRegionArg | QoderRegionEndpoints

/** Resolve an endpoint argument, passing an already-resolved set through unchanged. */
export function endpointsOf(arg: QoderEndpointArg | undefined): QoderRegionEndpoints {
  if (arg === undefined) return qoderRegionEndpoints.global
  if (typeof arg === 'string') return resolveQoderEndpoints(arg)
  if ('baseUrl' in arg) return arg
  return resolveQoderEndpoints(arg)
}

/**
 * Whether an endpoint set points at an enterprise VPC tenant.
 *
 * VPC gateways reject zstd-compressed bodies and expose no model-server route, so
 * this decides both the compression fallback and the model transport.
 */
export function isQoderVpcEndpoints(endpoints: QoderRegionEndpoints): boolean {
  try {
    const host = new URL(endpoints.baseUrl).hostname.toLowerCase()
    return host === qoderVpcDomain || host.endsWith(`.${qoderVpcDomain}`)
  } catch {
    return false
  }
}

export function getQoderEndpoints(arg?: QoderEndpointArg): QoderRegionEndpoints {
  return endpointsOf(arg)
}

/** Signed path of the center image upload route; it never carries an `/algo` prefix. */
export const qoderImageUploadPath = '/api/v2/image/upload'

export function getQoderChatUrl(arg: QoderEndpointArg = 'global'): string {
  const { baseUrl } = endpointsOf(arg)
  return `${baseUrl}algo/api/v2/service/pro/sse/agent_chat_generation?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1`
}

export function getQoderQueueStatusUrl(arg: QoderEndpointArg, params: {
  requestSetId: string
  modelKey: string
  queueType?: string
}): string {
  const query = new URLSearchParams({ requestSetId: params.requestSetId, modelKey: params.modelKey })
  if (params.queueType) query.set('queueType', params.queueType)
  return `${endpointsOf(arg).baseUrl}algo/api/v2/service/ask/queue/status?${query}`
}

export function getQoderQueueFinishUrl(arg: QoderEndpointArg): string {
  return `${endpointsOf(arg).baseUrl}algo/api/v2/service/ask/finish?Encode=1`
}

export function getQoderBusinessFinishUrl(arg: QoderEndpointArg): string {
  return `${endpointsOf(arg).baseUrl}algo/api/v2/service/business/finish?Encode=1`
}

/**  model-server HTTP endpoint. */
export function getQoderModelServerUrl(arg: QoderEndpointArg = 'global'): string {
  return endpointsOf(arg).modelServerUrl
}

/** Browser login page origin that starts the device-authorization flow. */
export function getQoderLoginOrigin(arg: QoderEndpointArg = 'global'): string {
  return endpointsOf(arg).loginOrigin
}

export function getQoderModelListUrl(
  arg: QoderEndpointArg = 'global',
  options?: { outerProviders?: readonly string[] },
): string {
  const { baseUrl } = endpointsOf(arg)
  const providers = (options?.outerProviders ?? [])
    .map(provider => provider.trim())
    .filter(provider => provider.length > 0)
  const base = `${baseUrl}algo/api/v2/model/list?Encode=1`
  return providers.length > 0 ? `${base}&outerProviders=${encodeURIComponent(providers.join(','))}` : base
}

export function getQoderImageUploadUrl(arg: QoderEndpointArg = 'global', requestId?: string): string {
  const { centerUrl } = endpointsOf(arg)
  // qodercli's WASM prepareRequest adds /algo to the HTTP URL, but not the signature path.
  const base = `${centerUrl.replace(/\/+$/u, '')}/algo${qoderImageUploadPath}`
  return requestId === undefined ? base : `${base}?request_id=${encodeURIComponent(requestId)}`
}

export function getQoderExchangeUrl(arg: QoderEndpointArg = 'global'): string {
  const { openApiUrl } = endpointsOf(arg)
  return `${openApiUrl}/api/v1/jobToken/exchange`
}

export function getQoderUserInfoUrl(arg: QoderEndpointArg = 'global'): string {
  const { openApiUrl } = endpointsOf(arg)
  return `${openApiUrl}/api/v1/userinfo`
}

export function getQoderUsageUrl(arg: QoderEndpointArg = 'global'): string {
  const { openApiUrl } = endpointsOf(arg)
  return `${openApiUrl}/api/v2/quota/usage`
}

export function getQoderUserPlanUrl(arg: QoderEndpointArg = 'global'): string {
  const { openApiUrl } = endpointsOf(arg)
  return `${openApiUrl}/api/v2/user/plan`
}

export function getQoderUserStatusUrl(arg: QoderEndpointArg = 'global'): string {
  const { openApiUrl } = endpointsOf(arg)
  return `${openApiUrl}/api/v3/user/status`
}

/** Daily benefit campaigns served to one subscriber. */
export function getQoderCampaignsUrl(arg: QoderEndpointArg = 'global'): string {
  const { openApiUrl } = endpointsOf(arg)
  return `${openApiUrl}/sash/api/v1/me/campaigns`
}

/** Claim one daily benefit campaign. */
export function getQoderClaimCampaignUrl(arg: QoderEndpointArg, campaignId: string): string {
  const { openApiUrl } = endpointsOf(arg)
  return `${openApiUrl}/sash/api/v1/me/campaigns/${encodeURIComponent(campaignId)}/claim`
}

/** Path of the center web search route. */
export const qoderWebSearchPath = '/api/v1/webSearch/oneSearch'

export function getQoderWebSearchUrl(arg: QoderEndpointArg = 'global'): string {
  const { centerUrl } = endpointsOf(arg)
  return `${centerUrl.replace(/\/+$/u, '')}/algo${qoderWebSearchPath}?Encode=1`
}
