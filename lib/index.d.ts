import z from "@deepseek-ai/schemastery";
import { GenerateOptions, StreamChunk } from "@deepseek-ai/dsh-llm";
import { WebSearchProvider, WebSearchRequest, WebSearchResult } from "@deepseek-ai/dsh-web";
import { Context } from "@deepseek-ai/cordis";

//#region src/qoder/catalog.d.ts
/** Browser-safe Qoder model catalog types and built-in fallback entries. */
interface QoderCatalogModel {
  id: string;
  name: string;
  description?: string;
  /** Absent means enabled, including for catalogs saved before enablement was persisted. */
  enabled?: boolean;
  missingFromCatalog?: boolean;
  /** Effective DSH input budget, which may be smaller than the provider default tier. */
  contextWindow?: number;
  /** Largest known capacity, independent of the effective input budget. */
  maxContextWindow?: number;
  /**
   * Provider-owned key of the context tier the subscriber selected. Absent means
   * the provider default tier decides the effective input budget.
   */
  contextTier?: string;
  maxTokens?: number;
  source?: string;
  isReasoning?: boolean;
  supportsEffort?: boolean;
  reasoningEfforts?: Array<{
    id: string;
    name: string;
    description?: string;
  }>;
  defaultReasoningEffort?: string;
  priceFactor?: number;
  originalPriceFactor?: number;
  isFree?: boolean;
  contextOptions?: Record<string, {
    tokenCount?: number;
    isDefault?: boolean;
  }>;
  supportsImages?: boolean;
  /**
   * Operator's manual image-input choice, which outranks {@link supportsImages}.
   *
   * The discovered flag is advisory — the same model can accept images on one
   * tenant and not another — so an explicit choice is stored beside it rather than
   * overwriting it, and rediscovery leaves the choice untouched.
   */
  imageCapability?: 'auto' | 'yes' | 'no';
}
//#endregion
//#region src/qoder/region.d.ts
/** Qoder upstream deployment selected for one immutable transport instance. */
type QoderRegion = 'global' | 'china';
//#endregion
//#region src/qoder/turn.d.ts
/** Immutable host turn handle. Reuse the same object for every request of a turn.
 * The host owns its lifetime; in-flight requests retain it after the turn ends.
 */
interface QoderHostRun {
  readonly id: string;
  /** Reject dispatch after provider unload starts, even for a previously captured run. */
  readonly assertDispatchAllowed?: () => void;
  /** Register transport-owned finalization, including work prepared after the boundary closed. */
  readonly onEnd?: (finish: (end: QoderRunEnd) => Promise<void>) => void;
}
/** Terminal or abandonment state of the host turn, independent of model-step completion. */
interface QoderRunEnd {
  readonly stage: 'complete' | 'abort' | 'error';
  readonly endedAt: number;
}
//#endregion
//#region src/qoder/images.d.ts
interface QoderImageSearchRequest {
  query: string;
  count?: number;
}
interface QoderImageSearchItem {
  title?: string;
  imageUrl?: string;
  thumbnailUrl?: string;
  sourceUrl?: string;
  hostname?: string;
  width?: number;
  height?: number;
}
interface QoderImageSearchResult {
  results: QoderImageSearchItem[];
  requestId: string;
}
interface QoderImageGenerationRequest {
  prompt: string;
  size?: string;
  sessionId?: string;
  hostRun?: QoderHostRun;
}
interface QoderImageGenerationResult {
  bytes: Uint8Array;
  mediaType: string;
  requestId: string;
  imageUrl: string;
}
//#endregion
//#region src/qoder/account.d.ts
/** Browser-safe Qoder subscriber account and quota types. */
interface QoderSubscriberProfile {
  id: string;
  name: string;
  email: string;
}
interface QoderQuota {
  total?: number;
  used?: number;
  remaining?: number;
  percentage?: number;
  unit: string;
  available?: boolean;
}
/**
 * Provider copy carried verbatim across the host/client seam.
 *
 * The host has no browser language, so it never picks one: the language map
 * travels intact and the client resolves it against the active UI locale.
 */
interface QoderLocalizedText {
  /** Language tag (e.g. 'zh-CN', 'en-US') to copy. */
  values: Readonly<Record<string, string>>;
  /** Provider copy that carries no language tag; empty when absent. */
  fallback: string;
}
/** One dedicated (entitlement-scoped) resource package carved out of the plan. */
interface QoderResourcePackage extends QoderQuota {
  id?: string;
  title?: QoderLocalizedText;
  description?: QoderLocalizedText;
  /** Package expiry, distinct from the usage-level subscription expiry. */
  expiresAt?: string;
  status?: string;
  modelFamilies?: string[];
  modelKeys?: string[];
}
interface QoderQuotaUsage {
  userQuota?: QoderQuota;
  orgResourcePackage?: QoderQuota;
  /**
   * Credit pool the plan holds separately from its own subscription quota.
   * A plan whose subscription quota is zero reports its whole balance here,
   * so a card that ignores this bucket shows no quota at all.
   */
  addOnQuota?: QoderQuota;
  dedicatedResourcePackages?: QoderResourcePackage[];
  totalUsagePercentage?: number;
  isQuotaExceeded?: boolean;
  expiresAt?: string;
  /** Original quota response, including resource package metadata. */
  raw?: unknown;
}
interface QoderSubscriberOrganization {
  orgId: string;
  orgName: string;
  roleName?: string;
  isSuspended?: boolean;
  canManageSubscriptions?: boolean;
  resourcePackageFeatureEnabled?: boolean;
}
interface QoderSubscriberFeatureAllowed {
  quest?: boolean;
  wiki?: boolean;
  codeReview?: boolean;
}
interface QoderSubscriberPlan {
  userType: string;
  planTierName: string;
  planTier?: string;
  isPersonalVersion: boolean;
  isHighestTier?: boolean;
  isRenewed?: boolean;
  startDate?: string;
  endDate?: string;
  organization?: QoderSubscriberOrganization;
  featureAllowed?: QoderSubscriberFeatureAllowed;
  raw?: unknown;
}
interface QoderSubscriberStatus {
  allowByok: number;
  teamAllowByok?: number;
  isPrivacyPolicyModifiable?: boolean;
  raw?: unknown;
}
interface QoderAccountInfo {
  profile: QoderSubscriberProfile;
  usage?: QoderQuotaUsage;
  plan?: QoderSubscriberPlan;
  status?: QoderSubscriberStatus;
  updatedAt: string;
}
//#endregion
//#region src/qoder/transport/wire/credentials.d.ts
/** Subscriber credential material shared across Qoder endpoint protocols. */
interface QoderCredentials {
  userID: string;
  authToken: string;
  name: string;
  email: string;
  machineID?: string;
  machineToken?: string;
  machineType?: string;
  machineCode?: string;
  organizationId?: string;
  organizationTags?: string[];
  dataPolicyAgreed?: boolean;
}
//#endregion
//#region src/qoder/transport/checkin.d.ts
/** Outcome of one account's check-in attempt. */
type QoderCheckInStatus = 'claimed' | 'already-claimed' | 'before-window' | 'no-campaign' | 'error';
interface QoderCheckInResult {
  status: QoderCheckInStatus;
  /** UTC+8 date the attempt belongs to. */
  date: string;
  atMs: number;
  amount?: number;
  campaignKey?: string;
  message?: string;
}
//#endregion
//#region src/qoder/authorization.d.ts
interface QoderBrowserGrant {
  id: string;
  region: QoderRegion;
  credentials: QoderCredentials;
  refreshToken: string;
  expiresAt: number;
  refreshExpiresAt?: number;
}
interface QoderBrowserLoginFlow {
  url: string;
  expiresAt: number;
  complete(): Promise<QoderBrowserGrant>;
}
interface QoderAuthorizationTransport {
  begin(signal: AbortSignal): Promise<QoderBrowserLoginFlow>;
  refresh(grant: QoderBrowserGrant, signal?: AbortSignal, rejectedToken?: string): Promise<QoderBrowserGrant>;
}
//#endregion
//#region src/qoder/transport/index.d.ts
type QoderModelTransport = 'http' | 'legacy';
interface QoderTransport {
  /** Optional on third-party test transports; always present on the default transport. */
  authorization?: QoderAuthorizationTransport;
  stream(options: GenerateOptions, model?: QoderCatalogModel): AsyncIterable<StreamChunk>;
  discoverModels(signal?: AbortSignal): Promise<readonly QoderCatalogModel[]>;
  readAccount(options?: {
    force?: boolean;
    signal?: AbortSignal;
  }): Promise<QoderAccountInfo>;
  /** Claim today's daily benefit; absent on transports that serve no campaigns. */
  checkIn?(signal?: AbortSignal): Promise<QoderCheckInResult>;
  searchImages?(request: QoderImageSearchRequest, signal?: AbortSignal): Promise<QoderImageSearchResult>;
  generateImage?(request: QoderImageGenerationRequest, signal?: AbortSignal): Promise<QoderImageGenerationResult>;
  searchWeb(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult>;
}
//#endregion
//#region src/dsh/config.d.ts
interface QoderModelsByRegion {
  global?: QoderCatalogModel[];
  china?: QoderCatalogModel[];
}
type QoderWebSearchMode = 'auto' | 'always' | 'disabled';
/** One configured account, as stored in this section. */
interface QoderAccountConfig {
  /** Stable id naming the provider route and this account's credentials. */
  id: string;
  /** Selector label; the region and tenant are appended when this is blank. */
  label?: string;
  region: QoderRegion;
  /** Enterprise VPC instance (China only); empty means the public site. */
  vpcInstance?: string;
  /** Personal or enterprise, used for copy and for the check-in default. */
  kind?: 'enterprise' | 'personal';
  /** Whether this account contributes a provider route and a model group. */
  enabled?: boolean;
  /** Per-model catalog with enablement, context and manual image override. */
  models?: QoderCatalogModel[];
  /** Daily check-in for this account; separate from the global switch. */
  autoCheckIn?: boolean;
  /** Check-in moment as minutes past midnight in UTC+8 (600 = 10:00). */
  checkInMinute?: number;
}
interface Config {
  modelQueueMaxWaitMs?: number;
  /**
   * Accounts that each contribute their own provider route and model group.
   *
   * Omitted keeps the historical single-account behaviour, which continues to read
   * the legacy managed credential and the shared `region` / `modelsByRegion`.
   * An explicit empty array means no accounts are configured; it no longer
   * revives the legacy account.
   */
  accounts?: QoderAccountConfig[];
  /** Legacy single-account deployment, used only when `accounts` is absent. */
  region?: QoderRegion;
  /** Legacy single-account deployment's VPC instance. */
  vpcInstance?: string;
  /** Selector name for the legacy single account; empty means `Qoder`. */
  providerDisplayName?: string;
  modelsByRegion?: QoderModelsByRegion;
  streamIdleTimeoutMs?: number;
  responseHeaderTimeoutMs?: number;
  preserveThinking?: boolean;
  replaceSystemPrompt?: boolean;
  webSearchMode?: QoderWebSearchMode;
  imageSearchEnabled?: boolean;
  imageGenEnabled?: boolean;
  showModelRates?: boolean;
  /** Draw a standalone tier selector as well; the tier also lives in the balance panel. */
  showContextSelect?: boolean;
  requestCompression?: boolean;
  requestCompressionMinChars?: number;
  requestCompressionLevel?: number;
  modelTransport?: QoderModelTransport;
  /** Enable the daily check-in sweep at all; each account still has its own switch. */
  autoCheckIn?: boolean;
  /** Default check-in moment in minutes past midnight UTC+8, for accounts without one. */
  checkInMinute?: number;
}
declare const Config: z<Config>;
type PluginConfig = Config;
declare const PluginConfig: z<Config> | z<NoInfer<Config>, NoInfer<Config>, "volatile">;
type LiveConfig = ReturnType<typeof PluginConfig>;
//#endregion
//#region src/dsh/plugin.d.ts
declare const name = "qoder-worker";
/**
 * `settings` is required, not injected on demand.
 *
 * Reaching it through `ctx.inject(['settings'], …)` captured a child-fiber context in
 * long-lived closures. When the settings service was re-provided, that child fiber was
 * left inactive while the plugin kept serving RPC, so every later write threw
 * `cannot get required service "settings" in inactive context` — the account toggles,
 * the model catalog saves and the provider switches all silently stopped persisting.
 * Declaring it here makes the plugin itself reload with the service, so no closure can
 * outlive the context it reads.
 */
declare const inject: string[];
declare function apply(ctx: Context, input?: Config | LiveConfig): void;
//#endregion
//#region src/dsh/search-provider.d.ts
declare const QODER_SEARCH_PROVIDER_ID = "qoder";
interface QoderSearchProviderOptions {
  ctx: Context;
  resolveTransport: () => QoderTransport;
  getWebSearchMode: () => QoderWebSearchMode;
}
declare class QoderSearchProvider implements WebSearchProvider {
  readonly id = "qoder";
  private readonly ctx;
  private readonly resolveTransport;
  private readonly getWebSearchMode;
  constructor(options: QoderSearchProviderOptions);
  available(): boolean;
  search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult>;
}
//#endregion
export { PluginConfig as Config, QODER_SEARCH_PROVIDER_ID, type QoderAccountInfo, type QoderCatalogModel, type QoderModelsByRegion, type QoderRegion, QoderSearchProvider, type QoderSearchProviderOptions, type QoderWebSearchMode, apply, inject, name };