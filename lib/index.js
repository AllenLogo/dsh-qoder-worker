import z from "@deepseek-ai/schemastery";
import { CONTEXT_WINDOW_EXCEEDED_CODE, EMPTY_RESPONSE_CODE, LlmAdapter, LlmError, ProviderRequestId, QUOTA_EXCEEDED_CODE, ReasoningEffortId, ToolCallId, attributionHeaders, isContextWindowExceededError, isQuotaExceededError } from "@deepseek-ai/dsh-llm";
import crypto, { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { dirname, isAbsolute, join, resolve, win32 } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { BlockList, isIP } from "node:net";
import { lookup } from "node:dns/promises";
import { request } from "node:http";
import { request as request$1 } from "node:https";
import { Readable } from "node:stream";
import { WebError } from "@deepseek-ai/dsh-web";
import * as zlib from "node:zlib";
import { setTimeout as setTimeout$1 } from "node:timers/promises";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { AttachmentId } from "@deepseek-ai/dsh-attachment";
import { SettingsConflictError } from "@deepseek-ai/dsh-settings";
import { credentialKey, credentialRef } from "@deepseek-ai/dsh-credentials";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
//#region src/qoder/queue.ts
const defaultModelQueueMaxWaitMs = 120 * 1e3;
//#endregion
//#region src/qoder/catalog.ts
/** Apply the final choices for a model. Undefined means the change is no longer valid. */
function applyQoderCatalogChange(model, change) {
	const enabled = change.enabled ?? model.enabled !== false;
	if (change.remove) return model.missingFromCatalog && !enabled ? null : void 0;
	let updated = enabled === (model.enabled !== false) ? model : {
		...model,
		enabled
	};
	if (change.tierKey !== void 0) {
		const tokenCount = model.contextOptions?.[change.tierKey]?.tokenCount;
		if (typeof tokenCount !== "number" || !Number.isFinite(tokenCount) || tokenCount <= 0) return void 0;
		updated = {
			...updated,
			contextTier: change.tierKey,
			contextWindow: tokenCount
		};
	}
	if (change.imageCapability !== void 0) {
		if (change.imageCapability === "auto") {
			if (updated.imageCapability !== void 0) {
				const next = { ...updated };
				delete next.imageCapability;
				updated = next;
			}
		} else if (updated.imageCapability !== change.imageCapability) updated = {
			...updated,
			imageCapability: change.imageCapability
		};
	}
	return updated;
}
const discoveredMetadataKeys = [
	"description",
	"source",
	"isReasoning",
	"supportsEffort",
	"reasoningEfforts",
	"defaultReasoningEffort",
	"priceFactor",
	"originalPriceFactor",
	"isFree",
	"contextOptions",
	"maxContextWindow",
	"supportsImages"
];
const reasoningEffortOrder = /* @__PURE__ */ new Map([
	["low", 0],
	["medium", 1],
	["high", 2],
	["xhigh", 3],
	["max", 4]
]);
function positiveNumber(value) {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : void 0;
}
function nonNegativeNumber(value) {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : void 0;
}
function contextOptionsOf(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return void 0;
	const options = {};
	for (const [key, raw] of Object.entries(value)) {
		if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
		const entry = raw;
		const tokenCount = positiveNumber(entry.token_count);
		const isDefault = typeof entry.is_default === "boolean" ? entry.is_default : void 0;
		if (tokenCount === void 0) continue;
		options[key] = {
			tokenCount,
			...isDefault !== void 0 ? { isDefault } : {}
		};
	}
	if (Object.keys(options).length === 0) return void 0;
	return options;
}
function reasoningEffortsOf(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
	const enabled = value.enabled;
	if (typeof enabled !== "object" || enabled === null || Array.isArray(enabled)) return {};
	const rawEfforts = enabled.efforts;
	if (typeof rawEfforts !== "object" || rawEfforts === null || Array.isArray(rawEfforts)) return {};
	const efforts = [];
	let defaultEffort;
	for (const [id, raw] of Object.entries(rawEfforts)) {
		if (!id.trim() || typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
		const entry = raw;
		efforts.push({
			id,
			name: id,
			...typeof entry.description === "string" && entry.description.trim() ? { description: entry.description.trim() } : {}
		});
		if (entry.is_default === true) defaultEffort = id;
	}
	return {
		...efforts.length === 0 ? {} : { efforts: efforts.sort((left, right) => (reasoningEffortOrder.get(left.id) ?? Number.MAX_SAFE_INTEGER) - (reasoningEffortOrder.get(right.id) ?? Number.MAX_SAFE_INTEGER)) },
		...defaultEffort === void 0 ? {} : { defaultEffort }
	};
}
function thinkingDefault(value, fallback, onConflict) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return fallback;
	const config = value;
	const isDefault = (entry) => typeof entry === "object" && entry !== null && !Array.isArray(entry) && entry.is_default === true;
	const enabled = isDefault(config.enabled);
	const disabled = isDefault(config.disabled);
	if (enabled && disabled) onConflict?.("thinking-defaults");
	return enabled === disabled ? fallback : enabled;
}
function normalizeQoderModels(payload, onConflict, options) {
	if (typeof payload !== "object" || payload === null) return [];
	const record = payload;
	const assistant = Array.isArray(record.assistant) ? record.assistant : void 0;
	const byokEnterprise = options?.includeEnterpriseByok === true && Array.isArray(record.byok_enterprise) ? record.byok_enterprise : void 0;
	if (!assistant && !byokEnterprise) return [];
	const models = [];
	const seen = /* @__PURE__ */ new Set();
	const appendEntries = (entries) => {
		if (!entries) return;
		for (const raw of entries) {
			if (typeof raw !== "object" || raw === null || raw.enable !== true) continue;
			const id = typeof raw.key === "string" ? raw.key.trim() : "";
			if (!id || seen.has(id)) continue;
			seen.add(id);
			const contextOptions = contextOptionsOf(raw.context_config);
			const defaultOptions = Object.values(contextOptions ?? {}).filter((option) => option.isDefault && option.tokenCount !== void 0);
			if (defaultOptions.length > 1) onConflict?.("context-defaults");
			const contextWindow = (defaultOptions.length === 1 ? defaultOptions[0]?.tokenCount : void 0) ?? positiveNumber(raw.max_input_tokens) ?? 18e4;
			const maxContextWindow = Math.max(positiveNumber(raw.max_input_tokens) ?? 0, contextWindow, ...Object.values(contextOptions ?? {}).map((option) => option.tokenCount ?? 0));
			const isReasoning = thinkingDefault(raw.thinking_config, raw.is_reasoning === true, onConflict);
			const priceFactor = nonNegativeNumber(raw.price_factor) ?? nonNegativeNumber(raw.priceFactor);
			const rawOriginalPrice = nonNegativeNumber(raw.original_price_factor) ?? nonNegativeNumber(raw.originPriceFactor);
			const promotionPrice = typeof raw.promotion === "object" && raw.promotion !== null && raw.promotion.active === true ? nonNegativeNumber(raw.promotion.before_promotion_price_factor) : void 0;
			const originalPriceFactor = rawOriginalPrice ?? promotionPrice;
			const isFree = priceFactor === void 0 ? raw.is_free === true || raw.isFree === true || Array.isArray(raw.tags) && raw.tags.includes("limited_time_free") : priceFactor === 0;
			const reasoning = reasoningEffortsOf(raw.thinking_config);
			models.push({
				id,
				name: typeof raw.display_name === "string" && raw.display_name.trim() ? raw.display_name.trim() : id,
				contextWindow,
				maxContextWindow,
				maxTokens: positiveNumber(raw.max_output_tokens) ?? 32768,
				source: typeof raw.source === "string" && raw.source.trim() ? raw.source.trim() : "system",
				isReasoning,
				supportsEffort: reasoning.efforts !== void 0,
				supportsImages: raw.is_vl === true,
				...reasoning.efforts === void 0 ? {} : { reasoningEfforts: reasoning.efforts },
				...reasoning.defaultEffort === void 0 ? {} : { defaultReasoningEffort: reasoning.defaultEffort },
				...priceFactor === void 0 ? {} : { priceFactor },
				...originalPriceFactor === void 0 ? {} : { originalPriceFactor },
				...isFree ? { isFree: true } : {},
				...contextOptions === void 0 ? {} : { contextOptions }
			});
		}
	};
	appendEntries(assistant);
	appendEntries(byokEnterprise);
	return models;
}
/**
* Provider-advertised context tiers of one model, smallest first. A tier without
* a usable capacity cannot be selected and is dropped.
*/
function contextTiersOf(model) {
	const options = model.contextOptions;
	if (options === void 0) return [];
	return Object.entries(options).flatMap(([key, value]) => {
		const tokenCount = value.tokenCount;
		return typeof tokenCount === "number" && Number.isFinite(tokenCount) && tokenCount > 0 ? [{
			key,
			tokenCount,
			isDefault: value.isDefault === true
		}] : [];
	}).sort((left, right) => left.tokenCount - right.tokenCount);
}
/** Resolve a usable selection consistently for the composer and adapter. */
function resolveContextTier(model, manualTier, historicalWindow) {
	const tiers = contextTiersOf(model);
	return tiers.find((tier) => tier.key === manualTier) ?? tiers.find((tier) => tier.tokenCount === historicalWindow) ?? tiers.find((tier) => tier.key === model.contextTier) ?? tiers.find((tier) => tier.tokenCount === model.contextWindow) ?? (model.contextWindow === void 0 ? tiers.find((tier) => tier.isDefault) : void 0);
}
/** Format a price factor number to string (e.g. 1 -> '1', 1.6 -> '1.6', 0.5 -> '0.5', 1.25 -> '1.25'). */
function formatRateFactor(value) {
	const rounded = Number(value.toFixed(2));
	return String(rounded);
}
/**
* The provider-advertised context tier the subscriber selected, when the
* provider still advertises that tier with a usable capacity.
*/
function selectedContextTier(model) {
	const key = model.contextTier;
	if (typeof key !== "string" || key.length === 0) return void 0;
	const tokenCount = positiveNumber(model.contextOptions?.[key]?.tokenCount);
	return tokenCount === void 0 ? void 0 : {
		key,
		tokenCount
	};
}
/**
* Effective input budget carried to DSH for one catalog entry.
*
* A selected tier is an explicit subscriber decision, so it outranks the
* provider default tier and may widen the budget beyond it; without a selection
* the entry keeps its stored budget.
*/
function effectiveContextWindow(model) {
	return selectedContextTier(model)?.tokenCount ?? model.contextWindow;
}
/** Clone a model catalog entry, detaching any contextOptions object. */
function cloneCatalogModel(model) {
	return {
		...model,
		...model.contextOptions !== void 0 ? { contextOptions: { ...model.contextOptions } } : {}
	};
}
/** Carry subscriber context choices only while the refreshed catalog supports them. */
function mergeAdvertisedContext(remembered, advertised, updated) {
	const merged = { ...updated };
	delete merged.contextOptions;
	delete merged.contextTier;
	if (advertised.contextOptions !== void 0) merged.contextOptions = { ...advertised.contextOptions };
	const tier = selectedContextTier({
		contextTier: remembered.contextTier,
		contextOptions: merged.contextOptions
	});
	if (tier !== void 0) {
		merged.contextTier = tier.key;
		merged.contextWindow = tier.tokenCount;
	} else if (advertised.contextWindow !== void 0) merged.contextWindow = remembered.contextTier !== void 0 ? advertised.contextWindow : Math.min(remembered.contextWindow ?? advertised.contextWindow, advertised.contextWindow);
	return merged;
}
function mergeQoderDiscoveryMetadata(configured, discovered) {
	const catalog = new Map(discovered.map((model) => [model.id, model]));
	return configured.map((model) => {
		const advertised = catalog.get(model.id);
		if (advertised === void 0) return cloneCatalogModel(model);
		const merged = { ...model };
		for (const key of discoveredMetadataKeys) if (key !== "contextOptions") {
			delete merged[key];
			if (advertised[key] !== void 0) Object.assign(merged, { [key]: advertised[key] });
		}
		return mergeAdvertisedContext(model, advertised, merged);
	});
}
/** A model is auto-disabled only on the transition into a continuous absence. */
function reconcileQoderCatalog(configured, discovered, includeNew) {
	const advertised = new Set(discovered.map((model) => model.id));
	const reconciled = mergeQoderDiscoveryMetadata(configured, discovered).map((model) => {
		if (advertised.has(model.id)) delete model.missingFromCatalog;
		else if (!model.missingFromCatalog) {
			model.missingFromCatalog = true;
			model.enabled = false;
		}
		return model;
	});
	if (includeNew) {
		const known = new Set(configured.map((model) => model.id));
		for (const model of discovered) if (!known.has(model.id)) reconciled.push(cloneCatalogModel(model));
	}
	return reconciled;
}
function hasSameQoderDiscoveryMetadata(left, right) {
	return left?.length === right.length && left.every((model, index) => {
		const candidate = right[index];
		return candidate?.id === model.id && candidate.contextWindow === model.contextWindow && candidate.contextTier === model.contextTier && candidate.enabled === model.enabled && candidate.missingFromCatalog === model.missingFromCatalog && discoveredMetadataKeys.every((key) => JSON.stringify(model[key]) === JSON.stringify(candidate[key]));
	});
}
const defaultMaxTokens = 32768;
const defaultModels = [
	{
		id: "cmodel",
		name: "Cantus (Qoder)",
		description: "Default Global Qoder subscription model for quick validation",
		contextWindow: 1e6,
		maxTokens: defaultMaxTokens,
		supportsImages: true
	},
	{
		id: "auto",
		name: "Qoder Auto",
		description: "Server-routed Global Qoder model pool",
		contextWindow: 18e4,
		maxTokens: defaultMaxTokens,
		supportsImages: true
	},
	{
		id: "ultimate",
		name: "Qoder Ultimate",
		description: "Highest-capability Global Qoder model pool",
		contextWindow: 1e6,
		maxTokens: defaultMaxTokens,
		supportsImages: true
	},
	{
		id: "performance",
		name: "Qoder Performance",
		description: "Performance-oriented Global Qoder model pool",
		contextWindow: 1e6,
		maxTokens: defaultMaxTokens,
		supportsImages: true
	},
	{
		id: "efficient",
		name: "Qoder Efficient",
		description: "Efficiency-oriented Global Qoder model pool",
		contextWindow: 18e4,
		maxTokens: defaultMaxTokens,
		supportsImages: true
	},
	{
		id: "lite",
		name: "Qoder Lite",
		description: "Basic Global Qoder model pool",
		contextWindow: 18e4,
		maxTokens: defaultMaxTokens
	}
];
//#endregion
//#region src/qoder/transport/wire/credentials.ts
function nonemptyString(value) {
	return typeof value === "string" ? value.trim() || void 0 : void 0;
}
function normalizeMachineIdentity(identity) {
	const fields = typeof identity === "string" ? { machineToken: identity } : identity;
	const machineToken = nonemptyString(fields?.machineToken);
	const machineType = nonemptyString(fields?.machineType);
	const machineCode = nonemptyString(fields?.machineCode);
	return {
		...machineToken ? { machineToken } : {},
		...machineType ? { machineType } : {},
		...machineCode ? { machineCode } : {}
	};
}
/** Resolve an injected UMID identity, with support for token-only callers. */
async function resolveQoderMachineIdentity(options) {
	const identity = normalizeMachineIdentity(await options.resolveMachineIdentity?.());
	if (identity.machineToken) return identity;
	return normalizeMachineIdentity(await options.resolveMachineToken?.());
}
function machineIdentityParams({ machineToken, machineType, machineCode }) {
	return {
		...machineToken ? { machine_token: machineToken } : {},
		...machineType ? { machine_type: machineType } : {},
		...machineCode ? { machine_code: machineCode } : {}
	};
}
//#endregion
//#region src/qoder/region.ts
/** Read the public region out of either deployment description. */
function regionOf(arg) {
	if (arg === void 0) return "global";
	return typeof arg === "string" ? arg : arg.region;
}
/** Narrow a deployment description to the scope form. */
function scopeOf(arg) {
	if (arg === void 0) return { region: "global" };
	return typeof arg === "string" ? { region: arg } : arg;
}
/**
* Stable identity scope for one deployment.
*
* Two accounts on different deployments must never share an upstream session or
* turn identity, so the tenant is part of the key rather than being dropped when a
* scope replaces a bare region.
*/
function scopeKey(arg) {
	const scope = scopeOf(arg);
	return scope.vpcInstance === void 0 || scope.vpcInstance.length === 0 ? scope.region : `${scope.region}:${scope.vpcInstance}`;
}
//#endregion
//#region src/qoder/transport/endpoints.ts
/** Qoder transport endpoints for Global, China, and China enterprise VPC deployments. */
const qoderRegionEndpoints = {
	global: {
		baseUrl: "https://api3.qoder.sh/",
		openApiUrl: "https://openapi.qoder.sh",
		centerUrl: "https://center.qoder.sh",
		loginOrigin: "https://qoder.com",
		modelServerUrl: "https://api2-v2.qoder.sh/model/v1/chat/completions"
	},
	china: {
		baseUrl: "https://gateway.qoder.com.cn/",
		openApiUrl: "https://openapi.qoder.com.cn",
		centerUrl: "https://gateway.qoder.com.cn",
		loginOrigin: "https://qoder.cn",
		modelServerUrl: "https://gateway.qoder.com.cn/model/v1/chat/completions"
	}
};
/** Suffix of every Qoder enterprise VPC host. */
const qoderVpcDomain = "vpc.qoder.com.cn";
/**
* Normalize a tenant name or URL onto the bare instance name.
*
* Accepts `acme`, `ACME`, `https://acme.vpc.qoder.com.cn`, or one of the
* derived `-gateway` / `-openapi` hosts. Anything that is not a single DNS-safe
* label resolves to `undefined`, so a typo falls back to the public site instead of
* sending credentials to a host the user did not name.
*/
function parseQoderVpcInstance(value) {
	const normalized = value?.trim().toLowerCase();
	if (!normalized) return void 0;
	let candidate = normalized;
	try {
		candidate = new URL(normalized.includes("://") ? normalized : `https://${normalized}`).hostname;
	} catch {
		return;
	}
	const suffix = `.${qoderVpcDomain}`;
	if (candidate.endsWith(suffix)) {
		candidate = candidate.slice(0, -suffix.length);
		if (candidate.endsWith("-gateway")) candidate = candidate.slice(0, -8);
		else if (candidate.endsWith("-openapi")) candidate = candidate.slice(0, -8);
	} else if (candidate.includes(".")) return;
	return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(candidate) ? candidate : void 0;
}
/**
* Endpoint set for one account.
*
* Enterprise VPC is a China-only product, so a `vpcInstance` is honoured only for
* `china`; a `global` account keeps its public endpoints rather than silently
* sending international traffic to a tenant host.
*/
function resolveQoderEndpoints(scope = "global") {
	const region = regionOf(scope);
	const publicEndpoints = qoderRegionEndpoints[region] ?? qoderRegionEndpoints.global;
	const instance = typeof scope === "string" ? void 0 : parseQoderVpcInstance(scope.vpcInstance);
	if (instance === void 0 || region !== "china") return publicEndpoints;
	const host = `${instance}`.toLowerCase();
	return {
		baseUrl: `https://${host}-gateway.${qoderVpcDomain}/`,
		openApiUrl: `https://${host}-openapi.${qoderVpcDomain}`,
		centerUrl: `https://${host}-gateway.${qoderVpcDomain}`,
		loginOrigin: `https://${host}.${qoderVpcDomain}`,
		modelServerUrl: `https://${host}-gateway.${qoderVpcDomain}/model/v1/chat/completions`
	};
}
/** Resolve an endpoint argument, passing an already-resolved set through unchanged. */
function endpointsOf(arg) {
	if (arg === void 0) return qoderRegionEndpoints.global;
	if (typeof arg === "string") return resolveQoderEndpoints(arg);
	if ("baseUrl" in arg) return arg;
	return resolveQoderEndpoints(arg);
}
/**
* Whether an endpoint set points at an enterprise VPC tenant.
*
* VPC gateways reject zstd-compressed bodies and expose no model-server route, so
* this decides both the compression fallback and the model transport.
*/
function isQoderVpcEndpoints(endpoints) {
	try {
		const host = new URL(endpoints.baseUrl).hostname.toLowerCase();
		return host === "vpc.qoder.com.cn" || host.endsWith(`.vpc.qoder.com.cn`);
	} catch {
		return false;
	}
}
/** Signed path of the center image upload route; it never carries an `/algo` prefix. */
const qoderImageUploadPath = "/api/v2/image/upload";
function getQoderChatUrl(arg = "global") {
	const { baseUrl } = endpointsOf(arg);
	return `${baseUrl}algo/api/v2/service/pro/sse/agent_chat_generation?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1`;
}
function getQoderQueueStatusUrl(arg, params) {
	const query = new URLSearchParams({
		requestSetId: params.requestSetId,
		modelKey: params.modelKey
	});
	if (params.queueType) query.set("queueType", params.queueType);
	return `${endpointsOf(arg).baseUrl}algo/api/v2/service/ask/queue/status?${query}`;
}
function getQoderQueueFinishUrl(arg) {
	return `${endpointsOf(arg).baseUrl}algo/api/v2/service/ask/finish?Encode=1`;
}
function getQoderBusinessFinishUrl(arg) {
	return `${endpointsOf(arg).baseUrl}algo/api/v2/service/business/finish?Encode=1`;
}
/**  model-server HTTP endpoint. */
function getQoderModelServerUrl(arg = "global") {
	return endpointsOf(arg).modelServerUrl;
}
function getQoderModelListUrl(arg = "global", options) {
	const { baseUrl } = endpointsOf(arg);
	const providers = (options?.outerProviders ?? []).map((provider) => provider.trim()).filter((provider) => provider.length > 0);
	const base = `${baseUrl}algo/api/v2/model/list?Encode=1`;
	return providers.length > 0 ? `${base}&outerProviders=${encodeURIComponent(providers.join(","))}` : base;
}
function getQoderImageUploadUrl(arg = "global", requestId) {
	const { centerUrl } = endpointsOf(arg);
	const base = `${centerUrl.replace(/\/+$/u, "")}/algo${qoderImageUploadPath}`;
	return requestId === void 0 ? base : `${base}?request_id=${encodeURIComponent(requestId)}`;
}
function getQoderExchangeUrl(arg = "global") {
	const { openApiUrl } = endpointsOf(arg);
	return `${openApiUrl}/api/v1/jobToken/exchange`;
}
function getQoderUserInfoUrl(arg = "global") {
	const { openApiUrl } = endpointsOf(arg);
	return `${openApiUrl}/api/v1/userinfo`;
}
function getQoderUsageUrl(arg = "global") {
	const { openApiUrl } = endpointsOf(arg);
	return `${openApiUrl}/api/v2/quota/usage`;
}
function getQoderUserPlanUrl(arg = "global") {
	const { openApiUrl } = endpointsOf(arg);
	return `${openApiUrl}/api/v2/user/plan`;
}
function getQoderUserStatusUrl(arg = "global") {
	const { openApiUrl } = endpointsOf(arg);
	return `${openApiUrl}/api/v3/user/status`;
}
/** Daily benefit campaigns served to one subscriber. */
function getQoderCampaignsUrl(arg = "global") {
	const { openApiUrl } = endpointsOf(arg);
	return `${openApiUrl}/sash/api/v1/me/campaigns`;
}
/** Claim one daily benefit campaign. */
function getQoderClaimCampaignUrl(arg, campaignId) {
	const { openApiUrl } = endpointsOf(arg);
	return `${openApiUrl}/sash/api/v1/me/campaigns/${encodeURIComponent(campaignId)}/claim`;
}
/** Path of the center web search route. */
const qoderWebSearchPath = "/api/v1/webSearch/oneSearch";
function getQoderWebSearchUrl(arg = "global") {
	const { centerUrl } = endpointsOf(arg);
	return `${centerUrl.replace(/\/+$/u, "")}/algo${qoderWebSearchPath}?Encode=1`;
}
//#endregion
//#region src/qoder/errors.ts
/**
* DSH-compatible LLM error representation.
*
* @module dsh-qoder-worker/qoder/errors
*/
var QoderLlmError = class extends LlmError {
	upstreamCode;
	source;
	httpStatus;
	constructor(message, code = "UNKNOWN_ERROR", options) {
		super(message, code, options);
	}
};
/** Internal protocol signal; the queue controller consumes it before DSH sees it. */
var QoderModelQueuedError = class extends QoderLlmError {
	queue;
	outputStarted = false;
	constructor(queue) {
		super("Qoder model is queued.", "QODER_MODEL_QUEUED");
		this.queue = queue;
		this.upstreamCode = "10605";
	}
};
const modelBusinessErrors = {
	"103": {
		code: "PROVIDER_ERROR",
		message: "Qoder rejected a duplicate model request."
	},
	"105": {
		code: "AUTH",
		message: "Qoder subscriber authentication has expired."
	},
	"110": {
		code: QUOTA_EXCEEDED_CODE,
		message: "Qoder daily usage limit has been reached."
	},
	"112": {
		code: QUOTA_EXCEEDED_CODE,
		message: "Qoder personal Credits are exhausted."
	},
	"114": {
		code: QUOTA_EXCEEDED_CODE,
		message: "Qoder free trial account limit has been reached."
	},
	"115": {
		code: QUOTA_EXCEEDED_CODE,
		message: "Qoder free subscriber quota limit has been reached."
	},
	"116": {
		code: QUOTA_EXCEEDED_CODE,
		message: "Qoder Teams administrator Credits are exhausted."
	},
	"117": {
		code: QUOTA_EXCEEDED_CODE,
		message: "Qoder Teams member Credits are exhausted."
	},
	"119": {
		code: QUOTA_EXCEEDED_CODE,
		message: "Qoder Vela model free usage limit has been reached."
	},
	"122": {
		code: QUOTA_EXCEEDED_CODE,
		message: "Qoder billing group Credits limit has been reached."
	},
	"406": {
		code: "PROVIDER_ERROR",
		message: "Qoder rejected the request through its content safety policy."
	},
	"416": {
		code: "INVALID_REQUEST",
		message: "Qoder cannot satisfy the requested range."
	},
	"430": {
		code: "INVALID_REQUEST",
		message: "Qoder does not support this request; check client compatibility."
	},
	"10605": {
		code: "RATE_LIMIT",
		message: "Qoder model is queued."
	},
	"100400": {
		code: "PROVIDER_ERROR",
		message: "Qoder custom model service failed."
	},
	"100401": {
		code: "AUTH",
		message: "Qoder custom model authentication failed."
	},
	"100403": {
		code: "PROVIDER_ERROR",
		message: "Qoder custom model is unavailable."
	}
};
/** Decode only model rejection diagnostics, with bounded depth, work and JSON size. */
function modelErrorDetails(raw, status) {
	let upstreamCode;
	let codeDepth = -1;
	let detail;
	let textCode;
	let delayMs;
	let remaining = 100;
	const seen = /* @__PURE__ */ new Set();
	function visit(value, depth) {
		if (depth > 10 || --remaining < 0) return;
		if (typeof value === "string") {
			const text = value.trim();
			if (!text) return;
			if (text.length <= 16 * 1024) try {
				visit(JSON.parse(text), depth + 1);
				return;
			} catch {}
			const diagnostic = text.slice(0, 16 * 1024);
			if (isContextWindowExceededError(diagnostic)) textCode = CONTEXT_WINDOW_EXCEEDED_CODE;
			else if (textCode === void 0 && isQuotaExceededError(diagnostic)) textCode = QUOTA_EXCEEDED_CODE;
			detail = text.slice(0, 300);
			return;
		}
		if (!value || typeof value !== "object" || Array.isArray(value) || seen.has(value)) return;
		seen.add(value);
		const obj = value;
		for (const key of [
			"code",
			"error_code",
			"errorCode",
			"errCode"
		]) {
			const candidate = obj[key];
			const code = (typeof candidate === "number" && Number.isFinite(candidate) ? String(candidate) : typeof candidate === "string" ? candidate.trim() : void 0)?.slice(0, 100);
			if (!code || code === "0" || code === String(status) && !Object.hasOwn(modelBusinessErrors, code)) continue;
			if (depth >= codeDepth) {
				upstreamCode = code;
				codeDepth = depth;
			}
		}
		const seconds = obj.retryAfterSeconds;
		if (typeof seconds === "number" && Number.isFinite(seconds * 1e3) && seconds > 0) delayMs = Math.max(delayMs ?? 0, seconds * 1e3);
		for (const key of [
			"message",
			"body",
			"details",
			"error",
			"cause",
			"data",
			"qoderApiError",
			"providerError"
		]) visit(obj[key], depth + 1);
	}
	visit(raw, 0);
	return {
		upstreamCode,
		detail,
		textCode,
		delayMs
	};
}
/** Model business semantics precede HTTP status; other transport capabilities keep their own protocols. */
function qoderModelError(message, response) {
	const details = modelErrorDetails(response.cause, response.status);
	const known = details.upstreamCode === void 0 ? void 0 : Object.hasOwn(modelBusinessErrors, details.upstreamCode) ? modelBusinessErrors[details.upstreamCode] : void 0;
	const fallback = qoderHttpError(message, response);
	let code = fallback.code;
	let summary = details.detail ? `${message}: ${details.detail}` : message;
	if (details.upstreamCode !== void 0) {
		code = known?.code ?? "PROVIDER_ERROR";
		summary = `${known?.message ?? summary} (Qoder code ${details.upstreamCode}).`;
	} else if (details.textCode === CONTEXT_WINDOW_EXCEEDED_CODE) {
		code = CONTEXT_WINDOW_EXCEEDED_CODE;
		summary = "Qoder model context window has been exceeded.";
	} else if (details.textCode === QUOTA_EXCEEDED_CODE) {
		code = QUOTA_EXCEEDED_CODE;
		summary = "Qoder subscriber quota is exhausted.";
	}
	const providerRetryAfterMs = Math.max(fallback.failure.providerRetryAfterMs ?? 0, details.delayMs ?? 0) || void 0;
	const error = new QoderLlmError(summary, code, {
		status: response.status,
		...providerRetryAfterMs === void 0 ? {} : { providerRetryAfterMs },
		...fallback.failure.requestId === void 0 ? {} : { requestId: fallback.failure.requestId },
		...response.cause === void 0 ? {} : { cause: response.cause }
	});
	error.upstreamCode = details.upstreamCode;
	error.source = response.source;
	error.httpStatus = response.httpStatus ?? (response.source === "http" ? response.status : void 0);
	return error;
}
function canRefreshModelCredentials(error) {
	return error.source === "http" && (error.httpStatus === 401 || error.httpStatus === 403 && error.upstreamCode === "105");
}
/** Model-server errors have their own wire contract; do not apply legacy business codes. */
function qoderModelServerError(status, cause, source, headers) {
	let payload = cause;
	if (typeof payload === "string") try {
		payload = JSON.parse(payload);
	} catch {}
	const root = payload !== null && typeof payload === "object" ? payload : {};
	const nested = root.error !== null && typeof root.error === "object" ? root.error : root;
	const rawCode = nested.code ?? root.code;
	const upstreamCode = typeof rawCode === "string" || typeof rawCode === "number" ? String(rawCode) : void 0;
	const effectiveStatus = upstreamCode === "105" ? 401 : status;
	const fallback = qoderHttpError(`Qoder model-server returned HTTP ${status}.`, {
		status: effectiveStatus,
		headers
	});
	const code = upstreamCode === "105" ? "AUTH" : upstreamCode === "10605" ? "RATE_LIMIT" : upstreamCode && (/* @__PURE__ */ new Set([
		"110",
		"112",
		"114",
		"115",
		"116",
		"117",
		"118",
		"119",
		"122"
	])).has(upstreamCode) ? QUOTA_EXCEEDED_CODE : upstreamCode === "430" ? "INVALID_REQUEST" : upstreamCode === void 0 ? fallback.code : "PROVIDER_ERROR";
	const error = new QoderLlmError(typeof nested.message === "string" ? nested.message.slice(0, 300) : fallback.message, code, {
		status: effectiveStatus,
		...fallback.failure.requestId === void 0 ? {} : { requestId: fallback.failure.requestId },
		...fallback.failure.providerRetryAfterMs === void 0 ? {} : { providerRetryAfterMs: fallback.failure.providerRetryAfterMs }
	});
	error.source = source;
	error.httpStatus = source === "http" ? status : void 0;
	error.upstreamCode = upstreamCode;
	return error;
}
function qoderHttpError(message, response) {
	const { status } = response;
	const code = status === 401 || status === 403 ? "AUTH" : status === 408 ? "TIMEOUT" : status === 429 ? "RATE_LIMIT" : status >= 500 && status <= 599 ? "SERVER" : status >= 400 && status <= 499 ? "INVALID_REQUEST" : "PROVIDER_ERROR";
	const providerRetryAfterMs = retryAfterMs(response.headers?.get("retry-after") ?? null);
	const requestId = qoderRequestId(response.headers);
	return new QoderLlmError(message, code, {
		status,
		...providerRetryAfterMs === void 0 ? {} : { providerRetryAfterMs },
		...requestId === void 0 ? {} : { requestId },
		...response.cause === void 0 ? {} : { cause: response.cause }
	});
}
function qoderRequestId(headers) {
	const normalized = (headers?.get("x-request-id") ?? headers?.get("request-id") ?? headers?.get("x-amzn-requestid"))?.trim();
	return normalized ? ProviderRequestId(normalized) : void 0;
}
function retryAfterMs(value, nowMs = Date.now()) {
	const normalized = value?.trim();
	if (!normalized) return void 0;
	if (/^\d+$/u.test(normalized)) {
		const delayMs = Number(normalized) * 1e3;
		return Number.isFinite(delayMs) && delayMs > 0 ? delayMs : void 0;
	}
	const retryAt = Date.parse(normalized);
	if (Number.isNaN(retryAt)) return void 0;
	const delayMs = retryAt - nowMs;
	return delayMs > 0 ? delayMs : void 0;
}
//#endregion
//#region src/qoder/transport/machine-id.ts
/** Match the native CLI's region-specific config directory overrides. */
function qoderCliConfigDir(region = "global", env = process.env, home = homedir()) {
	const prefix = region === "china" ? "QODERCN_" : "QODER_";
	const cliHome = env[`${prefix}CLI_HOME`] ?? env.GEMINI_CLI_HOME ?? home;
	const configDir = env[`${prefix}CONFIG_DIR`];
	return configDir ? resolve(configDir) : join(cliHome, region === "china" ? ".qoder-cn" : ".qoder");
}
function qoderMachineIdPaths(region = "global", env = process.env, home = homedir()) {
	return [join(qoderCliConfigDir(region, env, home), ".auth", "machine_id"), join(home, ".dsh", "qoder", "machine_id")];
}
const exec = promisify(execFile);
const hardwareProbeTimeoutMs = 1e3;
const pendingMachineIds = /* @__PURE__ */ new Map();
const ephemeralMachineIds = /* @__PURE__ */ new Map();
async function probeHardware(signal) {
	const platform = process.platform;
	switch (platform) {
		case "win32": {
			const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
			const { stdout } = await exec(powershell, [
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				"(Get-CimInstance -ClassName Win32_ComputerSystemProduct).UUID"
			], {
				signal,
				windowsHide: true
			});
			return {
				platform,
				uuid: stdout
			};
		}
		case "darwin": {
			const { stdout } = await exec("/usr/sbin/ioreg", [
				"-c",
				"IOPlatformExpertDevice",
				"-d",
				"2"
			], { signal });
			return {
				platform,
				serial: stdout.match(/"IOPlatformSerialNumber"\s*=\s*"([^"]*)"/)?.[1],
				uuid: stdout.match(/"IOPlatformUUID"\s*=\s*"([^"]*)"/)?.[1]
			};
		}
		case "linux": {
			const dmi = await readNonempty("/sys/class/dmi/id/product_uuid", signal);
			if (dmi) return {
				platform,
				uuid: dmi
			};
			return {
				platform,
				uuid: (await readFile("/proc/cpuinfo", {
					encoding: "utf8",
					signal
				})).match(/^serial[ \t]*:[ \t]*(.*)$/im)?.[1]
			};
		}
	}
}
function usableHardwareValue(value) {
	const normalized = value.toLowerCase();
	if ([
		"-",
		"unknown",
		"none",
		"not specified",
		"system serial number",
		"to be filled by o.e.m."
	].includes(normalized)) return false;
	const alphanumeric = normalized.replace(/[^a-z0-9]/g, "");
	return alphanumeric.length > 0 && !/^0+$|^f+$/.test(alphanumeric);
}
/** Match the serial and salted UUID branches  */
function deriveMachineId({ platform, serial, uuid }) {
	const serialValue = serial?.trim() ?? "";
	const uuidValue = uuid?.trim().toLowerCase() ?? "";
	let seed;
	if (platform === "darwin" && usableHardwareValue(serialValue)) {
		const s = serialValue.repeat(Math.ceil(20 / serialValue.length)).slice(0, 20);
		seed = Buffer.from(`${s.slice(0, 7)}-${s.slice(7, 10)}m${s.slice(10, 13)}-${s.slice(13)}`, "utf8");
	} else if (usableHardwareValue(uuidValue)) seed = crypto.createHash("sha256").update(`qoder-machine-id:v1:${platform}:${uuidValue}`).digest();
	else return;
	const bytes = seed.subarray(0, 16);
	bytes[6] = bytes[6] & 15 | 64;
	bytes[8] = bytes[8] & 63 | 128;
	const hex = bytes.toString("hex");
	return [
		hex.slice(0, 8),
		hex.slice(8, 12),
		hex.slice(12, 16),
		hex.slice(16, 20),
		hex.slice(20)
	].join("-");
}
async function probeMachineId(probe) {
	const controller = new AbortController();
	let timer;
	try {
		const timeout = new Promise((resolve) => {
			timer = setTimeout(() => {
				resolve(void 0);
				controller.abort();
			}, hardwareProbeTimeoutMs);
		});
		const hardware = await Promise.race([probe(controller.signal), timeout]);
		return hardware && deriveMachineId(hardware);
	} catch {
		return;
	} finally {
		clearTimeout(timer);
	}
}
async function readNonempty(path, signal) {
	try {
		return (await readFile(path, {
			encoding: "utf8",
			signal
		})).trim() || void 0;
	} catch {
		return;
	}
}
async function createMachineId(path, probe) {
	const existing = await readNonempty(path);
	if (existing) return existing;
	const machineId = ephemeralMachineIds.get(path) ?? await probeMachineId(probe) ?? crypto.randomUUID();
	try {
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, machineId, {
			encoding: "utf8",
			flag: "wx",
			mode: 384
		});
		ephemeralMachineIds.delete(path);
		return machineId;
	} catch {
		const winner = await readNonempty(path);
		if (winner) return winner;
		ephemeralMachineIds.set(path, machineId);
		return machineId;
	}
}
/** Read Qoder's machine id or create the DSH-owned fallback. */
async function getMachineId(paths = qoderMachineIdPaths(), probe = probeHardware) {
	for (const path of paths) {
		const value = await readNonempty(path);
		if (value) return value;
	}
	const savePath = paths.at(-1);
	if (savePath === void 0) return await probeMachineId(probe) ?? crypto.randomUUID();
	const path = resolve(savePath);
	const pending = pendingMachineIds.get(path);
	if (pending) return pending;
	const creation = createMachineId(path, probe).finally(() => pendingMachineIds.delete(path));
	pendingMachineIds.set(path, creation);
	return creation;
}
//#endregion
//#region src/qoder/transport/logging.ts
const sensitiveKey = /(?:authorization|credential|password|secret|token|machine[_-]?code)/iu;
const sensitiveQueryKey = /(?:authorization|credential|password|secret|token|verifier|machine[_-]?code)/iu;
const identifierKey = /^(?:accountId|id|uid|userId|user_id)$/iu;
const tokenValue = /\b(?:jrt|jt|pt)-[\w.-]+\b/giu;
const bearerValue = /Bearer\s+[^\s,;]+/giu;
const maxDepth = 4;
const maxEntries = 50;
const maxStringLength = 500;
function maskIdentifier(value) {
	const text = String(value);
	return text.length <= 4 ? "[REDACTED]" : `…${text.slice(-4)}`;
}
function maskEmail(value) {
	const text = String(value);
	const at = text.indexOf("@");
	if (at <= 0) return "[REDACTED]";
	return `${text.slice(0, 1)}***${text.slice(at)}`;
}
function redactString(value) {
	return (value.length > maxStringLength ? `${value.slice(0, maxStringLength)}…` : value).replace(tokenValue, "[REDACTED]").replace(bearerValue, "Bearer [REDACTED]");
}
/** Redact credentials and bound arbitrary provider values before logging them. */
function redactLogValue(value, depth = 0) {
	if (typeof value === "string") {
		if (/^[\s]*[{\["]/u.test(value)) {
			if (depth >= maxDepth || value.length > 16 * 1024) return "[TRUNCATED]";
			try {
				return redactString(JSON.stringify(redactLogValue(JSON.parse(value), depth + 1)));
			} catch {
				return "[TRUNCATED]";
			}
		}
		return redactString(value);
	}
	if (value === null || typeof value !== "object") return value;
	if (depth >= maxDepth) return "[TRUNCATED]";
	if (value instanceof Error) return {
		name: redactLogValue(value.name, depth + 1),
		message: redactLogValue(value.message, depth + 1),
		..."code" in value ? { code: redactLogValue(value.code, depth + 1) } : {},
		..."cause" in value ? { cause: redactLogValue(value.cause, depth + 1) } : {},
		..."upstreamCode" in value ? { upstreamCode: redactLogValue(value.upstreamCode, depth + 1) } : {},
		..."source" in value ? { source: redactLogValue(value.source, depth + 1) } : {},
		..."httpStatus" in value ? { httpStatus: redactLogValue(value.httpStatus, depth + 1) } : {},
		..."failure" in value ? { failure: redactLogValue(value.failure, depth + 1) } : {},
		...value instanceof AggregateError ? { errors: redactLogValue(value.errors, depth + 1) } : {}
	};
	if (Array.isArray(value)) return value.slice(0, maxEntries).map((item) => redactLogValue(item, depth + 1));
	return Object.fromEntries(Object.entries(value).slice(0, maxEntries).map(([key, item]) => {
		if (sensitiveKey.test(key)) return [key, "[REDACTED]"];
		if (identifierKey.test(key)) return [key, maskIdentifier(item)];
		if (key.toLowerCase() === "email") return [key, maskEmail(item)];
		return [key, redactLogValue(item, depth + 1)];
	}));
}
/** Parse JSON-shaped diagnostics when possible, then apply the same redaction boundary. */
function redactLogPayload(text) {
	try {
		return redactLogValue(JSON.parse(text));
	} catch {
		return redactLogValue(text);
	}
}
/** Redact sensitive query parameter values from a logged request URL. */
function redactLogUrl(rawUrl) {
	try {
		const parsed = new URL(rawUrl);
		let changed = false;
		for (const key of parsed.searchParams.keys()) if (sensitiveQueryKey.test(key)) {
			changed = true;
			break;
		}
		if (!changed) return rawUrl;
		for (const key of new Set(parsed.searchParams.keys())) if (sensitiveQueryKey.test(key)) parsed.searchParams.set(key, "REDACTED");
		return parsed.toString();
	} catch {
		return redactString(rawUrl);
	}
}
/** Log one successfully parsed non-stream response through the shared redaction policy. */
function logParsedResponse(logger, operation, result) {
	logger?.debug?.("[Qoder Response] Parsed", redactLogValue({
		operation,
		result
	}));
}
//#endregion
//#region src/qoder/transport/wire/client-identity.ts
/** Client identity shared by Qoder model protocols and Open API exchanges. */
const qoderIdeVersion = "1.1.98";
const defaultUserAgent = `qoder/${qoderIdeVersion}`;
function qoderMachineOs(platform = process.platform, arch = process.arch) {
	return `${arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : arch}_${platform}`;
}
/** Identity injected by qodercli's common infer-sse HTTP request pipeline. */
function qoderModelClientHeaders() {
	const machineHostname = hostname().replace(/[^\x20-\x7e]/gu, "").trim();
	return {
		"Cosy-Version": qoderIdeVersion,
		"Cosy-ClientType": "5",
		"Cosy-MachineOS": qoderMachineOs(),
		...machineHostname ? { "Cosy-MachineHostname": machineHostname } : {}
	};
}
//#endregion
//#region src/qoder/transport/wire/cosy.ts
/**
* COSY authentication headers and signature algorithm for Qoder services.
*
* Implements RSA + AES + MD5 signature generation required by the upstream
* Qoder gateway.
*
* @module dsh-qoder-worker/qoder/transport/wire/cosy
*/
const qoderRSAPublicKey = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDA8iMH5c02LilrsERw9t6Pv5Nc
4k6Pz1EaDicBMpdpxKduSZu5OANqUq8er4GM95omAGIOPOh+Nx0spthYA2BqGz+l
6HRkPJ7S236FZz73In/KVuLnwI8JJ2CbuJap8kvheCCZpmAWpb/cPx/3Vr/J6I17
XcW+ML9FoCI6AOvOzwIDAQAB
-----END PUBLIC KEY-----`;
const qoderDataPolicy = "disagree";
const qoderLoginVersion = "v2";
const qoderMachineTypeMagic = "5";
function computeSigPath(urlStr) {
	let sigPath = new URL(urlStr).pathname;
	if (sigPath.startsWith("/algo")) sigPath = sigPath.substring(5);
	return sigPath;
}
function rsaEncryptBase64(data) {
	const key = {
		key: qoderRSAPublicKey,
		padding: crypto.constants.RSA_PKCS1_PADDING
	};
	return crypto.publicEncrypt(key, typeof data === "string" ? Buffer.from(data) : data).toString("base64");
}
function aesEncryptCBCBase64(plaintext, keyStr) {
	const cipher = crypto.createCipheriv("aes-128-cbc", Buffer.from(keyStr), Buffer.from(keyStr));
	let encrypted = cipher.update(plaintext, "utf8", "base64");
	encrypted += cipher.final("base64");
	return encrypted;
}
function buildAuthHeaders(body, requestURL, creds) {
	if (!creds.userID) throw new Error("cosy: user id is empty");
	if (!creds.authToken) throw new Error("cosy: auth token is empty");
	const machineID = creds.machineID;
	if (!machineID) throw new Error("cosy: Qoder machine ID is empty");
	const aesKey = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
	const userInfo = {
		uid: creds.userID,
		security_oauth_token: creds.authToken,
		...creds.organizationId === void 0 ? {} : { organization_id: creds.organizationId },
		...creds.organizationTags === void 0 ? {} : { organization_tags: creds.organizationTags },
		...creds.dataPolicyAgreed === void 0 ? {} : { data_policy_agreed: creds.dataPolicyAgreed }
	};
	const infoB64 = aesEncryptCBCBase64(JSON.stringify(userInfo), aesKey);
	const cosyKey = rsaEncryptBase64(aesKey);
	const timestamp = Math.floor(Date.now() / 1e3).toString();
	const cosyPayload = {
		version: "v1",
		requestId: crypto.randomUUID(),
		info: infoB64,
		cosyVersion: qoderIdeVersion,
		ideVersion: ""
	};
	const payloadB64 = Buffer.from(JSON.stringify(cosyPayload)).toString("base64");
	const sigPath = computeSigPath(requestURL);
	const sigInput = `${payloadB64}\n${cosyKey}\n${timestamp}\n${body ? Buffer.isBuffer(body) ? body.toString("utf8") : body : ""}\n${sigPath}`;
	const sig = crypto.createHash("md5").update(sigInput).digest("hex");
	const isModelRequest = sigPath === "/api/v2/service/pro/sse/agent_chat_generation";
	const machineHostname = hostname().replace(/[^\x20-\x7e]/gu, "").trim();
	return {
		Authorization: `Bearer COSY.${payloadB64}.${sig}`,
		"Cosy-Key": cosyKey,
		"Cosy-User": creds.userID,
		"Cosy-Date": timestamp,
		"Cosy-Version": qoderIdeVersion,
		"Cosy-Machineid": machineID,
		"Cosy-Machinetoken": machineID,
		"Cosy-Machinetype": qoderMachineTypeMagic,
		"Cosy-Machineos": qoderMachineOs(),
		...isModelRequest && machineHostname ? { "Cosy-MachineHostname": machineHostname } : {},
		"Cosy-Clienttype": "5",
		"Cosy-Business-Product": "cli",
		"Cosy-Business-Type": "agent",
		"Cosy-Scene": "assistant",
		...isModelRequest ? {} : { "Cosy-Clientip": machineID },
		"Cosy-Data-Policy": creds.dataPolicyAgreed === true ? "agree" : qoderDataPolicy,
		...creds.organizationId ? { "Cosy-Organization-Id": creds.organizationId } : {},
		...creds.organizationTags?.length ? { "Cosy-Organization-Tags": creds.organizationTags.join(",") } : {},
		"Login-Version": qoderLoginVersion
	};
}
const defaultResponseHeaderTimeoutMs = 6e4;
const defaultMaxJsonBytes = 2 * 1024 * 1024;
const defaultMaxErrorBytes = 16 * 1024;
const metadataRetryBaseDelayMs = 200;
const maxProviderRetryDelayMs = 1e4;
const modelAuthErrorBodyTimeoutMs = 1e3;
function opaqueCredentialKey(value) {
	return createHash("sha256").update(value).digest("hex");
}
/** Race an asynchronous operation against an optional `AbortSignal`. */
async function awaitWithAbort(operation, signal, onAbort) {
	const promise = Promise.resolve(operation);
	if (signal === void 0) return promise;
	if (signal.aborted) {
		promise.catch(() => void 0);
		throw onAbort();
	}
	return new Promise((resolve, reject) => {
		let settled = false;
		const onSignalAbort = () => {
			if (settled) return;
			settled = true;
			promise.catch(() => void 0);
			reject(onAbort());
		};
		signal.addEventListener("abort", onSignalAbort, { once: true });
		promise.then((value) => {
			if (settled) return;
			settled = true;
			signal.removeEventListener("abort", onSignalAbort);
			resolve(value);
		}, (error) => {
			if (settled) return;
			settled = true;
			signal.removeEventListener("abort", onSignalAbort);
			reject(error);
		});
	});
}
function retryableMetadataError(error) {
	return error instanceof QoderLlmError && [
		"RATE_LIMIT",
		"SERVER",
		"TIMEOUT",
		"TRANSPORT"
	].includes(error.code);
}
function abortableDelay(ms, signal) {
	if (signal.aborted) return Promise.reject(new DOMException("aborted", "AbortError"));
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(new DOMException("aborted", "AbortError"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}
async function retryMetadataRead(signal, operation) {
	try {
		return await operation();
	} catch (error) {
		if (!retryableMetadataError(error) || signal.aborted) throw error;
		const providerDelay = error.failure.providerRetryAfterMs;
		await abortableDelay(providerDelay === void 0 ? metadataRetryBaseDelayMs + Math.floor(Math.random() * 41) : Math.min(providerDelay, maxProviderRetryDelayMs), signal);
		return operation();
	}
}
function withDeadline(signal, timeoutMs) {
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	return {
		timeoutSignal,
		signal: signal === void 0 ? timeoutSignal : AbortSignal.any([signal, timeoutSignal])
	};
}
async function readLimitedText(response, maxBytes, label, signal) {
	const declaredLength = Number(response.headers.get("content-length"));
	if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
		const cancelled = response.body?.cancel().catch(() => void 0);
		if (!signal) await cancelled;
		throw new QoderLlmError(`${label} exceeded its response size limit.`, "MALFORMED_RESPONSE");
	}
	if (!response.body) return "";
	const reader = response.body.getReader();
	const cancel = () => {
		reader.cancel().catch(() => void 0);
	};
	signal?.addEventListener("abort", cancel, { once: true });
	const decoder = new TextDecoder();
	let bytes = 0;
	let text = "";
	try {
		signal?.throwIfAborted();
		while (true) {
			const { done, value } = await reader.read();
			signal?.throwIfAborted();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > maxBytes) throw new QoderLlmError(`${label} exceeded its response size limit.`, "MALFORMED_RESPONSE");
			text += decoder.decode(value, { stream: true });
		}
		return text + decoder.decode();
	} finally {
		signal?.removeEventListener("abort", cancel);
		if (signal) cancel();
		else await reader.cancel().catch(() => void 0);
		reader.releaseLock();
	}
}
async function readModelErrorBody(response, signal, retryUnauthorized) {
	if (response.status === 401 && retryUnauthorized) {
		response.body?.cancel().catch(() => void 0);
		signal.throwIfAborted();
		return "";
	}
	const diagnosticSignal = response.status === 401 || response.status === 403 ? withDeadline(signal, modelAuthErrorBodyTimeoutMs).signal : signal;
	try {
		return (await readLimitedText(response, defaultMaxErrorBytes, "Qoder model error response", diagnosticSignal)).trim();
	} catch {
		signal.throwIfAborted();
		return "";
	}
}
var SingleFlight = class {
	flights = /* @__PURE__ */ new Map();
	run(key, signal, start, abortedError) {
		if (signal?.aborted) return Promise.reject(abortedError());
		let flight = this.flights.get(key);
		if (flight === void 0 || flight.controller.signal.aborted) {
			const controller = new AbortController();
			const created = {};
			created.controller = controller;
			created.settled = false;
			created.waiters = 0;
			created.promise = start(controller.signal).finally(() => {
				created.settled = true;
				if (this.flights.get(key) === created) this.flights.delete(key);
			});
			flight = created;
			this.flights.set(key, created);
		}
		flight.waiters++;
		return new Promise((resolve, reject) => {
			let finished = false;
			const finish = (callback) => {
				if (finished) return;
				finished = true;
				signal?.removeEventListener("abort", onAbort);
				flight.waiters--;
				if (flight.waiters === 0 && !flight.settled) {
					if (this.flights.get(key) === flight) this.flights.delete(key);
					flight.controller.abort("all callers aborted");
				}
				callback();
			};
			const onAbort = () => finish(() => reject(abortedError()));
			signal?.addEventListener("abort", onAbort, { once: true });
			flight.promise.then((value) => finish(() => resolve(value)), (error) => finish(() => reject(error)));
		});
	}
};
async function openApiJsonRequest(fetchImpl, options) {
	const method = options.method ?? (options.body !== void 0 ? "POST" : "GET");
	const timeoutMs = options.timeoutMs ?? 15e3;
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const requestSignal = options.signal === void 0 ? timeoutSignal : AbortSignal.any([options.signal, timeoutSignal]);
	const startedAt = performance.now();
	options.logger?.debug?.(`[Qoder ${options.operation}] Requesting`, {
		url: redactLogUrl(options.url),
		method
	});
	try {
		const headers = {
			accept: "application/json",
			"user-agent": options.userAgent ?? defaultUserAgent,
			"cosy-version": qoderIdeVersion,
			"cosy-machineos": qoderMachineOs(),
			"cosy-clienttype": "5",
			...options.headers
		};
		if (options.token) headers.authorization = `Bearer ${options.token}`;
		let bodyText;
		if (options.body !== void 0) {
			headers["content-type"] = "application/json";
			bodyText = typeof options.body === "string" ? options.body : JSON.stringify(options.body);
		}
		const response = await fetchImpl(options.url, {
			method,
			headers,
			body: bodyText,
			signal: requestSignal
		});
		options.logger?.debug?.(`[Qoder ${options.operation}] Request completed`, {
			status: response.status,
			statusText: response.statusText,
			durationMs: Math.round(performance.now() - startedAt),
			...qoderRequestId(response.headers) === void 0 ? {} : { requestId: qoderRequestId(response.headers) }
		});
		const text = await readLimitedText(response, response.ok ? defaultMaxJsonBytes : defaultMaxErrorBytes, `Qoder ${options.operation} response`);
		if (!response.ok) {
			options.logger?.error?.(`[Qoder ${options.operation}] Request failed`, redactLogPayload(text));
			throw qoderHttpError(`Failed to execute Qoder ${options.operation} with status ${response.status}.`, response);
		}
		let data;
		try {
			data = JSON.parse(text);
		} catch {
			options.logger?.error?.(`[Qoder ${options.operation}] Invalid JSON response`, redactLogPayload(text));
			throw new QoderLlmError(`Failed to parse Qoder ${options.operation} JSON response`, "MALFORMED_RESPONSE");
		}
		if (options.logCategory) logParsedResponse(options.logger, options.logCategory, data);
		return data;
	} catch (error) {
		if (error instanceof QoderLlmError) throw error;
		if (options.signal?.aborted) throw new QoderLlmError(`Qoder ${options.operation} request was aborted.`, "ABORTED");
		if (timeoutSignal.aborted) throw new QoderLlmError(`Qoder ${options.operation} request timed out.`, "TIMEOUT");
		throw new QoderLlmError(`Qoder ${options.operation} network request failed.`, "TRANSPORT", { cause: error });
	}
}
//#endregion
//#region src/qoder/transport/auth.ts
/** PAT exchange and in-memory Qoder job-token lifecycle. */
const expiryBufferMs = 300 * 1e3;
const defaultExpiryMs = 1440 * 60 * 1e3;
const defaultAuthTimeoutMs = 15e3;
const defaultOrganizationTagsTimeoutMs = 3e3;
/** Match qodercli's seconds/milliseconds compatibility, preferring absolute expiry. */
function jobTokenExpiry(data, now = Date.now()) {
	const absolute = data.expires_at ?? data.expiresAt ?? data.expire_time ?? data.expireTime;
	if (absolute !== void 0) {
		const parsed = typeof absolute === "string" ? Date.parse(absolute) : absolute > 0xe8d4a51000 ? absolute : absolute * 1e3;
		if (Number.isFinite(parsed)) return parsed;
	}
	const relative = data.expires_in;
	if (typeof relative === "number" && Number.isFinite(relative) && relative > 0) return now + (relative > 86400 ? relative : relative * 1e3);
	return now + defaultExpiryMs;
}
function abortedError() {
	return new QoderLlmError("Qoder authentication was aborted.", "ABORTED");
}
async function waitForFlight(promise, signal) {
	if (signal === void 0) return promise;
	return new Promise((resolve, reject) => {
		const onAbort = () => reject(abortedError());
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
		if (signal.aborted) onAbort();
	});
}
var QoderAuthManager = class {
	cache = /* @__PURE__ */ new Map();
	inFlight = /* @__PURE__ */ new Map();
	epochs = /* @__PURE__ */ new Map();
	nextVersion = 0;
	fetchImpl;
	timeoutMs;
	organizationTagsTimeoutMs;
	resolveMachineId;
	resolveMachineIdentity;
	region;
	logger;
	constructor(options = {}) {
		this.fetchImpl = options.fetch ?? globalThis.fetch;
		this.timeoutMs = options.timeoutMs ?? defaultAuthTimeoutMs;
		this.organizationTagsTimeoutMs = options.organizationTagsTimeoutMs ?? defaultOrganizationTagsTimeoutMs;
		this.region = options.region ?? "global";
		this.resolveMachineId = options.resolveMachineId ?? (() => getMachineId(qoderMachineIdPaths(regionOf(this.region))));
		this.resolveMachineIdentity = () => resolveQoderMachineIdentity(options);
		this.logger = options.logger;
	}
	clear(pat) {
		if (pat) this.invalidate(`${this.region}:${opaqueCredentialKey(pat)}`);
		else for (const key of /* @__PURE__ */ new Set([...this.cache.keys(), ...this.inFlight.keys()])) this.invalidate(key);
	}
	invalidate(key) {
		this.epochs.set(key, (this.epochs.get(key) ?? 0) + 1);
		this.cache.delete(key);
		const flight = this.inFlight.get(key);
		if (flight) {
			this.inFlight.delete(key);
			flight.controller.abort("credential invalidated");
		}
	}
	/** Recover a rejected credential once; concurrent rejections share the exchange. */
	async refreshCredentials(pat, rejected, signal) {
		if (signal?.aborted) throw abortedError();
		const key = `${this.region}:${opaqueCredentialKey(pat)}`;
		const current = this.cache.get(key)?.creds;
		if (current && current !== rejected) return current;
		this.cache.delete(key);
		if (this.inFlight.get(key)) return this.getCredentials(pat, signal);
		this.invalidate(key);
		return this.getCredentials(pat, signal);
	}
	async getCredentials(pat, signal) {
		if (!pat || typeof pat !== "string") throw new QoderLlmError("Qoder Personal Access Token is missing or invalid. Configure Qoder in the Qoder settings page.", "MISSING_CREDENTIAL");
		if (signal?.aborted) throw abortedError();
		const cacheKey = `${this.region}:${opaqueCredentialKey(pat)}`;
		const cached = this.cache.get(cacheKey);
		if (cached) {
			const lifetime = cached.expiresAt - cached.issuedAt;
			const buffer = Math.min(expiryBufferMs, Math.max(0, lifetime / 5));
			if (cached.expiresAt > Date.now() + buffer) return cached.creds;
		}
		let entry = this.inFlight.get(cacheKey);
		if (entry === void 0 || entry.controller.signal.aborted) {
			const controller = new AbortController();
			const created = {};
			created.controller = controller;
			created.waiters = 0;
			created.settled = false;
			created.timeout = setTimeout(() => controller.abort("authentication timeout"), this.timeoutMs);
			const epoch = this.epochs.get(cacheKey) ?? 0;
			created.promise = this.exchangeAndResolve(pat, controller.signal, () => clearTimeout(created.timeout), epoch).catch((error) => {
				const stale = this.cache.get(cacheKey);
				if (error instanceof QoderLlmError && (error.code === "TRANSPORT" || error.code === "TIMEOUT" || error.code === "SERVER") && stale && stale.expiresAt > Date.now() && (this.epochs.get(cacheKey) ?? 0) === epoch && !controller.signal.aborted) return stale.creds;
				throw error;
			}).finally(() => {
				created.settled = true;
				clearTimeout(created.timeout);
				if (this.inFlight.get(cacheKey) === created) this.inFlight.delete(cacheKey);
			});
			entry = created;
			this.inFlight.set(cacheKey, entry);
		}
		entry.waiters++;
		try {
			return await waitForFlight(entry.promise, signal);
		} finally {
			entry.waiters--;
			if (entry.waiters === 0 && !entry.settled) {
				if (this.inFlight.get(cacheKey) === entry) this.inFlight.delete(cacheKey);
				entry.controller.abort("all callers aborted");
			}
		}
	}
	async exchangeAndResolve(pat, signal, onAuthenticated, epoch) {
		const [resolvedMachineID, machineIdentity] = await awaitWithAbort(Promise.all([this.resolveMachineId(), this.resolveMachineIdentity()]), signal, abortedError);
		const machineID = resolvedMachineID.trim();
		if (signal.aborted) throw abortedError();
		const data = await openApiJsonRequest(this.fetchImpl, {
			url: getQoderExchangeUrl(this.region),
			body: {
				personal_token: pat,
				...machineID && machineID !== "unknown" ? { machine_id: machineID } : {},
				...machineIdentityParams(machineIdentity)
			},
			signal,
			timeoutMs: this.timeoutMs,
			logger: this.logger,
			operation: "Auth",
			logCategory: "auth.exchange"
		});
		const jobToken = [
			data.token,
			data.device_token,
			data.access_token
		].find((value) => typeof value === "string" && value.length > 0);
		if (!jobToken) throw new QoderLlmError("Qoder PAT exchange returned no job token.", "AUTH");
		const expiresAt = jobTokenExpiry(data);
		const creds = {
			...await this.credentialsForToken(jobToken, machineID, signal, onAuthenticated, machineIdentity),
			expiresAt,
			version: ++this.nextVersion
		};
		const cacheKey = `${this.region}:${opaqueCredentialKey(pat)}`;
		if ((this.epochs.get(cacheKey) ?? 0) !== epoch || signal.aborted) throw abortedError();
		this.cache.set(cacheKey, {
			creds,
			expiresAt,
			issuedAt: Date.now()
		});
		return creds;
	}
	/** Both PAT exchange and browser authorization use the same verified subscriber identity. */
	async credentialsForToken(jobToken, machineID, signal, onAuthenticated = () => {}, machineIdentity) {
		const identity = normalizeMachineIdentity(machineIdentity);
		const userInfo = await retryMetadataRead(signal, () => this.fetchUserInfo(jobToken, signal, identity));
		if (signal.aborted) throw abortedError();
		onAuthenticated();
		const creds = {
			userID: userInfo.userID,
			authToken: jobToken,
			name: userInfo.name || "Qoder User",
			email: userInfo.email,
			machineID,
			...identity,
			...userInfo.organizationId === void 0 ? {} : { organizationId: userInfo.organizationId },
			...userInfo.organizationTags === void 0 ? {} : { organizationTags: userInfo.organizationTags },
			...userInfo.dataPolicyAgreed === void 0 ? {} : { dataPolicyAgreed: userInfo.dataPolicyAgreed }
		};
		if (creds.organizationId && creds.organizationTags === void 0) {
			const tags = await this.fetchOrganizationTags(jobToken, creds.organizationId, signal);
			if (tags !== void 0) creds.organizationTags = tags;
		}
		if (signal.aborted) throw abortedError();
		return creds;
	}
	async fetchUserInfo(jobToken, signal, machineIdentity) {
		const userInfoUrl = new URL(getQoderUserInfoUrl(this.region));
		for (const [key, value] of Object.entries(machineIdentityParams(machineIdentity))) userInfoUrl.searchParams.set(key, value);
		const info = await openApiJsonRequest(this.fetchImpl, {
			url: userInfoUrl.toString(),
			token: jobToken,
			signal,
			timeoutMs: this.timeoutMs,
			logger: this.logger,
			operation: "UserInfo",
			logCategory: "auth.user-info"
		});
		const userID = [
			info.id,
			info.user_id,
			info.uid
		].find((value) => typeof value === "string" && value.length > 0);
		const organizationId = [
			info.orgId,
			info.organization_id,
			info.organizationId,
			info.organization?.org_id,
			info.organization?.orgId,
			info.organization?.id
		].find((value) => typeof value === "string" && value.length > 0);
		if (!userID) throw new QoderLlmError("Qoder identity lookup returned no user id.", "AUTH");
		const organizationTags = Array.isArray(info.organization_tags) ? info.organization_tags.filter((tag) => typeof tag === "string") : void 0;
		return {
			userID,
			email: info.email ?? "",
			name: info.name ?? info.username ?? "",
			...organizationId ? { organizationId } : {},
			...organizationTags === void 0 ? {} : { organizationTags },
			...typeof info.data_policy_agreed === "boolean" ? { dataPolicyAgreed: info.data_policy_agreed } : {}
		};
	}
	async fetchOrganizationTags(jobToken, organizationId, signal) {
		const timeout = AbortSignal.timeout(this.organizationTagsTimeoutMs);
		const lookupSignal = AbortSignal.any([signal, timeout]);
		try {
			const { tags } = await retryMetadataRead(lookupSignal, () => openApiJsonRequest(this.fetchImpl, {
				url: `${resolveQoderEndpoints(this.region).openApiUrl}/api/v1/organizations/${encodeURIComponent(organizationId)}/tags`,
				token: jobToken,
				signal: lookupSignal,
				timeoutMs: this.organizationTagsTimeoutMs,
				logger: this.logger,
				operation: "OrganizationTags"
			}));
			return Array.isArray(tags) ? tags.filter((tag) => typeof tag === "string") : [];
		} catch (error) {
			if (signal.aborted) throw error;
			this.logger?.warn?.("[Qoder Auth] Organization tags unavailable; retaining subscriber organization.");
			return;
		}
	}
};
//#endregion
//#region src/qoder/transport/catalog-reader.ts
async function fetchQoderModels(credentials, options = {}) {
	const url = getQoderModelListUrl(options.region, { outerProviders: options.outerProviders });
	const fetchImpl = options.fetch ?? globalThis.fetch;
	const startedAt = performance.now();
	const deadline = withDeadline(options.signal, options.timeoutMs ?? 15e3);
	options.logger?.debug?.("[Qoder Models] Requesting model catalog", { url });
	try {
		const response = await fetchImpl(url, {
			method: "GET",
			headers: {
				accept: "application/json",
				...buildAuthHeaders(null, url, credentials)
			},
			signal: deadline.signal
		});
		options.logger?.debug?.("[Qoder Models] Catalog request completed", {
			url,
			status: response.status,
			durationMs: Math.round(performance.now() - startedAt),
			...qoderRequestId(response.headers) === void 0 ? {} : { requestId: qoderRequestId(response.headers) }
		});
		const text = await readLimitedText(response, response.ok ? defaultMaxJsonBytes : defaultMaxErrorBytes, "Qoder model discovery response");
		if (!response.ok) {
			options.logger?.error?.("[Qoder Models] Catalog request failed", redactLogPayload(text));
			throw qoderHttpError(`Qoder model discovery failed with HTTP status ${response.status}.`, response);
		}
		let payload;
		try {
			payload = JSON.parse(text);
		} catch {
			throw new QoderLlmError("Qoder model discovery returned invalid JSON.", "MALFORMED_RESPONSE");
		}
		const models = normalizeQoderModels(payload, (conflict) => {
			options.logger?.warn?.("[Qoder Models] Conflicting catalog defaults; using fallback", { conflict });
		}, { includeEnterpriseByok: options.includeEnterpriseByok });
		if (models.length === 0) throw new QoderLlmError("Qoder model discovery returned no enabled models.", "EMPTY_RESPONSE");
		return models;
	} catch (error) {
		if (error instanceof QoderLlmError) throw error;
		if (options.signal?.aborted) throw new QoderLlmError("Qoder model discovery was aborted.", "ABORTED");
		if (deadline.timeoutSignal.aborted) throw new QoderLlmError("Qoder model discovery timed out.", "TIMEOUT");
		options.logger?.error?.("[Qoder Models] Catalog network request failed", redactLogValue(error));
		throw new QoderLlmError("Qoder model discovery network request failed.", "TRANSPORT", { cause: error });
	}
}
//#endregion
//#region src/qoder/transport/wire/translate.ts
function unsupported(message) {
	return new QoderLlmError(message, "UNSUPPORTED_CONTENT");
}
function validateText(block) {
	if ((block.type === "text" || block.type === "reasoning") && typeof block.text !== "string") throw unsupported("Qoder text and reasoning content must contain a string text value.");
}
/** Keep multimodal tool results attached to their call. */
async function translateToolResultContent(blocks, context) {
	const supportedBlocks = blocks.map((block) => {
		if (block.type === "text" || block.type === "image") return block;
		throw unsupported(`Qoder tool results support text and images only; received ${String(block.type)} content.`);
	});
	const images = supportedBlocks.filter((block) => block.type === "image");
	if (images.length === 0) return { content: supportedBlocks.map((block) => block.type === "text" ? block.text : "").join("") };
	if (context.attachments !== void 0) enforceImageLimits(images, context.attachments);
	return { content: await Promise.all(supportedBlocks.map((block) => block.type === "image" ? resolveImagePart(block, context) : {
		type: "text",
		text: block.text
	})) };
}
/** Reject a batch that exceeds the deployment image policy before any upload work starts. */
function enforceImageLimits(images, attachments) {
	const limits = attachments.imageLimits;
	if (images.length > limits.maxImagesPerMessage) throw unsupported(`Qoder accepts at most ${limits.maxImagesPerMessage} images per message; received ${images.length}.`);
	let total = 0;
	for (const image of images) total += image.attachment.bytes;
	if (total > limits.maxMessageImageBytes) throw unsupported("Qoder message image content exceeds the configured total byte limit.");
}
/** Maximum encoded request-image size matching qodercli (3.75 MiB, <= 5 MiB after base64). */
const qoderMaxImageBytes = 3932160;
async function resolveImagePart(block, context) {
	const { attachments, uploader, credentials, signal } = context;
	if (attachments === void 0) throw new QoderLlmError("Qoder image input requires the DSH attachment service.", "ATTACHMENT");
	let image;
	try {
		const limits = attachments.imageLimits;
		const { width, height } = block.attachment;
		const scale = Math.min(1, Math.sqrt(limits.maxImagePixels / (width * height)), limits.maxImageDimension / width, limits.maxImageDimension / height);
		const maxImageBytes = Math.min(limits.maxImageBytes, qoderMaxImageBytes);
		const target = {
			width: Math.max(1, Math.floor(width * scale)),
			height: Math.max(1, Math.floor(height * scale)),
			maxBytes: maxImageBytes,
			maxImageBytes,
			imageTargetBytes: maxImageBytes
		};
		image = await attachments.readImageRequest(block.attachment, target, signal);
	} catch (error) {
		if (signal?.aborted) throw new QoderLlmError("Qoder image preparation was aborted.", "ABORTED", { cause: error });
		if (error instanceof QoderLlmError) throw error;
		throw new QoderLlmError("Qoder could not prepare an image attachment.", "ATTACHMENT", { cause: error });
	}
	if (uploader !== void 0 && credentials !== void 0) return {
		type: "image_url",
		image_url: { url: await uploader.resolveImageUrl(image, credentials, signal) }
	};
	return {
		type: "image_url",
		image_url: { url: `data:${image.mediaType};base64,${Buffer.from(image.data).toString("base64")}` }
	};
}
function translateTools(tools) {
	return (tools ?? []).map((tool) => ({
		type: "function",
		function: {
			name: tool.name,
			description: tool.description,
			parameters: tool.parameters
		}
	}));
}
function isJsonObjectText(text) {
	try {
		const parsed = JSON.parse(text);
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
	} catch {
		return false;
	}
}
/**
* Ensure historical tool-call arguments carry a valid JSON object string.
*
* Truncated or malformed arguments left behind by interrupted generations
* cause upstream model endpoints to reject subsequent turns, so invalid,
* empty, or non-object payloads fall back to `'{}'`.
*/
function sanitizeToolCallArguments(raw) {
	if (isJsonObjectText(raw)) return raw;
	const trimmed = raw.trim();
	if (trimmed.length > 0 && trimmed !== raw && isJsonObjectText(trimmed)) return trimmed;
	return "{}";
}
/** Read a named property from an untyped object, returning it only if present. */
function prop(obj, key) {
	return obj !== null && obj !== void 0 && typeof obj === "object" ? obj[key] : void 0;
}
/** Coerce a candidate value to a non-empty string tool call id, or `undefined`. */
function asCallId(value) {
	if (typeof value !== "string") return void 0;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : void 0;
}
function extractToolCallId(message, result) {
	return asCallId(prop(result, "toolCallId")) ?? asCallId(prop(message, "toolCallId")) ?? asCallId(prop(message, "tool_call_id")) ?? asCallId(prop(message.source, "kind") === "tool" ? prop(message.source, "callId") : void 0);
}
function consumeToolCallId(message, result, pendingIds, fallbackIndex) {
	const explicit = extractToolCallId(message, result);
	if (explicit !== void 0) {
		const idx = pendingIds.indexOf(explicit);
		if (idx !== -1) pendingIds.splice(idx, 1);
		return explicit;
	}
	return pendingIds.shift() ?? `call_unknown_${fallbackIndex}`;
}
/** Validate the entire batch without reading attachments or resolving credentials. */
function validateMessageShapes(messages, attachments) {
	let hasImages = false;
	const validateImages = (blocks) => {
		const images = blocks.filter((block) => block.type === "image");
		hasImages ||= images.length > 0;
		if (attachments) enforceImageLimits(images, attachments);
	};
	for (const message of messages) {
		if (![
			"system",
			"user",
			"assistant",
			"tool"
		].includes(message.role) || !Array.isArray(message.content)) throw unsupported("Qoder received an unsupported message shape.");
		const results = message.content.filter((block) => block.type === "tool-result");
		for (const result of results) {
			if (!Array.isArray(result.content) || result.content.some((block) => block.type !== "text" && block.type !== "image")) throw unsupported("Qoder tool results support text and images only.");
			for (const block of result.content) validateText(block);
			validateImages(result.content);
		}
		const blocks = message.content.filter((block) => block.type !== "tool-result");
		for (const block of blocks) {
			validateText(block);
			if (block.type === "tool-call") {
				if (message.role !== "assistant") throw unsupported("Qoder tool-call content is valid only in assistant messages.");
				if (asCallId(block.id) === void 0 || typeof block.name !== "string" || block.name.trim().length === 0 || typeof block.arguments !== "string") throw unsupported("Qoder tool-call content requires a non-empty string id and name, and string arguments.");
			}
			if (message.role === "tool" && block.type !== "text" && block.type !== "image") throw unsupported("Qoder tool results support text and images only.");
			if (block.type === "image" && message.role !== "user" && message.role !== "tool") throw unsupported("Qoder image content is valid only in user and tool messages.");
			if (![
				"text",
				"image",
				"reasoning",
				"tool-call"
			].includes(block.type)) throw unsupported(`Qoder does not support ${String(block.type)} content.`);
		}
		validateImages(blocks);
	}
	return hasImages;
}
const maxRequestImages = 50;
const omittedImage = {
	type: "text",
	text: "[media removed: request limit]"
};
const turnMessages = /* @__PURE__ */ new WeakMap();
function messagesForTurnIdentity(messages) {
	return turnMessages.get(messages) ?? messages;
}
/** Retain host metadata and original image counts outside the outgoing body. */
function projectUserMessages(messages) {
	const users = [];
	for (const message of messages) {
		if (message.role !== "user") continue;
		const parts = [];
		let hasToolResults = false;
		let hasImage = false;
		let text = "";
		for (const block of message.content) {
			if (block.type === "tool-result") hasToolResults = true;
			if (block.type === "text") {
				text += block.text;
				parts.push({
					type: "text",
					text: block.text
				});
			}
			if (block.type === "image") {
				hasImage = true;
				parts.push({ type: "image_url" });
			}
		}
		if (hasToolResults && !hasImage && text.trim().length === 0) continue;
		const source = message.source;
		const sourceKind = source && typeof source === "object" && "kind" in source && typeof source.kind === "string" ? source.kind : void 0;
		users.push({
			role: "user",
			content: hasImage ? parts : text,
			id: message.id,
			sourceKind
		});
	}
	return users;
}
function limitRequestImages(messages, onTrimmed) {
	let original = 0;
	for (const message of messages) for (const block of message.content) {
		if (block.type === "image") original++;
		if (block.type === "tool-result") {
			for (const item of block.content) if (item.type === "image") original++;
		}
	}
	if (original <= maxRequestImages) return messages;
	const removed = original - maxRequestImages;
	let remaining = removed;
	const trim = (blocks, toolResult) => {
		if (remaining === 0 || blocks.length === 0) return blocks;
		const remainingBefore = remaining;
		const kept = [];
		for (const block of blocks) if (block.type === "image" && remaining > 0) {
			remaining--;
			if (toolResult) kept.push(omittedImage);
		} else kept.push(block);
		if (!toolResult && remaining < remainingBefore && !kept.some((block) => block.type === "image" || block.type === "text" && block.text.length > 0)) return [omittedImage];
		return kept;
	};
	const limited = messages.map((message) => {
		if (remaining === 0) return message;
		const results = [];
		const siblings = [];
		for (const block of message.content) if (block.type === "tool-result") results.push({
			...block,
			content: trim(block.content, true)
		});
		else siblings.push(block);
		return {
			...message,
			content: [...results, ...trim(siblings, message.role === "tool")]
		};
	});
	onTrimmed?.({
		original,
		retained: maxRequestImages,
		removed
	});
	return limited;
}
async function validateAndTranslateMessages(messages, systemPrompt, attachments, signal, pipeline) {
	const requestMessages = validateMessageShapes(messages, attachments) ? limitRequestImages(messages, pipeline?.onImagesTrimmed) : messages;
	const context = {
		attachments,
		signal,
		uploader: pipeline?.uploader,
		credentials: pipeline?.credentials
	};
	const preserveThinking = pipeline?.preserveThinking ?? true;
	const output = [];
	turnMessages.set(output, projectUserMessages(messages));
	let lastAssistantToolCallIds = [];
	if (typeof systemPrompt === "string" && systemPrompt.trim().length > 0) output.push({
		role: "system",
		content: systemPrompt
	});
	for (const message of requestMessages) {
		const toolResults = message.content.filter((block) => block.type === "tool-result");
		const nonToolBlocks = message.content.filter((block) => block.type !== "tool-result");
		if (toolResults.length > 0) {
			for (const result of toolResults) {
				const callId = consumeToolCallId(message, result, lastAssistantToolCallIds, output.length);
				output.push({
					role: "tool",
					tool_call_id: callId,
					...await translateToolResultContent(result.content, context)
				});
			}
			if (nonToolBlocks.length === 0) continue;
		}
		const contentBlocks = toolResults.length > 0 ? nonToolBlocks : message.content;
		if (message.role === "tool") {
			const callId = consumeToolCallId(message, void 0, lastAssistantToolCallIds, output.length);
			output.push({
				role: "tool",
				tool_call_id: callId,
				...await translateToolResultContent(contentBlocks, context)
			});
			continue;
		}
		let text = "";
		let reasoningText = "";
		const userContent = [];
		const pendingImages = [];
		let hasImage = false;
		const toolCalls = [];
		for (const block of contentBlocks) {
			if (block.type === "text") {
				text += block.text;
				if (message.role === "user" || toolResults.length > 0) userContent.push({
					type: "text",
					text: block.text
				});
				continue;
			}
			if (block.type === "image") {
				if (message.role !== "user") throw unsupported("Qoder image content is valid only in user and tool messages.");
				hasImage = true;
				pendingImages.push({
					slot: userContent.length,
					block
				});
				userContent.push(void 0);
				continue;
			}
			if (block.type === "tool-call") {
				toolCalls.push({
					id: String(block.id),
					type: "function",
					function: {
						name: block.name,
						arguments: sanitizeToolCallArguments(block.arguments)
					}
				});
				continue;
			}
			if (block.type === "reasoning") {
				if (message.role === "assistant") reasoningText += block.text;
				continue;
			}
		}
		if (message.role === "assistant") {
			const hasReasoning = preserveThinking && reasoningText.length > 0;
			if (!text && toolCalls.length === 0 && !hasReasoning) continue;
			if (toolCalls.length > 0) lastAssistantToolCallIds = toolCalls.map((tc) => tc.id);
			output.push({
				role: "assistant",
				content: text || " ",
				...toolCalls.length === 0 ? {} : { tool_calls: toolCalls },
				...hasReasoning ? { reasoning_content: reasoningText } : {}
			});
			continue;
		}
		if (pendingImages.length > 0) {
			if (attachments !== void 0) enforceImageLimits(pendingImages.map((pending) => pending.block), attachments);
			await Promise.all(pendingImages.map(async (pending) => {
				userContent[pending.slot] = await resolveImagePart(pending.block, context);
			}));
		}
		const wireRole = toolResults.length > 0 ? "user" : message.role;
		if (wireRole === "user" && !hasImage && text.trim().length === 0) continue;
		output.push({
			role: wireRole,
			content: hasImage ? userContent.filter((part) => part !== void 0) : text
		});
	}
	return output;
}
//#endregion
//#region src/qoder/transport/wire/turn-identity.ts
/**
* Per-turn Qoder request identity.
*
* A DSH turn issues one model request per reasoning step, so a single
* subscriber prompt becomes dozens of consecutive Qoder requests. Qoder's
* Credits panel aggregates consumption per agent run — the `business.id` a
* request reports — so every step of one turn must carry the same run identity
* while the next subscriber prompt opens a new one.
*
* Hosted calls use a captured host run as their authoritative boundary. The
* weakly owned identity survives history projections and standalone-cache eviction.
* Named standalone calls infer boundaries from subscriber messages. Requests
* without a DSH session use a scoped fixed-time window.
* Explicit auto review uses a separate scoped fixed-time window; other
* auxiliary calls always receive independent identities.
*
* For inputs without a durable message ID, identical text replacing an earlier
* occurrence during compaction can share the open record.
*
* @module dsh-qoder-worker/qoder/transport/wire/turn-identity
*/
const defaultMaxSessions = 64;
/** A conversation untouched for this long cannot still be mid-turn. */
const defaultIdleSessionTtlMs = 3600 * 1e3;
const defaultUnscopedWindowTtlMs = 300 * 1e3;
/** Extract text without including images. */
function wireMessageText(message) {
	const content = message.content;
	if (typeof content === "string") return content;
	if (content === null) return "";
	return content.map((part) => part.type === "text" ? part.text : "").join("");
}
function isSubscriberPrompt(message) {
	return message.role === "user" && (message.sourceKind === void 0 || message.sourceKind === "user");
}
function businessName(text) {
	return text.trim().slice(0, 10);
}
/** Use the latest subscriber prompt in the available projection. */
function latestPromptName(messages, fallback = "") {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message !== void 0 && isSubscriberPrompt(message)) return businessName(wireMessageText(message));
	}
	return businessName(fallback);
}
function openRun(now, sessionId, name) {
	return {
		requestSetId: crypto.randomUUID(),
		businessId: crypto.randomUUID(),
		beginAt: now,
		sessionId,
		businessName: name,
		stepCompleted: false
	};
}
function resolveRequest(run, requestId) {
	return {
		requestSetId: run.requestSetId,
		chatRecordId: requestId,
		businessId: run.businessId,
		beginAt: run.beginAt,
		businessStage: run.stepCompleted ? "processing" : "start",
		sessionId: run.sessionId,
		businessName: run.businessName,
		markStepCompleted: () => {
			run.stepCompleted = true;
		}
	};
}
/**
* Fingerprint of one message, used to count how often a turn has seen it.
*
* Text identifies a message, never an image URL: a published URL is re-signed as
* its cache entry expires, so a rotating URL would make the turn's own prompt
* look like new input and split the record. Image count still separates a
* message that carries images from one that does not.
*/
function messageFingerprint(message) {
	const hash = crypto.createHash("sha256");
	hash.update(message.role);
	hash.update("\0");
	const content = message.content;
	if (typeof content === "string") hash.update(content);
	else if (content !== null) {
		let images = 0;
		for (const part of content) if (part.type === "text") {
			hash.update("\0text\0");
			hash.update(part.text);
		} else images += 1;
		hash.update(`\0images=${images}`);
	}
	return hash.digest("hex").slice(0, 16);
}
/**
* Resolves the record identity of the turn one request belongs to.
*
* Standalone session state is bounded by `maxSessions`. Hosted state is weakly
* owned by its run handle, which the host and outstanding requests keep alive.
*/
var QoderTurnTracker = class {
	maxSessions;
	idleSessionTtlMs;
	unscopedWindowTtlMs;
	now;
	hosted = /* @__PURE__ */ new WeakMap();
	sessions = /* @__PURE__ */ new Map();
	aggregationWindows = /* @__PURE__ */ new Map();
	/** Process-local session mapping survives the bounded five-minute window cache. */
	aggregationSessionIds = /* @__PURE__ */ new Map();
	constructor(options = {}) {
		this.maxSessions = options.maxSessions ?? defaultMaxSessions;
		this.idleSessionTtlMs = options.idleSessionTtlMs ?? defaultIdleSessionTtlMs;
		this.unscopedWindowTtlMs = options.unscopedWindowTtlMs ?? defaultUnscopedWindowTtlMs;
		this.now = options.now ?? (() => Date.now());
		if (!Number.isFinite(this.unscopedWindowTtlMs) || this.unscopedWindowTtlMs <= 0) throw new Error("unscopedWindowTtlMs must be a positive finite number");
	}
	/**
	* Resolves the full wire identity for one Qoder request.
	*
	* Coordinates `request_set_id`, `chat_record_id`, and `business` metadata so
	* that requests within one subscriber turn share a single agent run and
	* consumption record.
	*/
	resolveTurnIdentity(sessionId, messages, kind = "conversation", requestId = crypto.randomUUID(), modelKey, hostRun, resolveOptions = {}) {
		const now = this.now();
		if (kind === "auto-review" && resolveOptions.scope !== void 0) return this.resolveAggregationWindow(JSON.stringify([
			"auto-review",
			resolveOptions.scope,
			sessionId ?? null
		]), modelKey ?? "", requestId, messages, now, resolveOptions.sessionId);
		if (kind === "conversation" && !sessionId && hostRun === void 0 && resolveOptions.scope !== void 0) return this.resolveAggregationWindow(resolveOptions.scope, modelKey ?? "", requestId, messages, now);
		if (kind !== "conversation" || !sessionId) return resolveRequest(openRun(now, resolveOptions.sessionId ?? crypto.randomUUID(), latestPromptName(messages, resolveOptions.fallbackBusinessName)), requestId);
		if (hostRun !== void 0) return this.resolveHosted(hostRun, sessionId, requestId, modelKey, now, resolveOptions, messages);
		let state = this.sessions.get(sessionId);
		if (state === void 0) {
			state = {
				claimed: /* @__PURE__ */ new Map(),
				lastTouchedAt: now,
				currentModel: modelKey,
				sessionId: resolveOptions.sessionId ?? crypto.randomUUID()
			};
			this.claimSession(sessionId, state);
		} else {
			state.lastTouchedAt = now;
			this.sessions.delete(sessionId);
			this.sessions.set(sessionId, state);
		}
		const modelChanged = state.currentModel !== void 0 && modelKey !== void 0 && state.currentModel !== modelKey;
		if (modelKey !== void 0) state.currentModel = modelKey;
		const present = /* @__PURE__ */ new Map();
		let opening;
		for (const message of messages) {
			if (!isSubscriberPrompt(message)) continue;
			const id = message.id;
			const key = id ? `id:${id}` : `text:${messageFingerprint(message)}`;
			const seen = present.get(key) ?? 0;
			if (id && seen > 0) continue;
			const count = seen + 1;
			present.set(key, count);
			if (count > (state.claimed.get(key) ?? 0)) opening = message;
		}
		state.claimed = present;
		if (state.currentRun === void 0 || opening !== void 0 || modelChanged) {
			const name = opening === void 0 ? latestPromptName(messages, resolveOptions.fallbackBusinessName) : businessName(wireMessageText(opening));
			state.currentRun = openRun(now, state.sessionId, name);
		}
		return resolveRequest(state.currentRun, requestId);
	}
	/** Host boundaries are authoritative; message projections cannot open a new run. */
	resolveHosted(run, scope, requestId, modelKey, now, resolveOptions, messages) {
		let scopes = this.hosted.get(run);
		if (scopes === void 0) {
			scopes = /* @__PURE__ */ new Map();
			this.hosted.set(run, scopes);
		}
		const previous = scopes.get(scope);
		const modelChanged = previous?.modelKey !== void 0 && modelKey !== void 0 && previous.modelKey !== modelKey;
		if (previous !== void 0 && !modelChanged) {
			if (modelKey !== void 0) previous.modelKey = modelKey;
			return resolveRequest(previous.run, requestId);
		}
		const opened = openRun(now, previous?.run.sessionId ?? resolveOptions.sessionId ?? crypto.randomUUID(), latestPromptName(messages, resolveOptions.fallbackBusinessName));
		scopes.set(scope, {
			modelKey,
			run: opened
		});
		return resolveRequest(opened, requestId);
	}
	/**
	* Record id shared by every step of `sessionId`'s current turn.
	*
	* `null` means the request carries no session identity, so no conversation
	* identity can be derived and the caller must fall back to a per-request id.
	*/
	resolveTurnRecordId(sessionId, messages, kind = "conversation") {
		if (sessionId === void 0 || sessionId.length === 0) return null;
		return this.resolveTurnIdentity(sessionId, messages, kind).requestSetId;
	}
	/**
	* Agent-run identity the Qoder service reports consumption against.
	*
	* The official client stamps one `business.id` per agent run and keeps it for
	* every request that run makes, which is what makes one subscriber turn one
	* consumption record. A request outside any conversation still gets its own.
	*/
	resolveBusinessId(sessionId, messages, kind = "conversation") {
		const identity = this.resolveTurnIdentity(sessionId, messages, kind);
		return {
			businessId: identity.businessId,
			beginAt: identity.beginAt
		};
	}
	/** Forget one standalone session. Hosted state follows its run handle lifetime. */
	forget(sessionId) {
		this.sessions.delete(sessionId);
	}
	/** Forget every session. */
	clear() {
		this.sessions.clear();
		this.aggregationWindows.clear();
		this.aggregationSessionIds.clear();
		this.hosted = /* @__PURE__ */ new WeakMap();
	}
	/** Resolve a fixed five-minute identity window for fallback or review calls. */
	resolveAggregationWindow(scope, modelKey, requestId, messages, now, wireSessionId) {
		const key = `${scope}\0${modelKey}`;
		const previous = this.aggregationWindows.get(key);
		if (previous !== void 0 && now < previous.expiresAt) return resolveRequest(previous.run, requestId);
		let sessionId = this.aggregationSessionIds.get(key);
		if (sessionId === void 0) {
			sessionId = wireSessionId ?? crypto.randomUUID();
			this.aggregationSessionIds.set(key, sessionId);
		}
		const run = openRun(now, sessionId, latestPromptName(messages));
		const window = {
			expiresAt: now + this.unscopedWindowTtlMs,
			run
		};
		this.aggregationWindows.set(key, window);
		this.evictAggregationWindows(now);
		return resolveRequest(run, requestId);
	}
	/** Prune only expired windows; an active window must survive scope pressure. */
	evictAggregationWindows(now) {
		for (const [key, window] of this.aggregationWindows) if (window.expiresAt <= now) this.aggregationWindows.delete(key);
	}
	claimSession(sessionId, state) {
		this.sessions.set(sessionId, state);
		this.evict();
	}
	/**
	* Keep the recorded sessions bounded.
	*
	* A conversation untouched for longer than the idle TTL cannot still be
	* running a turn, so it is dropped first and dropping it cannot split a
	* record. Sessions are ordered by last touch, which makes that idle set the
	* prefix of the map, so in practice this deletes from the coldest end; the TTL
	* only changes the outcome if the clock moves backwards. Once every recorded
	* conversation is more recent than the TTL, the ceiling drops the coldest one,
	* which can split the turn that conversation was running.
	*/
	evict() {
		const idleBefore = this.now() - this.idleSessionTtlMs;
		for (const [id, state] of this.sessions) {
			if (this.sessions.size <= this.maxSessions) return;
			if (state.lastTouchedAt <= idleBefore) this.sessions.delete(id);
		}
		while (this.sessions.size > this.maxSessions) {
			const oldest = this.sessions.keys().next();
			if (oldest.done === true) return;
			this.sessions.delete(oldest.value);
		}
	}
};
//#endregion
//#region src/qoder/transport/wire/prepare.ts
/** One tracker preserves agent-run identity across both model protocols. */
const qoderTurnTracker = new QoderTurnTracker();
/**
* Process-local mapping from a DSH conversation to Qoder's UUID session id.
*
* The upstream wire value must be a UUID rather than a provider-readable hash,
* while model and image capabilities still need to resolve the same DSH session
* to the same value. A restarted DSH process starts a new upstream session.
*/
const qoderSessionIds = /* @__PURE__ */ new Map();
/** Shared subscriber-and-region-scoped conversation identity for model and image requests. */
function qoderSessionId(userId, sessionId, identityScope = "") {
	if (sessionId === void 0 || sessionId.length === 0) return crypto.randomUUID();
	const key = JSON.stringify([
		identityScope,
		userId,
		sessionId
	]);
	const existing = qoderSessionIds.get(key);
	if (existing !== void 0) return existing;
	const created = crypto.randomUUID();
	qoderSessionIds.set(key, created);
	return created;
}
function callKind(options) {
	if (String(options.purpose) === "auto-review") return "auto-review";
	return options.purpose === void 0 ? "conversation" : "auxiliary";
}
function validateQoderRequestShape(options, model, attachments) {
	const hasImages = validateMessageShapes(options.messages, attachments);
	if (options.reasoningEffort !== void 0) {
		const effort = String(options.reasoningEffort);
		if (!model?.reasoningEfforts?.some((candidate) => candidate.id === effort)) throw new QoderLlmError(`Qoder model "${options.model}" does not advertise reasoning effort "${effort}".`, "UNSUPPORTED_REASONING_EFFORT");
	}
	if (hasImages && model?.supportsImages !== true) throw new QoderLlmError(`Qoder model "${options.model}" does not advertise image input.`, "UNSUPPORTED_CONTENT");
}
const dshIdentityLine = /^You are an AI agent powered by DeepSeek Harness\.?(?=[ \t]*(?:\r?\n|$))/;
const qoderIdentityLine = "You are an AI coding assistant using a model served by Qoder.";
function shouldReplaceSystemPrompt(options, pipeline) {
	if (pipeline?.replaceSystemPrompt === false) return false;
	return callKind(options) === "conversation" || String(options.purpose) === "compaction";
}
async function translateQoderMessages(options, attachments, pipeline) {
	const messages = await validateAndTranslateMessages(options.messages, options.system, attachments, options.signal, pipeline);
	if (!shouldReplaceSystemPrompt(options, pipeline)) return messages;
	for (const message of messages) if (message.role === "system" && typeof message.content === "string") message.content = message.content.replace(dshIdentityLine, qoderIdentityLine);
	return messages;
}
async function prepareQoderRequest(options, userId, translatedMessages, model, attachments, tracker = qoderTurnTracker, identityScope = "", hostRun) {
	if (!userId) throw new QoderLlmError("Qoder request identity is missing.", "AUTH");
	if (translatedMessages === void 0) validateQoderRequestShape(options, model);
	const messages = translatedMessages ?? await translateQoderMessages(options, attachments);
	const modelKey = options.model || "cmodel";
	const modelMaxTokens = model?.maxTokens ?? 32768;
	const maxTokens = Math.min(options.maxTokens ?? modelMaxTokens, modelMaxTokens);
	const isReasoning = options.reasoningEffort !== void 0 || (model?.isReasoning ?? false);
	const selectedTier = model === void 0 ? void 0 : selectedContextTier(model);
	const defaultContexts = Object.values(model?.contextOptions ?? {}).filter((option) => option.isDefault === true && typeof option.tokenCount === "number" && Number.isFinite(option.tokenCount) && option.tokenCount > 0);
	const contextConfig = model?.contextOptions === void 0 || selectedTier === void 0 && defaultContexts.length !== 1 ? void 0 : Object.fromEntries(Object.entries(model.contextOptions).map(([key, value]) => [key, {
		...value.tokenCount === void 0 ? {} : { token_count: value.tokenCount },
		...selectedTier === void 0 ? value.isDefault === void 0 ? {} : { is_default: value.isDefault } : { is_default: key === selectedTier.key }
	}]));
	const contextLength = selectedTier?.tokenCount ?? model?.contextWindow;
	let lastUserText = "";
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message?.role === "user") {
			lastUserText = wireMessageText(message);
			break;
		}
	}
	const requestId = crypto.randomUUID();
	const sessionIdParam = String(options.sessionId ?? "") || void 0;
	const wireSessionId = sessionIdParam === void 0 ? void 0 : qoderSessionId(userId, sessionIdParam, identityScope);
	const kind = callKind(options);
	const identity = tracker.resolveTurnIdentity(sessionIdParam === void 0 ? void 0 : JSON.stringify([
		identityScope,
		userId,
		sessionIdParam
	]), kind === "conversation" ? messagesForTurnIdentity(messages) : messages, kind, requestId, modelKey, hostRun, {
		scope: JSON.stringify([identityScope, userId]),
		...wireSessionId === void 0 ? {} : { sessionId: wireSessionId }
	});
	return {
		requestId,
		requestSetId: identity.requestSetId,
		chatRecordId: identity.chatRecordId,
		sessionId: identity.sessionId,
		taskId: "common",
		modelKey,
		modelSource: model?.source || "system",
		messages,
		tools: translateTools(options.tools),
		maxTokens,
		...contextLength === void 0 ? {} : { contextLength },
		...options.reasoningEffort === void 0 ? {} : { reasoningEffort: String(options.reasoningEffort) },
		isReasoning,
		...contextConfig === void 0 ? {} : { contextConfig },
		lastUserText,
		markStepCompleted: identity.markStepCompleted,
		business: {
			product: "cli",
			version: qoderIdeVersion,
			type: "agent",
			stage: identity.businessStage,
			id: identity.businessId,
			model_key: modelKey,
			name: identity.businessName,
			begin_at: identity.beginAt
		}
	};
}
const mediaTypeExtensions = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/webp": "webp",
	"image/gif": "gif"
};
function aborted$3() {
	return new QoderLlmError("Qoder image upload was aborted.", "ABORTED");
}
/** Encode one image as a single-field multipart payload using the Qoder boundary shape. */
function buildQoderImageMultipart(data, mediaType, boundaryId = crypto.randomUUID().replaceAll("-", "")) {
	const boundary = `----qodercli-${boundaryId}`;
	const extension = mediaTypeExtensions[mediaType] ?? "png";
	const header = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="image.${extension}"\r\nContent-Type: ${mediaType}\r\n\r\n`, "utf8");
	const footer = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
	return {
		body: Buffer.concat([
			header,
			Buffer.from(data),
			footer
		]),
		boundary
	};
}
/**
* Extract the durable object URL from a center upload response.
*
* @param payload - parsed response body.
* @returns the first usable absolute URL, or undefined when none is present.
*/
function readQoderImageUrl(payload) {
	if (payload === null || typeof payload !== "object") return void 0;
	const root = payload;
	const result = root.result;
	const data = root.data;
	const candidates = [
		root.url,
		result?.url,
		result?.oss_url,
		data?.url,
		data?.oss_url
	];
	for (const candidate of candidates) {
		if (typeof candidate !== "string") continue;
		const trimmed = candidate.trim();
		if (trimmed.length === 0) continue;
		if (!URL.canParse(trimmed)) continue;
		return trimmed;
	}
}
function dataUrl(image) {
	return `data:${image.mediaType};base64,${Buffer.from(image.data).toString("base64")}`;
}
/**
* Publishes request images to the Qoder center service and remembers the result.
*
* Publication never fails a model request: any upstream problem degrades to an
* inline data URL so the turn proceeds with the same content it would have
* carried before the pipeline existed.
*/
var QoderImageUploader = class {
	cache = /* @__PURE__ */ new Map();
	flights = new SingleFlight();
	fetchImpl;
	region;
	logger;
	timeoutMs;
	cacheTtlMs;
	cacheCapacity;
	maxConcurrency;
	refreshCredentials;
	now;
	active = 0;
	queue = [];
	constructor(options = {}) {
		this.fetchImpl = options.fetch ?? globalThis.fetch;
		this.region = options.region ?? "global";
		this.logger = options.logger;
		this.timeoutMs = options.timeoutMs ?? 3e4;
		this.cacheTtlMs = options.cacheTtlMs ?? 18e5;
		this.cacheCapacity = options.cacheCapacity ?? 512;
		this.maxConcurrency = options.maxConcurrency ?? 4;
		this.refreshCredentials = options.refreshCredentials;
		this.now = options.now ?? Date.now;
	}
	/**
	* Resolve the wire URL for one request image.
	*
	* @param image - request-encoded image produced by the DSH attachment store.
	* @param credentials - credentials authorizing the center exchange.
	* @param signal - optional caller cancellation.
	* @returns a center object URL, or an inline data URL when publication fails.
	* @throws QoderLlmError with code `ABORTED` only when the caller cancels.
	*/
	async resolveImageUrl(image, credentials, signal) {
		if (signal?.aborted) throw aborted$3();
		const key = this.cacheKey(image, credentials);
		const cached = this.cache.get(key);
		if (cached !== void 0) {
			if (cached.expiresAt > this.now()) {
				this.cache.delete(key);
				this.cache.set(key, cached);
				this.logger?.debug?.("[image-upload] cache hit", {
					url: cached.url,
					region: this.region,
					mediaType: image.mediaType,
					bytes: image.data.byteLength
				});
				return cached.url;
			}
			this.cache.delete(key);
		}
		return this.flights.run(key, signal, async (sharedSignal) => {
			const url = await this.publish(image, credentials, sharedSignal);
			if (url !== void 0) {
				this.remember(key, url);
				return url;
			}
			return dataUrl(image);
		}, aborted$3);
	}
	/**
	* Derive the deduplication identity for one request image.
	*
	* `variantId` is the attachment store's deterministic cache and upload index
	* over the attachment, the request policy, and the encoder parameters, so it
	* identifies these exact bytes without rehashing them. Region and subscriber
	* are included because a center object is never shared across either.
	*/
	cacheKey(image, credentials) {
		const hash = crypto.createHash("sha256");
		hash.update(getQoderImageUploadUrl(this.region));
		hash.update("\0");
		hash.update(credentials.userID);
		hash.update("\0");
		hash.update(image.mediaType);
		hash.update("\0");
		const variantId = typeof image.variantId === "string" ? image.variantId : "";
		if (variantId.length > 0) hash.update(variantId);
		else hash.update(crypto.createHash("sha256").update(Buffer.from(image.data)).digest("hex"));
		return hash.digest("hex");
	}
	remember(key, url) {
		this.cache.delete(key);
		this.cache.set(key, {
			url,
			expiresAt: this.now() + this.cacheTtlMs
		});
		while (this.cache.size > this.cacheCapacity) {
			const oldest = this.cache.keys().next();
			if (oldest.done === true) break;
			this.cache.delete(oldest.value);
		}
	}
	async withSlot(signal, operation) {
		if (signal.aborted) throw aborted$3();
		if (this.active >= this.maxConcurrency) {
			this.logger?.debug?.("[image-upload] queued", {
				region: this.region,
				active: this.active,
				queued: this.queue.length + 1
			});
			await new Promise((resolve, reject) => {
				const onAbort = () => {
					const index = this.queue.indexOf(release);
					if (index !== -1) this.queue.splice(index, 1);
					reject(aborted$3());
				};
				const release = () => {
					signal.removeEventListener("abort", onAbort);
					resolve();
				};
				signal.addEventListener("abort", onAbort, { once: true });
				this.queue.push(release);
			});
		} else this.active++;
		try {
			if (signal.aborted) throw aborted$3();
			return await operation();
		} finally {
			const next = this.queue.shift();
			if (next !== void 0) next();
			else this.active--;
		}
	}
	/** Attempt publication, returning undefined when the request must degrade. */
	async publish(image, credentials, signal) {
		return this.withSlot(signal, async () => {
			const first = await this.attempt(image, credentials, signal);
			if (first.url !== void 0) return first.url;
			if (!first.retryable || this.refreshCredentials === void 0) {
				this.warnDegraded(first.reason);
				return;
			}
			let refreshed;
			this.logger?.debug?.("[image-upload] refreshing credentials before retry", {
				region: this.region,
				reason: first.reason
			});
			try {
				refreshed = await this.refreshCredentials(credentials, signal);
			} catch (error) {
				if (signal.aborted) throw aborted$3();
				this.warnDegraded("credential refresh failed", error);
				return;
			}
			const second = await this.attempt(image, refreshed, signal);
			if (second.url !== void 0) return second.url;
			this.warnDegraded(second.reason);
		});
	}
	warnDegraded(reason, cause) {
		this.logger?.warn?.("[image-upload] upload failed, keeping base64 image", {
			region: this.region,
			reason
		}, ...cause === void 0 ? [] : [redactLogValue(cause)]);
	}
	async attempt(image, credentials, signal) {
		const requestId = crypto.randomUUID().replaceAll("-", "");
		const url = getQoderImageUploadUrl(this.region, requestId);
		const multipart = buildQoderImageMultipart(image.data, image.mediaType);
		const signedBody = Buffer.from(String(multipart.body.length), "utf8");
		const timeout = AbortSignal.timeout(this.timeoutMs);
		const requestSignal = AbortSignal.any([signal, timeout]);
		const startedAt = this.now();
		const details = {
			requestId,
			region: this.region,
			mediaType: image.mediaType,
			bytes: image.data.byteLength,
			timeoutMs: this.timeoutMs
		};
		this.logger?.debug?.("[image-upload] started", details);
		try {
			const response = await this.fetchImpl(url, {
				method: "PUT",
				headers: {
					...buildAuthHeaders(signedBody, url, credentials),
					"AI-CLIENT-TIMESTAMP": String(Math.floor(this.now() / 1e3)),
					"Content-Type": `multipart/form-data; boundary=${multipart.boundary}`,
					"Content-Length": String(multipart.body.length),
					"accept": "application/json"
				},
				body: new Uint8Array(multipart.body),
				signal: requestSignal
			});
			this.logger?.debug?.("[image-upload] response received", {
				requestId,
				status: response.status,
				elapsedMs: this.now() - startedAt
			});
			const text = await readLimitedText(response, defaultMaxJsonBytes, "Qoder image upload response");
			if (!response.ok) return {
				retryable: response.status === 401 || response.status === 403,
				reason: `HTTP ${response.status}`
			};
			let payload;
			try {
				payload = JSON.parse(text);
			} catch {
				return {
					retryable: false,
					reason: "invalid JSON response"
				};
			}
			const resolved = readQoderImageUrl(payload);
			if (resolved === void 0) return {
				retryable: false,
				reason: "response carried no image URL"
			};
			this.logger?.debug?.("[image-upload] succeeded", {
				...details,
				status: response.status,
				elapsedMs: this.now() - startedAt,
				url: resolved
			});
			return {
				url: resolved,
				retryable: false,
				reason: ""
			};
		} catch (error) {
			const failureDetails = {
				requestId,
				region: this.region,
				elapsedMs: this.now() - startedAt
			};
			if (signal.aborted) {
				this.logger?.debug?.("[image-upload] aborted", failureDetails);
				throw aborted$3();
			}
			if (timeout.aborted) {
				this.logger?.debug?.("[image-upload] timed out", failureDetails);
				return {
					retryable: false,
					reason: "upload timed out"
				};
			}
			this.logger?.debug?.("[image-upload] network failure", failureDetails, redactLogValue(error));
			return {
				retryable: false,
				reason: "network failure"
			};
		}
	}
};
//#endregion
//#region src/qoder/transport/account-reader.ts
const defaultUsageTtlMs = 6e4;
const defaultUsageTimeoutMs = 15e3;
function finiteNumber(value) {
	return typeof value === "number" && Number.isFinite(value) ? value : void 0;
}
function normalizePercentage(value) {
	const percentage = finiteNumber(value);
	if (percentage === void 0) return void 0;
	return percentage >= 0 && percentage <= 1 ? percentage * 100 : percentage;
}
function normalizeQuota(raw, preferCap = false) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return void 0;
	const obj = raw;
	const reportedTotal = finiteNumber(obj.total);
	const cap = finiteNumber(obj.cap);
	const used = finiteNumber(obj.used);
	const reportedRemaining = finiteNumber(obj.remaining);
	const total = (preferCap ? cap ?? reportedTotal : reportedTotal ?? cap) ?? (used !== void 0 && reportedRemaining !== void 0 ? finiteNumber(used + reportedRemaining) : void 0);
	const remaining = reportedRemaining ?? (total !== void 0 && used !== void 0 ? finiteNumber(Math.max(0, total - used)) : void 0);
	const reportedPercentage = normalizePercentage(obj.percentage);
	const percentage = reportedPercentage === void 0 ? total !== void 0 && total > 0 && used !== void 0 ? finiteNumber(used / total * 100) : void 0 : Number(reportedPercentage.toFixed(2));
	const available = asBoolean(obj.available);
	return {
		total,
		used,
		remaining,
		percentage,
		unit: asString(obj.unit) ?? "credits",
		available
	};
}
/**
* Normalize an epoch-millis (or parseable date string) expiry to ISO-8601.
*
* The provider uses the int64 maximum as a "never expires" sentinel, which is
* outside the `Date` range: an unusable value resolves to `undefined` instead
* of throwing, so one bad field cannot abort the whole account read.
*/
function normalizeExpiresAt(rawExpires) {
	if (rawExpires === void 0 || rawExpires === null) return void 0;
	const parsed = typeof rawExpires === "number" ? rawExpires : typeof rawExpires === "string" && rawExpires.length > 0 ? Date.parse(rawExpires) : NaN;
	if (!Number.isFinite(parsed) || parsed <= 0) return void 0;
	const date = new Date(parsed);
	if (!Number.isFinite(date.getTime())) return void 0;
	return date.toISOString();
}
function asString(value) {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : void 0;
}
function asBoolean(value) {
	return typeof value === "boolean" ? value : void 0;
}
function asNumber(value) {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim().length > 0) {
		const num = Number(value);
		if (Number.isFinite(num)) return num;
	}
}
/**
* Subscriber-facing copy comes from `displayLabels`. Package names can be
* internal campaign identifiers.
*/
function findDisplayLabel(raw, dimension) {
	if (!Array.isArray(raw)) return void 0;
	for (const entry of raw) {
		if (!entry || typeof entry !== "object") continue;
		const obj = entry;
		if (asString(obj.dimension) === dimension) return obj;
	}
}
/**
* Normalize one `displayLabels` entry into language-tagged copy.
*
* The provider's value lives under `valueI18n`/`value_i18n`, keyed by language
* tag, plus `value` as the untagged fallback. An entry with neither is dropped
* rather than surfaced as an empty label.
*/
function normalizeLocalizedText(raw) {
	if (!raw || typeof raw !== "object") return void 0;
	const obj = raw;
	const values = {};
	const localized = obj.valueI18n ?? obj.value_i18n;
	if (localized && typeof localized === "object") for (const [locale, text] of Object.entries(localized)) {
		const resolved = asString(text);
		if (resolved !== void 0) values[locale] = resolved;
	}
	const fallback = asString(obj.value);
	if (fallback === void 0 && Object.keys(values).length === 0) return void 0;
	return {
		values,
		fallback: fallback ?? ""
	};
}
function resourceModelScope(labels) {
	if (!Array.isArray(labels)) return {};
	const modelFamilies = /* @__PURE__ */ new Set();
	const modelKeys = /* @__PURE__ */ new Set();
	for (const label of labels) {
		if (!label || typeof label !== "object") continue;
		const value = asString(label.value);
		if (value === void 0) continue;
		if (label.dimension === "model_family") modelFamilies.add(value);
		if (label.dimension === "model_key") modelKeys.add(value);
	}
	return {
		...modelFamilies.size > 0 ? { modelFamilies: [...modelFamilies] } : {},
		...modelKeys.size > 0 ? { modelKeys: [...modelKeys] } : {}
	};
}
/**
* Normalize the dedicated (entitlement-scoped) resource packages.
*
* Copy is read from `displayLabels` only, never from `name`/`description`,
* which can carry internal campaign identifiers.
*/
function normalizeResourcePackages(raw) {
	if (!Array.isArray(raw)) return void 0;
	const packages = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== "object") continue;
		const obj = entry;
		const quota = normalizeQuota(obj);
		const status = asString(obj.status);
		if (quota === void 0) continue;
		const id = asString(obj.id);
		const labels = obj.display_labels ?? obj.displayLabels;
		const title = normalizeLocalizedText(findDisplayLabel(labels, "title"));
		const description = normalizeLocalizedText(findDisplayLabel(labels, "description"));
		const expiresAt = normalizeExpiresAt(obj.expires_at) ?? normalizeExpiresAt(obj.expiresAt);
		const modelScope = resourceModelScope(labels);
		if (quota.total === void 0 && quota.used === void 0 && quota.remaining === void 0 && quota.available === void 0 && status === void 0 && title === void 0 && description === void 0 && expiresAt === void 0 && modelScope.modelFamilies === void 0 && modelScope.modelKeys === void 0) continue;
		packages.push({
			...id !== void 0 ? { id } : {},
			...title !== void 0 ? { title } : {},
			...description !== void 0 ? { description } : {},
			...quota,
			...expiresAt !== void 0 ? { expiresAt } : {},
			...status !== void 0 ? { status } : {},
			...modelScope
		});
	}
	return packages.length > 0 ? packages : void 0;
}
function normalizeOrganization(raw) {
	if (!raw || typeof raw !== "object") return void 0;
	const obj = raw;
	const orgId = asString(obj.org_id) ?? asString(obj.orgId) ?? asString(obj.id);
	const orgName = asString(obj.org_name) ?? asString(obj.orgName) ?? asString(obj.name);
	if (!orgId || !orgName) return void 0;
	return {
		orgId,
		orgName,
		...asString(obj.role_name) ?? asString(obj.roleName) !== void 0 ? { roleName: asString(obj.role_name) ?? asString(obj.roleName) } : {},
		isSuspended: asBoolean(obj.is_suspended) ?? asBoolean(obj.isSuspended) ?? false,
		canManageSubscriptions: asBoolean(obj.can_manage_subscriptions) ?? asBoolean(obj.canManageSubscriptions) ?? false,
		resourcePackageFeatureEnabled: asBoolean(obj.resource_package_feature_enabled) ?? asBoolean(obj.resourcePackageFeatureEnabled) ?? false
	};
}
function normalizeFeatureAllowed(raw) {
	if (!raw || typeof raw !== "object") return void 0;
	const obj = raw;
	return {
		quest: asBoolean(obj.quest) ?? false,
		wiki: asBoolean(obj.wiki) ?? false,
		codeReview: asBoolean(obj.code_review) ?? asBoolean(obj.codeReview) ?? false
	};
}
function normalizePlan(raw) {
	if (!raw || typeof raw !== "object") return void 0;
	const obj = raw;
	const userType = asString(obj.user_type) ?? asString(obj.userType);
	const planTierName = asString(obj.plan_tier_name) ?? asString(obj.planTierName) ?? asString(obj.plan_name) ?? asString(obj.planName);
	if (!userType || !planTierName) return void 0;
	const organization = normalizeOrganization(obj.organization);
	const isPersonalVersion = asBoolean(obj.is_personal_version) ?? asBoolean(obj.isPersonalVersion) ?? organization === void 0;
	const startDate = normalizeExpiresAt(obj.start_date ?? obj.startDate);
	const endDate = normalizeExpiresAt(obj.end_date ?? obj.endDate);
	const planTier = asString(obj.plan_tier) ?? asString(obj.planTier);
	const isHighestTier = asBoolean(obj.is_highest_tier) ?? asBoolean(obj.isHighestTier);
	const isRenewed = asBoolean(obj.is_renewed) ?? asBoolean(obj.isRenewed);
	const featureAllowed = normalizeFeatureAllowed(obj.feature_allowed ?? obj.featureAllowed);
	return {
		userType,
		planTierName,
		...planTier !== void 0 ? { planTier } : {},
		isPersonalVersion,
		...isHighestTier !== void 0 ? { isHighestTier } : {},
		...isRenewed !== void 0 ? { isRenewed } : {},
		...startDate !== void 0 ? { startDate } : {},
		...endDate !== void 0 ? { endDate } : {},
		...organization !== void 0 ? { organization } : {},
		...featureAllowed !== void 0 ? { featureAllowed } : {},
		raw
	};
}
function normalizeStatus(raw) {
	if (!raw || typeof raw !== "object") return void 0;
	const obj = raw;
	const featureSwitches = obj.featureSwitches ?? obj.feature_switches;
	const teamSwitches = obj.teamSwitches ?? obj.team_switches;
	const allowByok = asNumber(featureSwitches?.allow_byok ?? featureSwitches?.allowByok) ?? 0;
	const teamAllowByok = asNumber(teamSwitches?.allow_byok ?? teamSwitches?.allowByok);
	const isPrivacyPolicyModifiable = asBoolean(obj.isPrivacyPolicyModifiable ?? obj.is_data_policy_modifiable);
	return {
		allowByok,
		...teamAllowByok !== void 0 ? { teamAllowByok } : {},
		...isPrivacyPolicyModifiable !== void 0 ? { isPrivacyPolicyModifiable } : {},
		raw
	};
}
var QoderUsageReader = class {
	authService;
	fetchImpl;
	ttlMs;
	timeoutMs;
	region;
	logger;
	cache = /* @__PURE__ */ new Map();
	flights = new SingleFlight();
	constructor(options) {
		this.authService = options.authService;
		this.fetchImpl = options.fetch ?? globalThis.fetch;
		this.ttlMs = options.ttlMs ?? defaultUsageTtlMs;
		this.timeoutMs = options.timeoutMs ?? defaultUsageTimeoutMs;
		this.region = options.region ?? "global";
		this.logger = options.logger;
	}
	async readAccount(pat, options) {
		if (!pat || typeof pat !== "string") throw new QoderLlmError("Qoder Personal Access Token is missing or invalid.", "MISSING_CREDENTIAL");
		return this.readWithCredentials(opaqueCredentialKey(pat), (signal) => this.authService.getCredentials(pat, signal), options);
	}
	async readWithCredentials(key, resolve, options) {
		const cacheKey = `${this.region}:${key}`;
		if (!options?.force) {
			const cached = this.cache.get(cacheKey);
			if (cached && cached.expiresAt > Date.now()) return cached.info;
		}
		return this.flights.run(cacheKey, options?.signal, async (sharedSignal) => {
			let credentials;
			try {
				return await this.loadAccount(async (signal) => {
					credentials = await resolve(signal);
					return credentials;
				}, sharedSignal, cacheKey);
			} catch (error) {
				if (!(error instanceof QoderLlmError) || error.code !== "AUTH" || !credentials || !options?.refresh) throw error;
				const refreshed = await options.refresh(credentials, sharedSignal);
				return this.loadAccount(async () => refreshed, sharedSignal, cacheKey);
			}
		}, () => new QoderLlmError("Qoder account request was aborted.", "ABORTED"));
	}
	async loadAccount(resolve, signal, cacheKey) {
		const creds = await resolve(signal);
		const profile = {
			id: creds.userID,
			name: creds.name || "Qoder User",
			email: creds.email || ""
		};
		const [usage, plan, status] = await Promise.all([
			retryMetadataRead(signal, () => this.fetchUsage(creds.authToken, signal)),
			this.safeFetchPlan(creds.authToken, signal),
			this.safeFetchStatus(creds.authToken, signal, creds)
		]);
		const accountInfo = {
			profile,
			usage,
			...plan !== void 0 ? { plan } : {},
			...status !== void 0 ? { status } : {},
			updatedAt: (/* @__PURE__ */ new Date()).toISOString()
		};
		this.cache.set(cacheKey, {
			info: accountInfo,
			expiresAt: Date.now() + this.ttlMs
		});
		return accountInfo;
	}
	clear(pat) {
		if (pat) this.cache.delete(`${this.region}:${opaqueCredentialKey(pat)}`);
		else this.cache.clear();
	}
	async fetchUsage(jobToken, signal) {
		const raw = await openApiJsonRequest(this.fetchImpl, {
			url: getQoderUsageUrl(this.region),
			token: jobToken,
			signal,
			timeoutMs: this.timeoutMs,
			logger: this.logger,
			operation: "Usage",
			logCategory: "account.usage"
		});
		const data = raw && typeof raw === "object" ? raw : {};
		const dedicatedResourcePackages = normalizeResourcePackages(data.dedicated_resource_packages ?? data.dedicatedResourcePackages);
		const totalUsagePercentage = normalizePercentage(data.total_usage_percentage) ?? normalizePercentage(data.totalUsagePercentage);
		const isQuotaExceeded = asBoolean(data.is_quota_exceeded) ?? asBoolean(data.isQuotaExceeded);
		return {
			userQuota: normalizeQuota(data.user_quota ?? data.userQuota),
			orgResourcePackage: normalizeQuota(data.org_resource_package ?? data.orgResourcePackage ?? data.shared_quota ?? data.sharedQuota, true),
			addOnQuota: normalizeQuota(data.add_on_quota ?? data.addOnQuota),
			...dedicatedResourcePackages !== void 0 ? { dedicatedResourcePackages } : {},
			totalUsagePercentage: totalUsagePercentage === void 0 ? void 0 : Number(totalUsagePercentage.toFixed(2)),
			isQuotaExceeded: isQuotaExceeded ?? (totalUsagePercentage === void 0 ? void 0 : totalUsagePercentage >= 100),
			expiresAt: normalizeExpiresAt(data.expires_at) ?? normalizeExpiresAt(data.expiresAt),
			raw
		};
	}
	async fetchPlan(jobToken, signal) {
		return normalizePlan(await openApiJsonRequest(this.fetchImpl, {
			url: getQoderUserPlanUrl(this.region),
			token: jobToken,
			signal,
			timeoutMs: this.timeoutMs,
			logger: this.logger,
			operation: "Plan",
			logCategory: "account.plan"
		}));
	}
	async safeFetchPlan(jobToken, signal) {
		try {
			return await this.fetchPlan(jobToken, signal);
		} catch (error) {
			if (signal.aborted) throw error;
			this.logger?.warn?.("[Qoder Plan] Failed to load user plan (degraded)", redactLogValue(error));
			return;
		}
	}
	async fetchStatus(jobToken, signal, machineIdentity) {
		const { machineToken, machineType, machineCode } = normalizeMachineIdentity(machineIdentity);
		return normalizeStatus(await openApiJsonRequest(this.fetchImpl, {
			url: getQoderUserStatusUrl(this.region),
			token: jobToken,
			...machineToken ? { headers: {
				"Cosy-MachineToken": machineToken,
				...machineType ? { "Cosy-MachineType": machineType } : {},
				...machineCode ? { "Cosy-MachineCode": machineCode } : {}
			} } : {},
			signal,
			timeoutMs: this.timeoutMs,
			logger: this.logger,
			operation: "Status",
			logCategory: "account.status"
		}));
	}
	async safeFetchStatus(jobToken, signal, machineIdentity) {
		try {
			return await this.fetchStatus(jobToken, signal, machineIdentity);
		} catch (error) {
			if (signal?.aborted) throw error;
			this.logger?.warn?.("[Qoder Status] Failed to load user status (degraded)", redactLogValue(error));
			return;
		}
	}
};
//#endregion
//#region src/qoder/images.ts
/** Search failures retain safe protocol diagnostics without upstream response text. */
var QoderImageSearchError = class extends Error {
	code = "IMAGE_SEARCH_FAILED";
	reason;
	requestId;
	httpStatus;
	upstreamCode;
	constructor(reason, requestId, details = {}) {
		const upstreamCode = details.upstreamCode && /^-?\d{1,16}$/u.test(details.upstreamCode) ? details.upstreamCode : void 0;
		super(`Qoder image search failed (${reason}${details.httpStatus === void 0 ? "" : `; HTTP ${details.httpStatus}`}${upstreamCode === void 0 ? "" : `; code ${upstreamCode}`}); requestId=${requestId}.`);
		this.name = "QoderImageSearchError";
		this.reason = reason;
		this.requestId = requestId;
		this.httpStatus = details.httpStatus;
		this.upstreamCode = upstreamCode;
	}
};
/** Generation succeeded; no delivery recovery is currently exposed.
* imageUrl may contain a signed credential; never log it.
*/
var QoderImageDeliveryError = class extends Error {
	requestId;
	constructor(requestId, imageUrl, cause) {
		super(`Qoder image was generated but delivery failed: ${imageFailureDetails(cause).reason}. Automatic recovery is unavailable. Do not call ImageGen again; report requestId=${requestId} to the user.`);
		this.name = "QoderImageDeliveryError";
		this.requestId = requestId;
		Object.defineProperty(this, "cause", {
			value: cause,
			enumerable: false
		});
		Object.defineProperty(this, "imageUrl", {
			value: imageUrl,
			enumerable: false
		});
	}
};
/** Only known codes and local reasons are safe; arbitrary messages may contain signed URLs. */
function imageFailureDetails(error) {
	const reasons = /* @__PURE__ */ new Set([
		"Unsafe image URL",
		"Unsafe image address",
		"Image DNS resolution interrupted",
		"Image download rejected",
		"Generated image exceeds 32 MiB limit",
		"Generated image is empty",
		"Generated result is not a supported raster image",
		"Unsupported image content type",
		"Invalid image data URL",
		"Invalid image base64 data",
		"Image redirect is missing Location",
		"Invalid image redirect URL",
		"Unsafe image redirect URL",
		"Generated image exceeded 5 redirects"
	]);
	const codes = /* @__PURE__ */ new Set([
		"ENOTFOUND",
		"EAI_AGAIN",
		"ECONNRESET",
		"ECONNREFUSED",
		"ETIMEDOUT",
		"ENETUNREACH",
		"EHOSTUNREACH",
		"EPIPE",
		"EPROTO",
		"CERT_HAS_EXPIRED",
		"DEPTH_ZERO_SELF_SIGNED_CERT",
		"UNABLE_TO_VERIFY_LEAF_SIGNATURE",
		"ERR_TLS_CERT_ALTNAME_INVALID",
		"ABORT_ERR",
		"ENOSPC",
		"EACCES",
		"EPERM"
	]);
	let current = error;
	let errorCode;
	for (let depth = 0; current instanceof Error && depth < 4; depth++) {
		const code = "code" in current ? current.code : void 0;
		if (typeof code === "string" && codes.has(code)) {
			errorCode = code;
			break;
		}
		current = current.cause;
	}
	return {
		reason: error instanceof Error && error.name === "TimeoutError" ? "Image delivery timed out" : error instanceof Error && error.name === "AbortError" ? "Image delivery cancelled" : error instanceof Error && reasons.has(error.message) ? error.message : "Operation failed",
		...errorCode ? { errorCode } : {}
	};
}
//#endregion
//#region src/qoder/transport/image-diagnostics.ts
/** Image responses can contain signed URLs, echoed prompts and arbitrary credentials. */
function inspectImageUrl(raw) {
	if (/^data:/iu.test(raw)) {
		const header = /^data:([^;,]+);base64,/iu.exec(raw);
		return {
			protocol: "data:",
			encoding: header ? "base64" : void 0,
			rejection: !header?.[1] ? "INVALID_DATA_URL" : !/^(?:image\/[^;,]+|application\/octet-stream|binary\/octet-stream)$/iu.test(header[1]) ? "UNSUPPORTED_CONTENT_TYPE" : void 0
		};
	}
	let url;
	try {
		url = new URL(raw);
	} catch {
		return { rejection: "INVALID_URL" };
	}
	const rejection = url.protocol !== "https:" && url.protocol !== "http:" ? "UNSUPPORTED_PROTOCOL" : url.username || url.password ? "URL_CREDENTIALS" : !url.hostname.includes(".") && !url.hostname.includes(":") ? "UNQUALIFIED_HOST" : /(?:^|\.)(?:localhost|local|internal|test|invalid)$/iu.test(url.hostname) ? "LOCAL_HOST" : void 0;
	const web = url.protocol === "https:" || url.protocol === "http:";
	return {
		rejection,
		protocol: web ? url.protocol : "other",
		hostname: web ? url.hostname : void 0,
		port: web ? url.port || (url.protocol === "https:" ? "443" : "80") : void 0,
		hasCredentials: !!(url.username || url.password),
		hasQuery: !!url.search,
		hasFragment: !!url.hash
	};
}
/** Preserve bounded response structure and scalar status values, never free-form text. */
function imageResponseDiagnostic(value) {
	let budget = 100;
	const visit = (item, key, depth) => {
		if (--budget < 0 || depth > 5) return "[TRUNCATED]";
		if (/(?:auth|credential|password|secret|token|signature|prompt|base64|b64|bytes)/iu.test(key)) return "[REDACTED]";
		if (typeof item === "string") {
			if (/^(?:url|imageUrl|image_url|ossUrl|link)$/iu.test(key)) return inspectImageUrl(item);
			if (/^(?:code|errorCode|status)$/u.test(key) && /^\d{1,9}$/.test(item)) return item;
			return {
				redacted: true,
				length: item.length
			};
		}
		if (item === null || typeof item !== "object") return item;
		if (Array.isArray(item)) return item.slice(0, 10).map((entry) => visit(entry, "", depth + 1));
		return Object.fromEntries(Object.entries(item).slice(0, 20).map(([field, entry]) => [/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(field) ? field : "[REDACTED_KEY]", visit(entry, field, depth + 1)]));
	};
	return visit(value, "", 0);
}
//#endregion
//#region src/qoder/transport/wire/encoding.ts
/**
* Qoder WAF Body encoding algorithm.
*
* Re-arranges standard Base64 chunks and translates characters against
* a custom alphabet to satisfy Qoder upstream WAF requirements.
*
* @module dsh-qoder-worker/qoder/transport/wire/encoding
*/
const qoderCustomAlphabet = "_doRTgHZBKcGVjlvpC,@aFSx#DPuNJme&i*MzLOEn)sUrthbf%Y^w.(kIQyXqWA!";
const qoderStdAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const qoderEncodeTable = /* @__PURE__ */ new Uint8Array(128);
for (let i = 0; i < 64; i++) qoderEncodeTable[qoderStdAlphabet.charCodeAt(i)] = qoderCustomAlphabet.charCodeAt(i);
qoderEncodeTable["=".charCodeAt(0)] = "$".charCodeAt(0);
/** Encode directly into wire bytes without building per-character string ropes. */
function qoderEncodeBodyBytes(plaintext) {
	const std = Buffer.isBuffer(plaintext) ? plaintext.toString("base64") : Buffer.from(plaintext).toString("base64");
	const n = std.length;
	const a = Math.floor(n / 3);
	const out = Buffer.allocUnsafe(n);
	let offset = 0;
	const writeRange = (start, end) => {
		for (let i = start; i < end; i++) out[offset++] = qoderEncodeTable[std.charCodeAt(i)];
	};
	writeRange(n - a, n);
	writeRange(a, n - a);
	writeRange(0, a);
	return out;
}
function qoderEncodeBody(plaintext) {
	return qoderEncodeBodyBytes(plaintext).toString("latin1");
}
//#endregion
//#region src/qoder/transport/image-tools.ts
/** Qoder image search, generation, and download protocols. */
const record$1 = (value) => value !== null && typeof value === "object" && !Array.isArray(value) ? value : void 0;
const maxImageBytes = 32 * 1024 * 1024;
const maxDataUrlCharacters = 4 * Math.ceil(maxImageBytes / 3) + 1024;
const maxGenerationJsonBytes = 46837420;
const maxImageRedirects = 5;
const imageDownloadTimeoutMs = 6e5;
const imageErrorDiagnosticTimeoutMs = 1e3;
function string(value) {
	return typeof value === "string" && value.trim() ? value.trim() : void 0;
}
function safeUpstreamCode(raw) {
	let value;
	try {
		value = JSON.parse(raw);
	} catch {
		return;
	}
	const visit = (candidate, depth = 0) => {
		if (depth > 4 || candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) return void 0;
		const object = candidate;
		for (const key of [
			"code",
			"error_code",
			"errorCode",
			"errCode"
		]) {
			const field = object[key];
			const normalized = typeof field === "number" && Number.isFinite(field) ? String(field) : typeof field === "string" ? field.trim() : void 0;
			if (normalized && /^-?\d{1,16}$/u.test(normalized) && !/^-?0+$/u.test(normalized)) return normalized;
		}
		for (const key of [
			"error",
			"details",
			"data",
			"payload",
			"body"
		]) {
			const nested = visit(object[key], depth + 1);
			if (nested) return nested;
		}
	};
	return visit(value);
}
function pick(value, keys) {
	for (const key of keys) {
		const found = string(value[key]);
		if (found) return found;
	}
}
function validateImageSearch(request) {
	if (!string(request.query) || request.count !== void 0 && (!Number.isInteger(request.count) || request.count < 1 || request.count > 10)) throw new QoderLlmError("ImageSearch requires query and an integer count from 1 to 10.", "INVALID_REQUEST");
}
function validateImageGeneration(request) {
	if (!string(request.prompt) || request.size !== void 0 && !/^\d{2,5}x\d{2,5}$/u.test(request.size)) throw new QoderLlmError("ImageGen requires prompt and a size such as 1024x1024.", "INVALID_REQUEST");
}
function imageToolUrl(region, kind) {
	return `${resolveQoderEndpoints(region).baseUrl}algo/api/v2/service/pro/${kind}?Encode=1`;
}
async function post(kind, outer, deps, signal, requestSetId, callerSignal, business) {
	const timeout = AbortSignal.timeout(deps.timeoutMs ?? (kind === "generateImage" ? 18e4 : 3e4));
	const activeSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
	activeSignal.throwIfAborted();
	const body = qoderEncodeBody(JSON.stringify(outer));
	const url = imageToolUrl(deps.region, kind);
	let credentials = await deps.resolveCredentials(activeSignal);
	for (let attempt = 0; attempt < 2; attempt++) {
		activeSignal.throwIfAborted();
		deps.assertDispatchAllowed?.();
		const pending = deps.fetch(url, {
			method: "POST",
			body,
			redirect: "error",
			signal: activeSignal,
			headers: {
				...buildAuthHeaders(body, url, credentials),
				"Content-Type": "application/json",
				Accept: "application/json",
				"Accept-Encoding": "identity",
				...requestSetId ? { "X-RequestSet-ID": requestSetId } : {}
			}
		});
		if (business) deps.onBusinessRequest?.({
			business,
			sessionId: String(outer.sessionId),
			modelKey: "ge3i",
			credentials
		});
		const response = await pending;
		if (kind === "generateImage") deps.logger?.debug?.("[Qoder Image] Generation response headers", {
			requestId: outer.requestId,
			status: response.status,
			attempt: attempt + 1
		});
		if (!response.ok) {
			if (kind === "imageSearch") {
				if (response.status === 401 && attempt === 0 && deps.refreshCredentials) {
					await response.body?.cancel();
					credentials = await deps.refreshCredentials(credentials, activeSignal);
					continue;
				}
				await response.body?.cancel();
				throw new QoderImageSearchError(response.status === 401 || response.status === 403 ? "auth" : "http", String(outer.requestId), { httpStatus: response.status });
			}
			const diagnosticController = new AbortController();
			const diagnosticTimeout = AbortSignal.timeout(imageErrorDiagnosticTimeoutMs);
			const diagnostic = readLimitedImageError(response, AbortSignal.any([
				activeSignal,
				diagnosticController.signal,
				diagnosticTimeout
			]), `Qoder ${kind} error response`).catch(() => "");
			if (response.status === 401 && attempt === 0 && deps.refreshCredentials) try {
				credentials = await deps.refreshCredentials(credentials, activeSignal);
				diagnosticController.abort();
				continue;
			} catch {}
			const bodyText = await diagnostic;
			callerSignal?.throwIfAborted();
			const error = new QoderLlmError(`Qoder ${kind} failed (HTTP ${response.status}); request ${String(outer.requestId)}.`, "PROVIDER_ERROR");
			error.httpStatus = response.status;
			error.source = "http";
			error.upstreamCode = safeUpstreamCode(bodyText);
			throw error;
		}
		let parsed;
		try {
			parsed = JSON.parse(await readLimitedText(response, kind === "generateImage" ? maxGenerationJsonBytes : defaultMaxJsonBytes, `Qoder ${kind} response`));
		} catch (error) {
			signal?.throwIfAborted();
			if (kind === "imageSearch") {
				if (isImageSearchCancellation(error)) throw error;
				throw new QoderImageSearchError("parse", String(outer.requestId));
			}
			throw error;
		}
		if (kind === "imageSearch") activeSignal.throwIfAborted();
		if (kind === "generateImage") deps.logger?.debug?.("[Qoder Image] Generation response body", {
			requestId: outer.requestId,
			status: response.status,
			response: imageResponseDiagnostic(parsed)
		});
		const obj = record$1(parsed);
		const code = kind === "imageSearch" ? obj?.errorCode ?? obj?.code : void 0;
		if (typeof code === "number" && code !== 0 || typeof code === "string" && code !== "" && code !== "0" || kind === "imageSearch" && obj?.success === false) throw new QoderImageSearchError("backend", String(outer.requestId), { upstreamCode: typeof code === "number" || typeof code === "string" ? String(code) : void 0 });
		return parsed;
	}
}
function items(value, depth = 0) {
	if (Array.isArray(value)) return value;
	const obj = record$1(value);
	if (!obj || depth > 4) return [];
	for (const key of [
		"results",
		"data",
		"items",
		"imageItems",
		"images",
		"pageItems"
	]) if (Array.isArray(obj[key])) return obj[key];
	for (const key of [
		"data",
		"result",
		"payload"
	]) {
		const found = items(obj[key], depth + 1);
		if (found.length) return found;
	}
	return [];
}
function parseItem(value) {
	const obj = record$1(value) ?? (typeof value === "string" ? { imageUrl: value } : void 0);
	if (!obj) return;
	const imageUrl = pick(obj, [
		"imageUrl",
		"image_url",
		"image",
		"url",
		"originalUrl",
		"originUrl",
		"ossUrl",
		"link"
	]);
	const thumbnailUrl = pick(obj, [
		"thumbnailUrl",
		"thumbnail_url",
		"thumbUrl",
		"thumb_url",
		"thumbnail",
		"previewUrl",
		"preview_url"
	]) ?? imageUrl;
	const sourceUrl = pick(obj, [
		"sourceUrl",
		"source_url",
		"pageUrl",
		"page_url",
		"webpageUrl",
		"webpage_url",
		"contextUrl",
		"context_url",
		"hostPageUrl",
		"host_page_url"
	]) ?? imageUrl;
	const title = pick(obj, [
		"title",
		"name",
		"alt",
		"description",
		"snippet"
	]);
	const hostname = pick(obj, [
		"hostname",
		"host",
		"source",
		"siteName"
	]) ?? imageHostname(sourceUrl) ?? imageHostname(imageUrl);
	if (!imageUrl && !thumbnailUrl && !sourceUrl && !title) return;
	const result = {
		...title ? { title } : {},
		...imageUrl ? { imageUrl } : {},
		...thumbnailUrl ? { thumbnailUrl } : {},
		...sourceUrl ? { sourceUrl } : {},
		...hostname ? { hostname } : {}
	};
	for (const key of ["width", "height"]) for (const field of [key, key === "width" ? "imageWidth" : "imageHeight"]) {
		const n = obj[field];
		if (typeof n === "number" && Number.isFinite(n)) {
			result[key] = n;
			break;
		}
	}
	return result;
}
function imageHostname(value) {
	if (value) try {
		return new URL(value).hostname;
	} catch {}
}
function isImageSearchCancellation(error) {
	return error instanceof Error && (error.name === "AbortError" || "code" in error && (error.code === "ABORTED" || error.code === "ABORT_ERR"));
}
async function searchImages(request, deps, signal) {
	validateImageSearch(request);
	const requestId = randomUUID();
	const count = request.count ?? 5;
	try {
		return {
			requestId,
			results: items(await post("imageSearch", {
				payload: JSON.stringify({
					query: Array.from(request.query).slice(0, 100).join(""),
					count
				}),
				encodeVersion: "1",
				requestId,
				timestamp: String(Math.floor(Date.now() / 1e3))
			}, deps, signal)).slice(0, 1e3).map(parseItem).filter((item) => item !== void 0).slice(0, count)
		};
	} catch (error) {
		signal?.throwIfAborted();
		if (error instanceof QoderImageSearchError || isImageSearchCancellation(error)) throw error;
		const detail = record$1(error);
		const httpStatus = typeof detail?.httpStatus === "number" ? detail.httpStatus : typeof detail?.statusCode === "number" ? detail.statusCode : void 0;
		throw new QoderImageSearchError([
			"AUTH",
			"MISSING_CREDENTIAL",
			"auth_required"
		].includes(String(detail?.code)) || httpStatus === 401 || httpStatus === 403 ? "auth" : "http", requestId, { httpStatus });
	}
}
/** Each download hop must connect only to verified public addresses. */
const privateNetworks = new BlockList();
for (const [address, prefix] of [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.88.99.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 4],
	["240.0.0.0", 4]
]) privateNetworks.addSubnet(address, prefix, "ipv4");
privateNetworks.addSubnet("2001::", 23, "ipv6");
privateNetworks.addSubnet("2002::", 16, "ipv6");
privateNetworks.addSubnet("2001:db8::", 32, "ipv6");
privateNetworks.addSubnet("3fff::", 20, "ipv6");
function publicAddress(address) {
	if (isIP(address) === 4) return !privateNetworks.check(address, "ipv4");
	return isIP(address) === 6 && /^[23]/u.test(address) && !privateNetworks.check(address, "ipv6");
}
async function downloadUrl(raw, deps, signal, onValidated) {
	const diagnostic = inspectImageUrl(raw);
	if (diagnostic.rejection || diagnostic.protocol === "data:") throw new Error("Unsafe image URL");
	const url = new URL(raw);
	onValidated?.(url.hostname);
	const hostname = url.hostname.replace(/^\[|\]$/gu, "");
	if (isIP(hostname)) {
		if (!publicAddress(hostname)) throw new Error("Unsafe image address");
		return {
			url: url.href,
			addresses: [hostname]
		};
	}
	const addresses = await abortableImageOperation((deps.resolveDownloadAddresses ?? (async (hostname) => (await lookup(hostname, {
		all: true,
		verbatim: true
	})).map((entry) => entry.address)))(url.hostname), signal);
	if (!addresses.length || addresses.some((address) => !publicAddress(address))) throw new Error("Unsafe image address");
	return {
		url: url.href,
		addresses
	};
}
/** Connect to a checked address while preserving the original hostname/TLS SNI.
* Native HTTP(S) never follows redirects and never performs another DNS lookup.
*/
function pinnedDownload(url, init, addresses, requestImpl = new URL(url).protocol === "http:" ? request : request$1) {
	const signal = init.signal;
	const candidates = [...new Set(addresses)];
	if (!candidates.length || candidates.some((address) => !publicAddress(address))) return Promise.reject(/* @__PURE__ */ new Error("Unsafe image address"));
	const attempt = (address) => new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason);
			return;
		}
		let responded = false;
		const request = requestImpl(url, {
			method: "GET",
			agent: false,
			signal: signal ?? void 0,
			headers: {
				Accept: "image/*",
				"Accept-Encoding": "identity"
			},
			lookup: (_hostname, options, callback) => {
				if (options.all) callback(null, [{
					address,
					family: isIP(address)
				}]);
				else callback(null, address, isIP(address));
			}
		}, (response) => {
			responded = true;
			const headers = new Headers();
			for (const [name, value] of Object.entries(response.headers)) if (Array.isArray(value)) for (const item of value) headers.append(name, item);
			else if (value !== void 0) headers.set(name, value);
			const status = response.statusCode ?? 502;
			if ([
				204,
				205,
				304
			].includes(status)) {
				response.resume();
				resolve(new Response(null, {
					status,
					headers
				}));
			} else resolve(new Response(Readable.toWeb(response), {
				status,
				headers
			}));
		});
		request.once("error", (error) => {
			if (!responded) reject(error);
		});
		request.end();
	});
	return (async () => {
		let lastError;
		for (const address of candidates) try {
			return await attempt(address);
		} catch (error) {
			if (signal?.aborted) throw signal.reason ?? error;
			lastError = error;
		}
		throw lastError ?? /* @__PURE__ */ new Error("Image download failed");
	})();
}
function imageMediaType(bytes) {
	const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (!b.length) throw new Error("Generated image is empty");
	if (b.length > maxImageBytes) throw new Error("Generated image exceeds 32 MiB limit");
	if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([
		137,
		80,
		78,
		71,
		13,
		10,
		26,
		10
	]))) return "image/png";
	if (b.length >= 3 && b[0] === 255 && b[1] === 216 && b[2] === 255) return "image/jpeg";
	if (b.length >= 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") return "image/webp";
	if (b.length >= 6 && /^GIF8[79]a$/u.test(b.toString("ascii", 0, 6))) return "image/gif";
	if (b.length >= 12 && b.toString("ascii", 4, 8) === "ftyp" && ["avif", "avis"].includes(b.toString("ascii", 8, 12))) return "image/avif";
	throw new Error("Generated result is not a supported raster image");
}
/** Abort even when an injected DNS/download/stream implementation is stalled. */
function abortableImageOperation(operation, signal) {
	return new Promise((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
		if (signal.aborted) onAbort();
	});
}
async function readLimitedImageError(response, signal, label) {
	const declaredLength = Number(response.headers.get("content-length"));
	if (Number.isFinite(declaredLength) && declaredLength > 16384) {
		response.body?.cancel().catch(() => void 0);
		throw new QoderLlmError(`${label} exceeded its response size limit.`, "MALFORMED_RESPONSE");
	}
	if (!response.body) return "";
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let bytes = 0;
	let text = "";
	try {
		while (true) {
			const { done, value } = await abortableImageOperation(reader.read(), signal);
			if (done) break;
			bytes += value.byteLength;
			if (bytes > 16384) throw new QoderLlmError(`${label} exceeded its response size limit.`, "MALFORMED_RESPONSE");
			text += decoder.decode(value, { stream: true });
		}
		return text + decoder.decode();
	} finally {
		reader.cancel().catch(() => void 0);
		reader.releaseLock();
	}
}
function validateImageContentType(raw) {
	if (!raw) return;
	const type = raw.slice(0, raw.indexOf(";") < 0 ? raw.length : raw.indexOf(";")).trim().toLowerCase();
	if (!type.startsWith("image/") && !["application/octet-stream", "binary/octet-stream"].includes(type)) throw new Error("Unsupported image content type");
}
function decodeImageDataUrl(raw) {
	if (raw.length > maxDataUrlCharacters) throw new Error("Generated image exceeds 32 MiB limit");
	const header = /^data:([^;,]+);base64,/iu.exec(raw);
	if (!header?.[1]) throw new Error("Invalid image data URL");
	validateImageContentType(header[1]);
	const encoded = raw.slice(header[0].length).replace(/\s+/gu, "");
	if (encoded.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(encoded)) throw new Error("Invalid image base64 data");
	const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
	if (Math.floor(3 * encoded.length / 4) - padding > maxImageBytes) throw new Error("Generated image exceeds 32 MiB limit");
	return new Uint8Array(Buffer.from(encoded, "base64"));
}
async function generateImage(request, deps, signal) {
	validateImageGeneration(request);
	signal?.throwIfAborted();
	const requestId = randomUUID();
	const started = Date.now();
	let stage = "credentials";
	let stageStarted = started;
	let activeSignal = signal;
	let receivedBytes = 0;
	let status;
	let urlDiagnostic;
	let failureLogged = false;
	const debug = (event, details = {}) => deps.logger?.debug?.(`[Qoder Image] ${event}`, {
		requestId,
		region: deps.region,
		stage,
		durationMs: Date.now() - started,
		stageDurationMs: Date.now() - stageStarted,
		...details
	});
	const begin = (next) => {
		stage = next;
		stageStarted = Date.now();
		debug("Stage started");
	};
	const failure = (error) => {
		failureLogged = true;
		deps.logger?.warn?.("[Qoder Image] Failed", {
			requestId,
			region: deps.region,
			stage,
			durationMs: Date.now() - started,
			stageDurationMs: Date.now() - stageStarted,
			status: error instanceof QoderLlmError ? error.httpStatus : status,
			receivedBytes,
			cancelled: signal?.aborted ?? false,
			timedOut: activeSignal?.aborted === true && activeSignal.reason?.name === "TimeoutError",
			...imageFailureDetails(error),
			...urlDiagnostic ? { imageUrl: urlDiagnostic } : {}
		});
	};
	debug("Generation started", {
		startedAt: new Date(started).toISOString(),
		size: request.size ?? "1024x1024"
	});
	let imageUrl;
	try {
		const credentials = await deps.resolveCredentials(signal);
		const sessionId = qoderSessionId(credentials.userID, request.sessionId, scopeKey(deps.region));
		const identity = qoderTurnTracker.resolveTurnIdentity(request.sessionId === void 0 ? void 0 : JSON.stringify([
			scopeKey(deps.region),
			credentials.userID,
			request.sessionId
		]), [], request.hostRun ? "conversation" : "auxiliary", requestId, void 0, request.hostRun, {
			sessionId,
			fallbackBusinessName: request.prompt
		});
		const business = {
			product: "cli",
			version: qoderIdeVersion,
			type: "text2img",
			stage: identity.businessStage,
			id: identity.businessId,
			begin_at: identity.beginAt,
			name: identity.businessName
		};
		let parsed;
		begin("generation");
		const generationTimeout = AbortSignal.timeout(deps.timeoutMs ?? 18e4);
		activeSignal = signal ? AbortSignal.any([signal, generationTimeout]) : generationTimeout;
		try {
			parsed = record$1(await post("generateImage", {
				payload: JSON.stringify({
					model: "ge3i",
					prompt: request.prompt,
					size: request.size ?? "1024x1024",
					metadata: { business }
				}),
				encodeVersion: "1",
				sessionId: identity.sessionId,
				requestId
			}, deps, activeSignal, identity.requestSetId, signal, business));
		} catch (error) {
			failure(error);
			if (signal?.aborted || error instanceof QoderLlmError && error.code === "ABORTED" || error instanceof Error && error.name === "AbortError") {
				if (error instanceof QoderLlmError && error.code === "ABORTED") throw error;
				throw new QoderLlmError(`Qoder ImageGen was cancelled (request ${requestId}).`, "ABORTED", { cause: error });
			}
			if (error instanceof QoderLlmError && error.source === "http") throw error;
			throw new QoderLlmError(`Qoder ImageGen did not confirm an outcome (request ${requestId}); do not automatically regenerate.`, "PROVIDER_ERROR", { cause: error });
		}
		imageUrl = string(record$1(Array.isArray(parsed?.data) ? parsed.data[0] : void 0)?.url);
		debug("Generation completed", { hasImageUrl: !!imageUrl });
		if (!imageUrl) throw new QoderLlmError(`Qoder ImageGen returned no image URL (request ${requestId}); do not automatically regenerate.`, "PROVIDER_ERROR");
		urlDiagnostic = inspectImageUrl(imageUrl);
		debug("Returned image URL", urlDiagnostic);
		let bytes;
		if (/^data:/iu.test(imageUrl)) {
			activeSignal = signal;
			activeSignal?.throwIfAborted();
			begin("data-url-decoding");
			bytes = decodeImageDataUrl(imageUrl);
			receivedBytes = bytes.length;
			debug("Data URL decoded", { receivedBytes });
		} else {
			let nextUrl = imageUrl;
			for (let redirects = 0; redirects <= maxImageRedirects; redirects++) {
				status = void 0;
				const timeout = AbortSignal.timeout(deps.downloadTimeoutMs ?? imageDownloadTimeoutMs);
				activeSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
				begin("url-dns-validation");
				activeSignal.throwIfAborted();
				urlDiagnostic = inspectImageUrl(nextUrl);
				const target = await downloadUrl(nextUrl, deps, activeSignal, (hostname) => {
					debug("URL validated", {
						hostname,
						passed: true,
						redirects
					});
					begin("dns-validation");
				});
				debug("URL and DNS validated", {
					hostname: new URL(target.url).hostname,
					addressCount: target.addresses.length,
					passed: true,
					redirects
				});
				begin("download");
				const response = await abortableImageOperation((deps.download ?? pinnedDownload)(target.url, {
					signal: activeSignal,
					redirect: "manual",
					credentials: "omit",
					headers: {
						Accept: "image/*",
						"Accept-Encoding": "identity"
					}
				}, target.addresses), activeSignal);
				status = response.status;
				const rawType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
				const contentType = [
					"image/png",
					"image/jpeg",
					"image/webp",
					"image/gif",
					"image/avif",
					"text/html",
					"application/json",
					"application/octet-stream",
					"binary/octet-stream"
				].includes(rawType ?? "") ? rawType : rawType ? "other" : void 0;
				const rawLength = response.headers.get("content-length");
				const contentLength = rawLength !== null && /^\d{1,15}$/.test(rawLength) ? Number(rawLength) : void 0;
				debug("Download response headers", {
					status,
					contentType,
					contentLength,
					redirects
				});
				if ([
					301,
					302,
					303,
					307,
					308
				].includes(status)) {
					const location = response.headers.get("location");
					await response.body?.cancel();
					begin("redirect-validation");
					if (!location) throw new Error("Image redirect is missing Location");
					if (redirects === maxImageRedirects) throw new Error("Generated image exceeded 5 redirects");
					try {
						nextUrl = new URL(location, target.url).href;
					} catch {
						throw new Error("Invalid image redirect URL");
					}
					urlDiagnostic = inspectImageUrl(nextUrl);
					if (urlDiagnostic.rejection || urlDiagnostic.protocol === "data:") throw new Error("Unsafe image redirect URL");
					debug("Following redirect", {
						redirects: redirects + 1,
						imageUrl: urlDiagnostic
					});
					continue;
				}
				try {
					if (!response.ok) throw new Error("Image download rejected");
					validateImageContentType(response.headers.get("content-type"));
					if (Number(response.headers.get("content-length")) > maxImageBytes) throw new Error("Generated image exceeds 32 MiB limit");
					if (!response.body) throw new Error("Generated image is empty");
					const reader = response.body.getReader();
					const chunks = [];
					let length = 0;
					try {
						while (true) {
							activeSignal.throwIfAborted();
							const chunk = await abortableImageOperation(reader.read(), activeSignal);
							if (chunk.done) break;
							length += chunk.value.length;
							receivedBytes = length;
							if (length > maxImageBytes) throw new Error("Generated image exceeds 32 MiB limit");
							chunks.push(chunk.value);
						}
					} finally {
						await reader.cancel().catch(() => {});
						reader.releaseLock();
					}
					bytes = new Uint8Array(Buffer.concat(chunks, length));
				} finally {
					await response.body?.cancel().catch(() => {});
				}
				debug("Download completed", {
					receivedBytes,
					redirects
				});
				break;
			}
		}
		if (!bytes) throw new Error("Image download rejected");
		begin("image-validation");
		const mediaType = imageMediaType(bytes);
		debug("Image validated", {
			mediaType,
			receivedBytes
		});
		identity.markStepCompleted();
		return {
			bytes,
			mediaType,
			requestId,
			imageUrl
		};
	} catch (error) {
		if (!failureLogged) failure(error);
		if (imageUrl) throw new QoderImageDeliveryError(requestId, imageUrl, error);
		throw error;
	}
}
//#endregion
//#region src/qoder/transport/search.ts
/**
* Web search transport client communicating with the Qoder center service.
*
* Dispatches query requests to the center-hosted `oneSearch` route using the
* subscriber's COSY credentials, handling payload serialization, signing,
* 401/403 credential refresh retry, and mapping to DSH WebSearchResult.
*
* @module dsh-qoder-worker/qoder/transport/search
*/
const defaultSearchTimeoutMs = 3e4;
function searchAborted(signal, fallback) {
	return new WebError("Web search was cancelled.", "WEB_ABORTED", { cause: signal?.aborted === true ? signal.reason : fallback });
}
function isAbortError(error) {
	return error instanceof DOMException && error.name === "AbortError";
}
var QoderSearchClient = class {
	fetchImpl;
	region;
	logger;
	timeoutMs;
	resolveCredentials;
	refreshCredentials;
	now;
	constructor(options) {
		this.fetchImpl = options.fetch ?? globalThis.fetch;
		this.region = options.region ?? "global";
		this.logger = options.logger;
		this.timeoutMs = options.timeoutMs ?? defaultSearchTimeoutMs;
		this.resolveCredentials = options.resolveCredentials;
		this.refreshCredentials = options.refreshCredentials;
		this.now = options.now ?? Date.now;
	}
	async search(request, signal) {
		if (signal?.aborted) throw searchAborted(signal);
		let credentials = await this.resolveCredentials(signal);
		if (signal?.aborted) throw searchAborted(signal);
		const first = await this.attempt(request, credentials, signal);
		if (first.result !== void 0) return first.result;
		if (first.retryable && this.refreshCredentials !== void 0) {
			this.logger?.debug?.("[web-search] refreshing credentials before retry", {
				region: this.region,
				reason: first.reason
			});
			try {
				credentials = await this.refreshCredentials(credentials, signal);
			} catch (error) {
				if (signal?.aborted) throw searchAborted(signal, error);
				throw new WebError(`Qoder credential refresh failed: ${String(error)}`, "WEB_PROVIDER_ERROR", { cause: error });
			}
			const second = await this.attempt(request, credentials, signal);
			if (second.result !== void 0) return second.result;
			throw new WebError(`Qoder web search failed: ${second.reason}`, "WEB_PROVIDER_ERROR");
		}
		throw new WebError(`Qoder web search failed: ${first.reason}`, "WEB_PROVIDER_ERROR");
	}
	async attempt(request, credentials, signal) {
		const url = getQoderWebSearchUrl(this.region);
		const innerPayload = {
			query: request.query,
			timeRange: "NoLimit",
			contents: {
				mainText: false,
				markdownText: false,
				summary: false
			}
		};
		const encodedBody = qoderEncodeBody(JSON.stringify({
			payload: JSON.stringify(innerPayload),
			encodeVersion: "1"
		}));
		const timeout = AbortSignal.timeout(this.timeoutMs);
		const requestSignal = signal !== void 0 ? AbortSignal.any([signal, timeout]) : timeout;
		const startedAt = this.now();
		this.logger?.debug?.("[web-search] started", {
			region: this.region,
			url,
			query: request.query
		});
		let response;
		try {
			const authHeaders = buildAuthHeaders(encodedBody, url, credentials);
			response = await this.fetchImpl(url, {
				method: "POST",
				headers: {
					...authHeaders,
					"Content-Type": "application/json",
					"Accept": "application/json",
					"Accept-Encoding": "identity"
				},
				body: encodedBody,
				signal: requestSignal
			});
		} catch (error) {
			if (signal?.aborted) throw searchAborted(signal, error);
			if (timeout.aborted || isAbortError(error)) return {
				retryable: false,
				reason: "request timed out"
			};
			this.logger?.warn?.("[web-search] network failure", { region: this.region }, redactLogValue(error));
			return {
				retryable: false,
				reason: `network failure: ${String(error)}`
			};
		}
		const elapsedMs = this.now() - startedAt;
		this.logger?.debug?.("[web-search] response received", {
			status: response.status,
			elapsedMs
		});
		if (!response.ok) return {
			retryable: response.status === 401 || response.status === 403,
			reason: `HTTP ${response.status} ${response.statusText}`.trim()
		};
		let text;
		try {
			text = await readLimitedText(response, defaultMaxJsonBytes, "Qoder web search response");
		} catch (error) {
			if (signal?.aborted) throw searchAborted(signal, error);
			return {
				retryable: false,
				reason: `failed to read response body: ${String(error)}`
			};
		}
		let parsed;
		try {
			parsed = JSON.parse(text);
		} catch (error) {
			return {
				retryable: false,
				reason: `invalid JSON response: ${String(error)}`
			};
		}
		if (parsed.errorCode != null && parsed.errorCode !== 0) return {
			retryable: false,
			reason: `backend error code ${parsed.errorCode}: ${parsed.errorMsg ?? "unknown"}`
		};
		const rawItems = parsed.pageItems ?? [];
		const sources = [];
		const seen = /* @__PURE__ */ new Set();
		for (const item of rawItems) {
			if (!item.link || item.link.trim().length === 0) continue;
			const link = item.link.trim();
			if (seen.has(link)) continue;
			seen.add(link);
			sources.push({
				url: link,
				...item.title !== void 0 && item.title.trim().length > 0 ? { title: item.title.trim() } : {},
				...item.snippet !== void 0 && item.snippet.trim().length > 0 ? { snippet: item.snippet.trim() } : {},
				...item.publishedAt !== void 0 && item.publishedAt.trim().length > 0 ? { publishedAt: item.publishedAt.trim() } : {}
			});
		}
		this.logger?.debug?.("[web-search] succeeded", {
			region: this.region,
			resultsCount: sources.length,
			elapsedMs
		});
		return {
			result: {
				sources,
				truncated: false
			},
			retryable: false,
			reason: ""
		};
	}
};
//#endregion
//#region src/qoder/transport/request-compression.ts
/** qodercli-compatible request compression and endpoint capability recovery. */
const requestCompressionDisableTtlMs = 1800 * 1e3;
const disabledEndpoints = /* @__PURE__ */ new Map();
function endpointDisabled(key, now = Date.now()) {
	const expiresAt = disabledEndpoints.get(key);
	if (expiresAt === void 0) return false;
	if (now >= expiresAt) {
		disabledEndpoints.delete(key);
		return false;
	}
	return true;
}
function disableEndpoint(key, now = Date.now()) {
	disabledEndpoints.set(key, now + requestCompressionDisableTtlMs);
}
function endpointKey(protocol, url) {
	const { origin, pathname } = new URL(url);
	return `${protocol}:${origin}${pathname}`;
}
function vpcEndpoint(url) {
	const host = new URL(url).hostname.toLowerCase().replace(/\.$/u, "");
	return host === "vpc.qoder.com.cn" || host.endsWith(".vpc.qoder.com.cn");
}
const defaultRequestCompressionMinChars = 4096;
function compressionRejection(status, text, protocol) {
	if (status === 415 && /zstd|content[- ]encoding|compressed (?:request|body)/iu.test(text)) return "unsupported_encoding";
	if (status === 400 && /invalid.*json|invalid character|parse.*json|unexpected token|not valid json/iu.test(text) && /\\x28|\\u0028|0x28|(?:character|token)\s*['"]\(['"]/iu.test(text)) return "invalid_json_at_origin";
	if (protocol === "legacy" && status === 403) {
		let payload;
		try {
			payload = JSON.parse(text);
		} catch {
			return;
		}
		if (payload && typeof payload === "object") {
			const root = payload;
			const error = root.error && typeof root.error === "object" ? root.error : root;
			if (String(error.code) === "101" && /signature (?:is )?invalid/iu.test(text)) return "signature_invalid";
		}
	}
}
/** Probe only rejection responses, without consuming the transport's response. */
async function probe(response, protocol, signal) {
	if (![
		400,
		403,
		415
	].includes(response.status)) return void 0;
	const reader = response.clone().body?.getReader();
	if (!reader) return void 0;
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(1e3)]);
	const decoder = new TextDecoder();
	let remaining = 8192;
	let text = "";
	let truncated = false;
	const interrupted = () => {
		reader.cancel().catch(() => void 0);
	};
	deadline.addEventListener("abort", interrupted, { once: true });
	try {
		if (deadline.aborted) return void 0;
		while (remaining > 0 && !deadline.aborted) {
			const { value, done } = await reader.read();
			if (done) break;
			if (value.byteLength >= remaining) truncated = true;
			text += decoder.decode(value.subarray(0, remaining), { stream: true });
			remaining -= Math.min(value.byteLength, remaining);
			try {
				JSON.parse(text);
				break;
			} catch {}
		}
		text += decoder.decode();
		return {
			status: response.status,
			contentType: response.headers.get("content-type"),
			serverRequestId: response.headers.get("x-request-id") ?? void 0,
			body: text,
			bodyTruncated: truncated,
			probeTimedOut: deadline.aborted,
			reason: deadline.aborted ? void 0 : compressionRejection(response.status, text, protocol)
		};
	} catch {
		return;
	} finally {
		deadline.removeEventListener("abort", interrupted);
		reader.cancel().catch(() => void 0);
	}
}
/** One instance per prepared model request; endpoint decisions survive requests. */
var QoderRequestCompression = class {
	fallbackAttempted = false;
	pendingConfirmation;
	compressedEndpoint;
	diagnostics;
	async send(options) {
		const { url, protocol, body, headers, signal, logger, requestId } = options;
		let identityReason;
		const dispatch = (wireBody, wireHeaders) => {
			this.diagnostics = {
				encoding: new Headers(wireHeaders).get("content-encoding") ?? "identity",
				originalBytes: Buffer.byteLength(body),
				sentBytes: typeof wireBody === "string" ? Buffer.byteLength(wireBody) : wireBody.byteLength,
				...identityReason === void 0 ? {} : { reason: identityReason }
			};
			logger?.debug?.("[Qoder Request] Dispatch", {
				requestId,
				protocol,
				...this.diagnostics
			});
			return options.dispatch(wireBody, wireHeaders);
		};
		signal.throwIfAborted();
		const enabled = options.enabled ?? false;
		const key = endpointKey(protocol, url);
		const minChars = options.minChars ?? 4096;
		const level = options.level ?? 1;
		const existingEncoding = new Headers(headers).get("content-encoding");
		identityReason = !enabled ? "disabled" : this.fallbackAttempted ? "fallback_already_attempted" : vpcEndpoint(url) ? "vpc_endpoint" : endpointDisabled(key) ? "endpoint_disabled" : body.length < minChars ? "below_threshold" : typeof zlib.zstdCompress !== "function" || zlib.constants.ZSTD_c_compressionLevel === void 0 ? "native_unavailable" : existingEncoding && existingEncoding !== "identity" ? "existing_encoding" : void 0;
		if (identityReason) return dispatch(body, headers);
		let compressed;
		const original = Buffer.from(body, "utf8");
		try {
			compressed = await promisify(zlib.zstdCompress)(original, { params: { [zlib.constants.ZSTD_c_compressionLevel]: level } });
		} catch {
			signal.throwIfAborted();
			identityReason = "compression_error";
			logger?.warn?.("[Qoder Request] Zstd compression failed; sending identity", {
				requestId,
				protocol
			});
			return dispatch(body, headers);
		}
		signal.throwIfAborted();
		if (compressed.byteLength >= original.byteLength) {
			identityReason = "not_smaller";
			return dispatch(body, headers);
		}
		const identityHeaders = Object.fromEntries(Object.entries(headers).filter(([key]) => !["content-length", "content-encoding"].includes(key.toLowerCase())));
		logger?.debug?.("[Qoder Request] Sending zstd", {
			requestId,
			protocol,
			originalBytes: original.byteLength,
			compressedBytes: compressed.byteLength,
			level
		});
		this.compressedEndpoint = key;
		const response = await dispatch(new Uint8Array(compressed), {
			...identityHeaders,
			"Content-Encoding": "zstd"
		});
		const rejection = await probe(response, protocol, signal);
		signal.throwIfAborted();
		if (rejection && options.onRejection) try {
			await options.onRejection(rejection);
		} catch {
			logger?.warn?.("[Qoder Request] Compression rejection capture failed", {
				requestId,
				protocol,
				status: response.status
			});
		}
		signal.throwIfAborted();
		if (!rejection?.reason) return response;
		if (protocol === "legacy") {
			response.body?.cancel().catch(() => void 0);
			this.rejectLegacy(response.status, rejection.reason);
		}
		this.fallbackAttempted = true;
		identityReason = rejection.reason;
		logger?.debug?.("[Qoder Request] Retrying identity", {
			requestId,
			protocol,
			reason: rejection.reason,
			status: response.status
		});
		response.body?.cancel().catch(() => void 0);
		const identityResponse = await dispatch(body, identityHeaders);
		this.pendingConfirmation = key;
		return identityResponse;
	}
	confirm() {
		if (this.pendingConfirmation) disableEndpoint(this.pendingConfirmation);
		this.pendingConfirmation = void 0;
		this.compressedEndpoint = void 0;
	}
	/** Legacy may reject the encoding in its SSE envelope before model output. */
	rejectLegacyError(error) {
		if (!(error instanceof QoderLlmError) || !this.compressedEndpoint) return;
		const status = error.failure.status;
		const cause = error.cause;
		if (typeof status !== "number") return;
		const rejection = compressionRejection(status, typeof cause === "string" ? cause : JSON.stringify(cause) ?? "", "legacy");
		if (rejection) this.rejectLegacy(status, rejection);
	}
	rejectLegacy(status, reason) {
		if (this.compressedEndpoint) disableEndpoint(this.compressedEndpoint);
		throw new QoderLlmError(`Qoder rejected Zstd (${reason}); retry without compression.`, "TRANSPORT", { status });
	}
};
//#endregion
//#region src/qoder/transport/wire/queue.ts
/** Decode queue fields from the provider's nested JSON envelopes, never from prose. */
function records(value) {
	const pending = [value];
	const seen = /* @__PURE__ */ new Set();
	const result = [];
	for (let count = 0; pending.length && count < 64; count++) {
		let next = pending.shift();
		if (typeof next === "string") {
			if (next.length > 65536) continue;
			try {
				next = JSON.parse(next);
			} catch {
				continue;
			}
		}
		if (!next || typeof next !== "object" || Array.isArray(next) || seen.has(next)) continue;
		seen.add(next);
		const record = next;
		result.push(record);
		for (const key of [
			"error",
			"data",
			"result",
			"message",
			"body",
			"cause",
			"queue",
			"details",
			"qoderApiError",
			"providerError"
		]) if (record[key] !== void 0) pending.push(record[key]);
	}
	return result;
}
function boolean(value) {
	return value === true || value === "true" ? true : value === false || value === "false" ? false : void 0;
}
function number(value) {
	if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return void 0;
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed >= 0 && parsed <= Number.MAX_SAFE_INTEGER / 1e3 ? parsed : void 0;
}
function status(record) {
	const result = {};
	for (const key of ["isQueued", "serviceAvailable"]) {
		const value = boolean(record[key]);
		if (value !== void 0) result[key] = value;
	}
	for (const key of [
		"queueCount",
		"waitTime",
		"retryAfterSeconds"
	]) {
		const value = number(record[key]);
		if (value !== void 0) result[key] = value;
	}
	for (const key of ["modelKey", "queueType"]) {
		const value = record[key];
		if (typeof value === "string" && value.trim() && value.length <= 256) result[key] = value.trim();
	}
	return result;
}
function parseQueueStatus(value) {
	for (const record of records(value)) {
		const parsed = status(record);
		if (parsed.isQueued !== void 0 || parsed.serviceAvailable !== void 0) return parsed;
	}
}
function queuedError(value) {
	const candidates = records(value);
	if (!candidates.some((record) => String(record.code) === "10605" || boolean(record.isQueued) === true)) return void 0;
	return new QoderModelQueuedError(candidates.map(status).find((candidate) => candidate.isQueued === true || candidate.waitTime !== void 0) ?? candidates.map(status).find((candidate) => Object.keys(candidate).length > 0) ?? {});
}
//#endregion
//#region src/qoder/transport/queue.ts
/** Queue polling and lease cleanup, scoped to one logical model call. */
function queueFailure(message, code = "QODER_QUEUE_FAILED") {
	const error = new QoderLlmError(message, code);
	error.upstreamCode = "10605";
	return error;
}
function checkAbort(signal) {
	if (signal?.aborted) throw new QoderLlmError("Qoder request was aborted.", "ABORTED");
}
const queueClock = {
	now: () => performance.now(),
	sleep: (ms, signal) => new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new QoderLlmError("Qoder request was aborted.", "ABORTED"));
			return;
		}
		const abort = () => {
			clearTimeout(timer);
			reject(new QoderLlmError("Qoder request was aborted.", "ABORTED"));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", abort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", abort, { once: true });
	})
};
/** A cancellable deadline with no surviving timers, including failed operations. */
async function bounded(ms, signal, run) {
	checkAbort(signal);
	const controller = new AbortController();
	const onAbort = () => controller.abort(signal?.reason);
	signal?.addEventListener("abort", onAbort, { once: true });
	const timer = setTimeout(() => controller.abort(/* @__PURE__ */ new Error("Qoder queue operation timed out.")), Math.max(1, Math.ceil(ms)));
	let stop = () => {};
	const interrupted = new Promise((_resolve, reject) => {
		stop = () => reject(signal?.aborted ? new QoderLlmError("Qoder request was aborted.", "ABORTED") : queueFailure("Qoder queue operation timed out."));
		controller.signal.addEventListener("abort", stop, { once: true });
	});
	try {
		return await Promise.race([run(controller.signal), interrupted]);
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
		controller.signal.removeEventListener("abort", stop);
		controller.abort();
	}
}
async function readBody(response, signal) {
	if (!response.body) return "";
	const reader = response.body.getReader();
	const cancel = () => {
		reader.cancel().catch(() => {});
	};
	signal.addEventListener("abort", cancel, { once: true });
	const decoder = new TextDecoder();
	let bytes = 0;
	let text = "";
	try {
		checkAbort(signal);
		while (true) {
			const { done, value } = await reader.read();
			checkAbort(signal);
			if (done) return text + decoder.decode();
			bytes += value.byteLength;
			if (bytes > 65536) throw queueFailure("Qoder queue response exceeded its size limit.");
			text += decoder.decode(value, { stream: true });
		}
	} finally {
		signal.removeEventListener("abort", cancel);
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}
function queueInterval(seconds) {
	if (typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0) return Math.min(3e4, Math.max(500, seconds * 1e3));
	return 1e4;
}
const anonymousLeaseScopes = /* @__PURE__ */ new Map();
function anonymousLeaseHandle(key, clock) {
	let scope = anonymousLeaseScopes.get(key);
	if (scope === void 0) {
		scope = {
			references: 0,
			elapsed: () => 0,
			leases: /* @__PURE__ */ new Map()
		};
		anonymousLeaseScopes.set(key, scope);
	}
	if (scope.references === 0) {
		const startedAt = clock.now();
		scope.elapsed = () => Math.max(0, clock.now() - startedAt);
	}
	scope.references += 1;
	let finished = false;
	return {
		ready: () => scope.cleanup ?? Promise.resolve(),
		entered(model, release) {
			if (!scope.leases.has(model)) scope.leases.set(model, release);
		},
		async finish() {
			if (finished) return;
			finished = true;
			scope.references -= 1;
			if (scope.references > 0) return;
			const elapsedMs = scope.elapsed();
			const leases = [...scope.leases.values()];
			scope.leases.clear();
			const releaseCleanup = () => Promise.allSettled(leases.map((release) => release(elapsedMs))).then(() => void 0);
			const cleanup = scope.cleanup === void 0 ? releaseCleanup() : scope.cleanup.then(releaseCleanup);
			scope.cleanup = cleanup;
			await cleanup;
			if (scope.cleanup === cleanup) {
				scope.cleanup = void 0;
				if (scope.references === 0 && anonymousLeaseScopes.get(key) === scope) anonymousLeaseScopes.delete(key);
			}
		}
	};
}
var ModelQueue = class {
	callId = randomUUID();
	options;
	clock;
	maxWaitMs;
	models = /* @__PURE__ */ new Set();
	deferred = /* @__PURE__ */ new Set();
	anonymousLease;
	waitMs = 0;
	recoveries = 0;
	constructor(options) {
		this.options = options;
		this.clock = options.clock ?? queueClock;
		this.maxWaitMs = options.maxWaitMs ?? 12e4;
		if (!Number.isSafeInteger(this.maxWaitMs) || this.maxWaitMs <= 0 || this.maxWaitMs > 2147483647) throw new Error("modelQueueMaxWaitMs must be a positive integer no greater than 2147483647");
		this.anonymousLease = !options.dshSessionId || options.onLease === void 0 ? anonymousLeaseHandle(JSON.stringify([
			options.region,
			options.subscriberId,
			options.requestSetId,
			options.model
		]), this.clock) : void 0;
	}
	publish(update) {
		try {
			this.options.onUpdate?.(update);
		} catch {
			this.options.logger?.warn?.("[Qoder Queue] Status observer failed");
		}
	}
	clear() {
		this.publish({
			type: "clear",
			callId: this.callId
		});
	}
	/** Wait for a prior request-set lease release before reusing its identity. */
	async ready() {
		const signal = this.options.signal;
		checkAbort(signal);
		const barrier = this.anonymousLease?.ready();
		if (signal === void 0 || barrier === void 0) {
			await barrier;
			return;
		}
		let abort;
		const interrupted = new Promise((_resolve, reject) => {
			abort = () => reject(new QoderLlmError("Qoder request was aborted.", "ABORTED"));
			signal.addEventListener("abort", abort, { once: true });
		});
		try {
			await Promise.race([barrier, interrupted]);
		} finally {
			signal.removeEventListener("abort", abort);
		}
	}
	/** Register even a queue signal rejected by the output guard, so cleanup still runs. */
	entered(status) {
		const model = status.modelKey ?? this.options.model;
		if (this.models.has(model)) return;
		this.models.add(model);
		if (this.anonymousLease !== void 0) {
			this.anonymousLease.entered(model, (elapsedMs) => this.release(model, elapsedMs));
			return;
		}
		if (this.options.dshSessionId && this.options.onLease) {
			const key = JSON.stringify([
				this.options.region,
				this.options.subscriberId,
				this.options.requestSetId,
				model
			]);
			if (this.options.onLease({
				key,
				sessionId: this.options.dshSessionId,
				release: () => this.release(model, Math.max(0, Date.now() - (this.options.runStartedAt ?? Date.now())))
			})) this.deferred.add(model);
		}
	}
	async wait(initial, requestId) {
		this.entered(initial);
		if (this.recoveries >= 10) throw queueFailure("Qoder queue recovery limit reached.", "QODER_QUEUE_LIMIT");
		const started = this.clock.now();
		let status = initial;
		const remaining = () => this.maxWaitMs - this.waitMs - (this.clock.now() - started);
		const assertTime = () => {
			checkAbort(this.options.signal);
			if (remaining() <= 0) {
				const detail = [
					status.queueType === void 0 ? void 0 : `queueType=${status.queueType}`,
					status.queueCount === void 0 ? void 0 : `queueCount=${status.queueCount}`,
					status.waitTime === void 0 ? void 0 : `waitTime=${status.waitTime}s`,
					status.serviceAvailable === void 0 ? void 0 : `serviceAvailable=${status.serviceAvailable}`
				].filter((part) => part !== void 0).join(" ");
				throw queueFailure(`Qoder upstream queue did not release the request (budget ${Math.round(this.maxWaitMs / 1e3)}s exhausted${detail ? `: ${detail}` : ""}). Upstream 10605/RESOURCE_LIMIT usually means this account is throttled: retry later, pick another model, or use an enterprise account.`, "QODER_QUEUE_TIMEOUT");
			}
		};
		let failures = 0;
		let first = true;
		try {
			while (true) {
				assertTime();
				if (this.options.dshSessionId !== void 0) this.publish({
					type: "waiting",
					snapshot: {
						callId: this.callId,
						sessionId: this.options.dshSessionId,
						model: status.modelKey ?? this.options.model,
						...this.options.modelName ? { modelName: this.options.modelName } : {},
						...status.queueCount === void 0 ? {} : { queueCount: status.queueCount },
						...status.waitTime === void 0 ? {} : { waitTimeMs: status.waitTime * 1e3 },
						...status.serviceAvailable === void 0 ? {} : { serviceAvailable: status.serviceAvailable },
						waitElapsedMs: this.waitMs + Math.max(0, this.clock.now() - started),
						maxWaitMs: this.maxWaitMs,
						updatedAt: Date.now()
					}
				});
				if (!first) await this.clock.sleep(Math.min(queueInterval(status.retryAfterSeconds), remaining()), this.options.signal);
				first = false;
				assertTime();
				try {
					const next = await this.poll(status, requestId, remaining());
					status = {
						...next,
						modelKey: next.modelKey ?? status.modelKey,
						queueType: next.queueType ?? status.queueType
					};
					failures = 0;
					this.entered(status);
					if (status.isQueued === false && status.serviceAvailable !== false) {
						if (status.retryAfterSeconds !== void 0 && status.retryAfterSeconds > 0) await this.clock.sleep(Math.min(queueInterval(status.retryAfterSeconds), remaining()), this.options.signal);
						assertTime();
						this.recoveries++;
						return;
					}
					if (status.isQueued !== true && status.serviceAvailable !== false) throw queueFailure("Qoder returned an invalid queue state.", "QODER_QUEUE_INVALID_STATE");
				} catch (error) {
					assertTime();
					if (error instanceof QoderLlmError && [
						"QODER_QUEUE_UNAVAILABLE",
						"QODER_QUEUE_INVALID_STATE",
						"QODER_QUEUE_IDENTITY"
					].includes(error.code)) throw error;
					if (++failures >= 3) throw queueFailure("Qoder queue status polling failed three consecutive times.");
					this.options.logger?.warn?.("[Qoder Queue] Status poll failed; will retry", { failures });
					status = {
						...status,
						retryAfterSeconds: void 0
					};
				}
			}
		} finally {
			this.waitMs += Math.max(0, this.clock.now() - started);
			this.clear();
		}
	}
	async poll(status, requestId, remainingMs) {
		const url = getQoderQueueStatusUrl(this.options.region, {
			requestSetId: this.options.requestSetId,
			modelKey: status.modelKey ?? this.options.model,
			queueType: status.queueType
		});
		return bounded(remainingMs, this.options.signal, async (signal) => {
			for (let attempt = 0; attempt < 2; attempt++) {
				const credentials = await this.options.credentials(attempt > 0, signal);
				checkAbort(signal);
				const outcome = await bounded(Math.min(3e4, remainingMs), signal, async (httpSignal) => {
					const response = await this.options.fetch(url, {
						method: "GET",
						headers: {
							...attributionHeaders(),
							...buildAuthHeaders(null, url, credentials),
							Accept: "application/json",
							"Accept-Encoding": "identity",
							"X-Request-Id": requestId,
							"X-Session-ID": this.options.sessionId
						},
						signal: httpSignal
					});
					return {
						status: response.status,
						ok: response.ok,
						body: await readBody(response, httpSignal)
					};
				});
				if ((outcome.status === 401 || outcome.status === 403) && attempt === 0) continue;
				if (outcome.status === 404) throw queueFailure("Qoder queue endpoint is unavailable.", "QODER_QUEUE_UNAVAILABLE");
				if (!outcome.ok) throw queueFailure(`Qoder queue status returned HTTP ${outcome.status}.`);
				const parsed = parseQueueStatus(outcome.body);
				if (!parsed) throw queueFailure("Qoder returned a malformed queue status.");
				return parsed;
			}
			throw queueFailure("Qoder queue authentication failed.");
		});
	}
	/** Best-effort cleanup has an independent signal even after caller cancellation. */
	async finish(elapsedMs) {
		this.clear();
		if (this.anonymousLease !== void 0) {
			await this.anonymousLease.finish();
			this.models.clear();
			return;
		}
		const models = [...this.models].filter((model) => !this.deferred.has(model));
		this.models.clear();
		await Promise.allSettled(models.map((model) => this.release(model, elapsedMs)));
	}
	async release(model, elapsedMs) {
		try {
			await bounded(3e3, void 0, async (signal) => {
				const credentials = await this.options.credentials(false, signal);
				checkAbort(signal);
				const url = getQoderQueueFinishUrl(this.options.region);
				const body = JSON.stringify({
					payload: JSON.stringify({
						model_key: model,
						request_set_id: this.options.requestSetId,
						user_id: credentials.userID,
						time_consumed: Math.max(0, Math.round(elapsedMs))
					}),
					encodeVersion: "1"
				});
				const response = await this.options.fetch(url, {
					method: "POST",
					headers: {
						...attributionHeaders(),
						...buildAuthHeaders(body, url, credentials),
						"Content-Type": "application/json",
						Accept: "application/json",
						"X-Request-Id": randomUUID()
					},
					body,
					signal
				});
				await readBody(response, signal);
				if (!response.ok) throw queueFailure("Qoder lease release failed.");
			});
		} catch {
			this.options.logger?.warn?.("[Qoder Queue] Finish failed; server TTL will release the lease");
		}
	}
};
//#endregion
//#region src/qoder/transport/wire/serialize.ts
function encodeQoderRequest(prepared) {
	return {
		request_id: prepared.requestId,
		request_set_id: prepared.requestSetId,
		chat_record_id: prepared.chatRecordId,
		session_id: prepared.sessionId,
		stream: true,
		chat_task: "FREE_INPUT",
		is_reply: true,
		is_retry: false,
		source: 1,
		version: "3",
		session_type: "qodercli",
		agent_id: "agent_common",
		task_id: prepared.taskId,
		code_language: "",
		chat_prompt: "",
		image_urls: null,
		aliyun_user_type: "",
		system: prepared.messages.filter((message) => message.role === "system").flatMap((message) => typeof message.content === "string" && message.content.length > 0 ? [{
			type: "text",
			text: message.content
		}] : []),
		messages: prepared.messages,
		tools: prepared.tools,
		parameters: {
			max_tokens: prepared.maxTokens,
			...prepared.contextLength === void 0 ? {} : { context_length: prepared.contextLength },
			...prepared.reasoningEffort === void 0 ? {} : { reasoning_effort: prepared.reasoningEffort }
		},
		chat_context: {
			chatPrompt: "",
			imageUrls: null,
			extra: {
				context: [],
				modelConfig: {
					key: prepared.modelKey,
					is_reasoning: prepared.isReasoning
				},
				originalContent: prepared.lastUserText
			},
			features: [],
			text: prepared.lastUserText
		},
		model_config: {
			key: prepared.modelKey,
			is_reasoning: prepared.isReasoning,
			max_output_tokens: prepared.maxTokens,
			source: prepared.modelSource,
			...prepared.contextConfig === void 0 ? {} : { context_config: prepared.contextConfig }
		},
		business: prepared.business
	};
}
//#endregion
//#region src/qoder/transport/wire/stream-chunks.ts
/** Convert decoded Qoder model frames into DSH stream chunks. */
const doneMarker = "[DONE]";
const defaultMaxSseBufferChars = 2 * 1024 * 1024;
function malformed$1(message) {
	return new QoderLlmError(message, "MALFORMED_RESPONSE");
}
/** Distinguish invalid JSON from a valid JSON value with an invalid model shape. */
var QoderMalformedJsonFrameError = class extends QoderLlmError {
	incomplete;
	auxiliary;
	constructor(incomplete = false, auxiliary = false) {
		super("Malformed model-server SSE JSON payload.", "MALFORMED_RESPONSE");
		this.incomplete = incomplete;
		this.auxiliary = auxiliary;
	}
};
function validateToolCall(state) {
	if (!state.id || !state.name) throw malformed$1("Qoder completed an unidentifiable tool call.");
	const args = state.arguments.trim() ? state.arguments : "{}";
	try {
		JSON.parse(args);
	} catch {
		throw malformed$1(`Qoder completed tool call "${state.name}" with malformed JSON arguments.`);
	}
	state.arguments = args;
}
function tokenUsage(innerChunk) {
	if (!innerChunk.usage) return void 0;
	const usage = innerChunk.usage;
	const promptTokens = usage.prompt_tokens ?? 0;
	const cacheReadTokens = usage.prompt_tokens_details?.cached_tokens ?? 0;
	const cacheWriteTokens = usage.prompt_tokens_details?.cache_write_tokens ?? 0;
	const reasoningTokens = usage.completion_tokens_details?.reasoning_tokens;
	return {
		inputTokens: Math.max(0, promptTokens - cacheReadTokens - cacheWriteTokens),
		outputTokens: usage.completion_tokens ?? 0,
		...cacheReadTokens > 0 ? { cacheReadTokens } : {},
		...cacheWriteTokens > 0 ? { cacheWriteTokens } : {},
		...reasoningTokens === void 0 ? {} : { reasoningTokens }
	};
}
function finishKind(value) {
	if (value === void 0 || value === null || value === "") return void 0;
	if (value === "stop") return "stop";
	if (value === "length") return "max-tokens";
	if (value === "tool_calls" || value === "toolUse" || value === "function_call") return "tool-calls";
	throw malformed$1(`Qoder returned unknown finish reason "${value}".`);
}
function isRefusal(choice) {
	const reason = choice.finish_reason;
	const refusal = choice.delta?.refusal;
	return reason === "content_filter" || reason === "refusal" || reason === "sensitive" || refusal === true || typeof refusal === "string" && refusal.trim().length > 0;
}
/** Whether a choice delta streams content, reasoning, or tool-call data. Control-only frames do not. */
function carriesStreamDelta(delta) {
	if (delta == null) return false;
	if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) return true;
	if (typeof delta.content === "string" && delta.content) return true;
	if (typeof delta.reasoning_content === "string" && delta.reasoning_content) return true;
	return false;
}
async function* parseQoderChunks(stream, decodeFrame, options = {}, behavior = {}) {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	const toolCalls = /* @__PURE__ */ new Map();
	let buffer = "";
	let eventData = [];
	let continuedEventData = [];
	let eventDataChars = 0;
	let eventType;
	let sourceEnded = false;
	let sawDone = false;
	let refused = false;
	let nextBlockIndex = 0;
	let activeTextual;
	let pendingUsage;
	let terminalKind = "stop";
	let sawFinishReason = false;
	let sawContent = false;
	const maxBufferChars = options.maxBufferChars ?? defaultMaxSseBufferChars;
	const closeTextual = () => {
		if (activeTextual === void 0) return [];
		const state = activeTextual;
		activeTextual = void 0;
		return [{
			type: "block-end",
			index: state.index,
			block: state.type === "text" ? {
				type: "text",
				text: state.text
			} : {
				type: "reasoning",
				text: state.text
			}
		}];
	};
	const appendSegment = (segment) => {
		if (!segment.text) return [];
		const chunks = [];
		sawContent = true;
		if (activeTextual?.type !== segment.type) {
			chunks.push(...closeTextual());
			activeTextual = {
				type: segment.type,
				index: nextBlockIndex++,
				text: ""
			};
			chunks.push({
				type: "block-start",
				index: activeTextual.index,
				blockType: segment.type
			});
		}
		activeTextual.text += segment.text;
		chunks.push(segment.type === "text" ? {
			type: "text-delta",
			index: activeTextual.index,
			text: segment.text
		} : {
			type: "reasoning-delta",
			index: activeTextual.index,
			text: segment.text
		});
		return chunks;
	};
	try {
		readStream: while (!sourceEnded && !sawDone) {
			const { done, value } = await reader.read();
			if (done) {
				sourceEnded = true;
				buffer += decoder.decode();
				if (buffer.length > 0 && !buffer.endsWith("\n")) buffer += "\n";
				buffer += "\n";
			} else {
				options.onActivity?.();
				buffer += decoder.decode(value, { stream: true });
			}
			while (!sawDone) {
				const lineEnd = buffer.indexOf("\n");
				if (lineEnd === -1) {
					const pending = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
					if ((pending.startsWith("data:") ? eventDataChars + pending.slice(pending.startsWith("data: ") ? 6 : 5).length + 1 : pending.length) > maxBufferChars) throw malformed$1("Qoder SSE frame exceeded its size limit.");
					break;
				}
				let line = buffer.substring(0, lineEnd);
				buffer = buffer.substring(lineEnd + 1);
				if (line.endsWith("\r")) line = line.slice(0, -1);
				if (!line.startsWith("data:") && line.length > maxBufferChars) throw malformed$1("Qoder SSE frame exceeded its size limit.");
				if (line.startsWith("event:")) {
					eventType = line.substring(6).trim();
					continue;
				}
				if (line.startsWith("data:")) {
					const value = line.substring(5);
					const data = value.startsWith(" ") ? value.substring(1) : value;
					eventData.push(data);
					if (behavior.recoverUnprefixedContinuations) continuedEventData.push(data);
					eventDataChars += data.length + 1;
					if (eventDataChars > maxBufferChars) throw malformed$1("Qoder SSE frame exceeded its size limit.");
					continue;
				}
				if (line !== "") {
					const jsonPropertyContinuation = /^:\s*(?:-?\d|true\b|false\b|null\b|["{\[\\])/u.test(line);
					if (behavior.recoverUnprefixedContinuations && continuedEventData.length > 0 && (!line.startsWith(":") || jsonPropertyContinuation) && !/^[a-zA-Z][\w-]*(?::|$)/u.test(line)) {
						const index = continuedEventData.length - 1;
						continuedEventData[index] += line;
						eventDataChars += line.length;
						if (eventDataChars > maxBufferChars) throw malformed$1("Qoder SSE frame exceeded its size limit.");
					}
					continue;
				}
				const rawData = eventData.join("\n").trim();
				const continuedData = continuedEventData.join("\n").trim();
				const frameEventType = eventType;
				eventData = [];
				continuedEventData = [];
				eventDataChars = 0;
				eventType = void 0;
				if (!rawData) continue;
				if (rawData === doneMarker) {
					options.onControlFrame?.("done");
					sawDone = true;
					break;
				}
				let innerChunk;
				let malformedDetails;
				try {
					const frameOptions = {
						...options,
						onMalformedFrame: (details) => {
							malformedDetails = {
								...details,
								atEof: sourceEnded,
								afterFinish: sawFinishReason
							};
						}
					};
					try {
						innerChunk = decodeFrame(rawData, frameOptions, frameEventType);
					} catch (error) {
						if (!(error instanceof QoderMalformedJsonFrameError) || !continuedData || continuedData === rawData) throw error;
						const originalDetails = malformedDetails;
						innerChunk = decodeFrame(continuedData, frameOptions, frameEventType);
						if (originalDetails) options.onMalformedFrame?.({
							...originalDetails,
							disposition: "recovered-continuation"
						});
					}
				} catch (error) {
					const malformedJson = error instanceof QoderMalformedJsonFrameError ? error : void 0;
					const skippedAfterFinish = behavior.ignoreMalformedAfterFinish && sawFinishReason && frameEventType !== "error" && malformedJson !== void 0;
					const skippedAuxiliary = !sourceEnded && behavior.allowIncompleteAuxiliaryFrames && malformedJson?.incomplete && malformedJson.auxiliary && frameEventType !== "error";
					if (malformedDetails !== void 0) options.onMalformedFrame?.({
						...malformedDetails,
						emptyChoicesPrefix: malformedJson?.auxiliary ?? false,
						disposition: skippedAfterFinish ? "skipped-after-finish" : skippedAuxiliary ? "skipped-auxiliary" : "rejected"
					});
					if (skippedAfterFinish) continue;
					if (sourceEnded && error instanceof QoderMalformedJsonFrameError && error.incomplete) throw new QoderLlmError("Qoder SSE connection ended with an incomplete JSON event before model completion.", "TRANSPORT");
					if (skippedAuxiliary) continue;
					throw error;
				}
				if (innerChunk === void 0) continue;
				if (innerChunk === doneMarker) {
					options.onControlFrame?.("done");
					sawDone = true;
					break;
				}
				pendingUsage = tokenUsage(innerChunk) ?? pendingUsage;
				if (innerChunk.choices?.some(isRefusal)) {
					refused = true;
					break readStream;
				}
				for (const choice of innerChunk.choices ?? []) {
					const kind = finishKind(choice.finish_reason);
					if (kind !== void 0) {
						terminalKind = kind;
						sawFinishReason = true;
					} else if (carriesStreamDelta(choice.delta)) sawFinishReason = false;
					const delta = choice.delta;
					if (!delta) continue;
					if (typeof delta.reasoning_content === "string" && delta.reasoning_content) for (const chunk of appendSegment({
						type: "reasoning",
						text: delta.reasoning_content
					})) yield chunk;
					if (typeof delta.content === "string" && delta.content) for (const chunk of appendSegment({
						type: "text",
						text: delta.content
					})) yield chunk;
					if (delta.tool_calls !== void 0) {
						if (!Array.isArray(delta.tool_calls)) throw malformed$1("Qoder tool-call delta is not an array.");
						for (const rawCall of delta.tool_calls) {
							if (typeof rawCall !== "object" || rawCall === null || Array.isArray(rawCall)) throw malformed$1("Qoder tool-call delta is not an object.");
							const upstreamIndex = rawCall.index ?? 0;
							if (!Number.isInteger(upstreamIndex) || upstreamIndex < 0) throw malformed$1("Qoder tool-call delta has an invalid index.");
							let calls = toolCalls.get(upstreamIndex);
							if (calls === void 0) {
								calls = {
									active: {
										id: "",
										name: "",
										arguments: ""
									},
									sealed: []
								};
								toolCalls.set(upstreamIndex, calls);
							}
							let state = calls.active;
							if (rawCall.id !== void 0) if (rawCall.id === "" || rawCall.id === null) {} else if (typeof rawCall.id !== "string") throw malformed$1("Qoder tool call has an invalid id.");
							else {
								if (state.id && state.id !== rawCall.id) {
									const name = rawCall.function?.name;
									if (typeof name !== "string" || !name || !state.arguments.trim()) throw malformed$1("Qoder changed a streamed tool-call id.");
									validateToolCall(state);
									calls.sealed.push(state);
									state = calls.active = {
										id: "",
										name: "",
										arguments: ""
									};
								}
								state.id = rawCall.id;
							}
							if (rawCall.function?.name !== void 0) {
								const name = rawCall.function.name;
								if (name === "" || name === null) {} else if (typeof name !== "string") throw malformed$1("Qoder tool call has an invalid name.");
								else {
									if (state.name && state.name !== name) throw malformed$1("Qoder changed a streamed tool-call name.");
									state.name = name;
								}
							}
							if (rawCall.function?.arguments !== void 0) {
								if (typeof rawCall.function.arguments !== "string") throw malformed$1("Qoder tool-call arguments delta is not a string.");
								state.arguments += rawCall.function.arguments;
							}
							if (state.id) options.onToolCall?.();
						}
					}
				}
			}
		}
	} finally {
		const cancelled = reader.cancel().catch(() => void 0);
		if (!refused) await cancelled;
		reader.releaseLock();
	}
	if (refused) {
		options.onRefusal?.();
		yield* closeTextual();
		if (pendingUsage) yield {
			type: "usage",
			usage: pendingUsage
		};
		yield {
			type: "finish",
			reason: { kind: "stop" }
		};
		return;
	}
	if (!sawDone && !sawFinishReason) throw new QoderLlmError("SSE stream ended prematurely without [DONE].", "TRANSPORT");
	for (const chunk of closeTextual()) yield chunk;
	const completedToolCalls = [];
	const seenToolCallIds = /* @__PURE__ */ new Set();
	for (const [, calls] of [...toolCalls.entries()].sort(([left], [right]) => left - right)) {
		validateToolCall(calls.active);
		for (const state of [...calls.sealed, calls.active]) {
			if (seenToolCallIds.has(state.id)) throw malformed$1("Qoder repeated a streamed tool-call id.");
			seenToolCallIds.add(state.id);
			completedToolCalls.push(state);
		}
	}
	for (const state of completedToolCalls) {
		const index = nextBlockIndex++;
		const id = ToolCallId(state.id);
		sawContent = true;
		yield {
			type: "block-start",
			index,
			blockType: "tool-call"
		};
		yield {
			type: "tool-call-delta",
			index,
			id,
			name: state.name,
			argumentsDelta: state.arguments
		};
		yield {
			type: "block-end",
			index,
			block: {
				type: "tool-call",
				id,
				name: state.name,
				arguments: state.arguments
			}
		};
	}
	if (pendingUsage) yield {
		type: "usage",
		usage: pendingUsage
	};
	if (!sawContent) {
		yield {
			type: "finish",
			reason: {
				kind: "error",
				failure: {
					message: "Model returned a completed response with no content.",
					code: EMPTY_RESPONSE_CODE
				}
			}
		};
		return;
	}
	yield {
		type: "finish",
		reason: { kind: toolCalls.size > 0 ? "tool-calls" : terminalKind }
	};
}
//#endregion
//#region src/qoder/transport/wire/control-frames.ts
function qoderControlFrameKind(data) {
	if (data === "[DONE]") return "done";
	if (data === "[NOT_EXCEED_QUOTA]") return "quota-available";
	if (data.startsWith("[EXCEED_QUOTA]")) return "quota-exceeded";
	if (data.startsWith("[NOTIFICATIONS]")) return "notifications";
}
//#endregion
//#region src/qoder/transport/wire/sse.ts
function malformed(message) {
	return new QoderLlmError(message, "MALFORMED_RESPONSE");
}
function decodeLegacyFrame(rawData, options) {
	const outerControlKind = qoderControlFrameKind(rawData);
	if (outerControlKind !== void 0) {
		options.onControlFrame?.(outerControlKind);
		return outerControlKind === "done" ? "[DONE]" : void 0;
	}
	let value;
	try {
		value = JSON.parse(rawData);
	} catch {
		throw malformed("Malformed outer SSE JSON payload received from Qoder.");
	}
	if (value === null || typeof value !== "object") throw malformed("Malformed outer SSE envelope received from Qoder.");
	const envelope = value;
	if (envelope.statusCodeValue !== void 0 && (typeof envelope.statusCodeValue !== "number" || !Number.isInteger(envelope.statusCodeValue) || envelope.statusCodeValue < 100 || envelope.statusCodeValue > 599)) throw malformed("Qoder SSE envelope has an invalid status code.");
	if (envelope.statusCodeValue !== void 0 && envelope.statusCodeValue !== 200) {
		const queued = options.queueRecovery ? queuedError(envelope.body ?? envelope) : void 0;
		if (queued) throw queued;
		throw qoderModelError(`Qoder service returned upstream error status ${envelope.statusCodeValue}`, {
			status: envelope.statusCodeValue,
			cause: envelope.body ?? envelope.message,
			source: "sse",
			headers: options.headers,
			httpStatus: options.httpStatus
		});
	}
	if (envelope.body !== void 0 && typeof envelope.body !== "string") throw malformed("Qoder SSE envelope has an invalid model body.");
	const body = typeof envelope.body === "string" ? envelope.body.trim() : "";
	if (!body) return void 0;
	const innerControlKind = qoderControlFrameKind(body);
	if (innerControlKind !== void 0) {
		if (innerControlKind !== "done") options.onControlFrame?.(innerControlKind);
		return innerControlKind === "done" ? "[DONE]" : void 0;
	}
	try {
		const inner = JSON.parse(body);
		if (inner === null || typeof inner !== "object") throw new Error("not an object");
		return inner;
	} catch {
		throw malformed("Malformed inner model payload received from Qoder.");
	}
}
function parseQoderSse(stream, options = {}) {
	return parseQoderChunks(stream, decodeLegacyFrame, options);
}
//#endregion
//#region src/qoder/transport/chat.ts
function aborted$2(message) {
	return new QoderLlmError(message, "ABORTED");
}
async function* streamQoderChat(options, model, credentials, messages, dependencies) {
	const prepared = await prepareQoderRequest(options, credentials.userID, messages, model, void 0, void 0, regionOf(dependencies.region), dependencies.hostRun);
	const request = encodeQoderRequest(prepared);
	request.session_type = regionOf(dependencies.region) === "china" ? "qoderclicn" : "qodercli";
	const startedAt = performance.now();
	let activeCredentials = credentials;
	const resolveCredentials = async (refresh, signal) => {
		const next = dependencies.resolveCredentials ? await dependencies.resolveCredentials(refresh, signal) : refresh && dependencies.refreshCredentials ? await dependencies.refreshCredentials(activeCredentials, signal) : activeCredentials;
		if (next.userID !== credentials.userID) throw queueFailure("Qoder subscriber changed during queue recovery.", "QODER_QUEUE_IDENTITY");
		activeCredentials = next;
		return next;
	};
	const queue = new ModelQueue({
		region: dependencies.region,
		fetch: dependencies.fetch,
		subscriberId: credentials.userID,
		requestSetId: request.request_set_id,
		sessionId: request.session_id,
		dshSessionId: options.purpose === void 0 && options.sessionId !== void 0 ? String(options.sessionId) : void 0,
		runStartedAt: request.business.begin_at,
		model: request.model_config.key,
		modelName: model?.name,
		signal: options.signal,
		maxWaitMs: dependencies.modelQueueMaxWaitMs,
		credentials: resolveCredentials,
		onUpdate: dependencies.onQueueUpdate,
		onLease: dependencies.onQueueLease,
		logger: dependencies.logger,
		clock: dependencies.queueClock
	});
	let dispatched = false;
	const clear = () => queue.clear();
	options.signal?.addEventListener("abort", clear, { once: true });
	try {
		await queue.ready();
		for (;;) {
			if (options.signal?.aborted) throw aborted$2("Request was aborted.");
			try {
				dispatched = true;
				for await (const chunk of streamAttempt(options, model, activeCredentials, request, dependencies)) {
					if (chunk.type === "finish" && chunk.reason.kind !== "error" && chunk.reason.kind !== "aborted") prepared.markStepCompleted();
					yield chunk;
				}
				return;
			} catch (error) {
				if (!(error instanceof QoderModelQueuedError)) throw error;
				queue.entered(error.queue);
				if (error.outputStarted) throw queueFailure("Qoder queued a request after output began; replay was stopped.", "QODER_QUEUE_AFTER_OUTPUT");
				await queue.wait(error.queue, request.request_id);
				await resolveCredentials(false, options.signal ?? new AbortController().signal);
				request.request_id = randomUUID();
				request.chat_record_id = request.request_id;
			}
		}
	} finally {
		options.signal?.removeEventListener("abort", clear);
		const cleanup = queue.finish(performance.now() - startedAt);
		if (dispatched || !options.signal?.aborted) await cleanup;
		else cleanup.catch(() => void 0);
	}
}
async function* streamAttempt(options, model, credentials, request, dependencies) {
	const encodedBytes = qoderEncodeBodyBytes(JSON.stringify(request));
	const chatUrl = getQoderChatUrl(dependencies.region);
	const requestController = new AbortController();
	let headerTimedOut = false;
	let idleTimedOut = false;
	let idleTimer;
	let chunkCount = 0;
	let outputStarted = false;
	let reqId;
	const startedAt = performance.now();
	let lastActivityAt = startedAt;
	const onCallerAbort = () => requestController.abort(options.signal?.reason);
	options.signal?.addEventListener("abort", onCallerAbort, { once: true });
	let headerTimer;
	const resetIdleTimer = () => {
		lastActivityAt = performance.now();
		if (idleTimer !== void 0) clearTimeout(idleTimer);
		idleTimer = setTimeout(() => {
			idleTimedOut = true;
			requestController.abort("stream idle timeout");
		}, dependencies.streamIdleTimeoutMs);
	};
	try {
		const markedTiers = Object.entries(request.model_config.context_config ?? {}).filter(([, tier]) => tier.is_default === true);
		dependencies.logger?.debug?.("[Qoder Stream] Request context", redactLogValue({
			sessionId: options.sessionId ?? null,
			requestId: request.request_id,
			model: request.model_config.key,
			region: dependencies.region,
			purpose: options.purpose ?? "chat",
			contextTier: markedTiers.length === 1 ? markedTiers[0]?.[0] ?? null : null,
			context_length: request.parameters.context_length ?? null
		}));
		const compression = new QoderRequestCompression();
		let response;
		let activeCredentials = credentials;
		for (let attempt = 0; attempt < 2; attempt++) {
			if (options.signal?.aborted) throw aborted$2("Request was aborted.");
			response = await compression.send({
				url: chatUrl,
				protocol: "legacy",
				body: encodedBytes.toString("latin1"),
				enabled: dependencies.requestCompression,
				minChars: dependencies.requestCompressionMinChars,
				level: dependencies.requestCompressionLevel,
				signal: requestController.signal,
				logger: dependencies.logger,
				requestId: request.request_id,
				dispatch: async (wireBody, headers) => {
					headerTimer = setTimeout(() => {
						headerTimedOut = true;
						requestController.abort("response header timeout");
					}, dependencies.responseHeaderTimeoutMs);
					try {
						dependencies.hostRun?.assertDispatchAllowed?.();
						const pending = dependencies.fetch(chatUrl, {
							method: "POST",
							headers,
							body: wireBody,
							signal: requestController.signal
						});
						dependencies.onBusinessRequest?.({
							business: request.business,
							sessionId: request.session_id,
							modelKey: request.model_config.key,
							credentials: activeCredentials
						});
						return await pending;
					} finally {
						clearTimeout(headerTimer);
					}
				},
				headers: {
					"content-type": "application/json",
					"accept": "text/event-stream",
					"cache-control": "no-cache",
					"connection": "keep-alive",
					"accept-encoding": "identity",
					"x-model-key": options.model || "cmodel",
					"x-model-source": model?.source || "system",
					...attributionHeaders(),
					...buildAuthHeaders(encodedBytes, chatUrl, activeCredentials),
					"X-Request-Id": request.request_id,
					"X-Session-ID": request.session_id
				}
			});
			clearTimeout(headerTimer);
			reqId = qoderRequestId(response.headers);
			dependencies.logger?.debug?.("[Qoder Stream] Response headers received", {
				region: dependencies.region,
				status: response.status,
				attempt: attempt + 1,
				durationMs: Math.round(performance.now() - startedAt),
				...reqId === void 0 ? {} : { requestId: reqId }
			});
			if (response.status !== 401 && response.status !== 403) resetIdleTimer();
			if (response.ok) break;
			const bodyText = await readModelErrorBody(response, requestController.signal, attempt === 0 && dependencies.refreshCredentials !== void 0);
			const queued = queuedError(bodyText);
			if (queued) throw queued;
			const failure = qoderModelError(`Qoder upstream service returned HTTP ${response.status}`, {
				status: response.status,
				headers: response.headers,
				cause: bodyText || void 0,
				source: "http"
			});
			if (attempt === 0 && dependencies.refreshCredentials && canRefreshModelCredentials(failure)) {
				if (idleTimer !== void 0) clearTimeout(idleTimer);
				activeCredentials = await dependencies.refreshCredentials(activeCredentials, options.signal);
				if (activeCredentials.userID !== credentials.userID) throw new QoderLlmError("Qoder subscriber identity changed during authentication recovery.", "AUTH");
				continue;
			}
			throw failure;
		}
		if (!response) throw new QoderLlmError("Qoder response is missing.", "EMPTY_RESPONSE");
		if (!response.body) throw new QoderLlmError("Qoder response contains no readable body stream.", "EMPTY_RESPONSE");
		let firstChunkDurationMs;
		let tokenUsage;
		let finishReason;
		const streamStartedAt = performance.now();
		try {
			for await (const chunk of parseQoderSse(response.body, {
				queueRecovery: true,
				onActivity: resetIdleTimer,
				onRefusal: dependencies.onRefusal,
				onToolCall: () => {
					outputStarted = true;
				},
				headers: response.headers,
				httpStatus: response.status,
				onControlFrame: (kind) => {
					if (kind !== "done") dependencies.logger?.warn?.("[Qoder Stream] Control frame skipped", {
						transport: "legacy",
						kind,
						...reqId === void 0 ? {} : { requestId: reqId }
					});
				}
			})) {
				compression.confirm();
				chunkCount++;
				if (chunk.type !== "usage" && chunk.type !== "finish") outputStarted = true;
				if (firstChunkDurationMs === void 0) {
					firstChunkDurationMs = Math.round(performance.now() - startedAt);
					dependencies.logger?.debug?.("[Qoder Stream] First chunk received", {
						durationMs: firstChunkDurationMs,
						...reqId === void 0 ? {} : { requestId: reqId }
					});
				}
				if (chunk.type === "usage") tokenUsage = chunk.usage;
				if (chunk.type === "finish") finishReason = chunk.reason.kind;
				yield chunk;
			}
		} catch (error) {
			if (chunkCount === 0 && !outputStarted) compression.rejectLegacyError(error);
			throw error;
		}
		dependencies.logger?.debug?.("[Qoder Stream] Stream completed", {
			durationMs: Math.round(performance.now() - startedAt),
			streamDurationMs: Math.round(performance.now() - streamStartedAt),
			chunkCount,
			...finishReason === void 0 ? {} : { finishReason },
			...tokenUsage === void 0 ? {} : { usage: tokenUsage },
			...reqId === void 0 ? {} : { requestId: reqId }
		});
	} catch (error) {
		if (options.signal?.aborted) throw aborted$2("Request was aborted.");
		const elapsedMs = Math.round(performance.now() - startedAt);
		if (headerTimedOut) {
			const failure = new QoderLlmError("Qoder model request exceeded its response header timeout.", "TIMEOUT");
			dependencies.logger?.error?.("[Qoder Stream] Request failed", redactLogValue(failure), {
				phase: "header",
				elapsedMs,
				timeoutMs: dependencies.responseHeaderTimeoutMs
			});
			throw failure;
		}
		if (idleTimedOut) {
			const failure = new QoderLlmError("Qoder model stream exceeded its idle timeout.", "TIMEOUT");
			dependencies.logger?.error?.("[Qoder Stream] Request failed", redactLogValue(failure), {
				phase: "stream-idle",
				chunkCount,
				idleDurationMs: Math.round(performance.now() - lastActivityAt),
				elapsedMs,
				...reqId === void 0 ? {} : { requestId: reqId }
			});
			throw failure;
		}
		if (error instanceof QoderModelQueuedError) {
			error.outputStarted = outputStarted;
			throw error;
		}
		if (error instanceof QoderLlmError) {
			dependencies.logger?.error?.("[Qoder Stream] Request failed", redactLogValue(error), {
				chunkCount,
				elapsedMs,
				...reqId === void 0 ? {} : { requestId: reqId }
			});
			throw error;
		}
		const failure = new QoderLlmError("Qoder transport request failed.", "TRANSPORT", { cause: error });
		dependencies.logger?.error?.("[Qoder Stream] Request failed", redactLogValue(failure), {
			chunkCount,
			elapsedMs,
			...reqId === void 0 ? {} : { requestId: reqId },
			cause: redactLogValue(error)
		});
		throw failure;
	} finally {
		clearTimeout(headerTimer);
		if (idleTimer !== void 0) clearTimeout(idleTimer);
		options.signal?.removeEventListener("abort", onCallerAbort);
		requestController.abort("request complete");
	}
}
//#endregion
//#region src/qoder/transport/browser-authorization.ts
/** Qoder browser authorization via the PKCE device flow. */
var QoderBrowserAuthorization = class {
	options;
	constructor(options) {
		this.options = options;
	}
	async resolveMachineId() {
		return await this.options.resolveMachineId?.() || getMachineId(qoderMachineIdPaths(regionOf(this.options.region)));
	}
	async begin(signal) {
		signal.throwIfAborted();
		const verifier = randomBytes(48).toString("base64url");
		const challenge = createHash("sha256").update(verifier).digest("base64url");
		const nonce = randomUUID();
		const expiresAt = Date.now() + (this.options.loginTimeoutMs ?? 3e5);
		const deadline = AbortSignal.timeout(Math.max(1, expiresAt - Date.now()));
		const combined = AbortSignal.any([signal, deadline]);
		const [machineID, machineIdentity] = await awaitWithAbort(Promise.all([this.resolveMachineId(), resolveQoderMachineIdentity(this.options)]), combined, () => signal.aborted ? new QoderLlmError("Qoder browser login was cancelled.", "ABORTED") : new QoderLlmError("Qoder browser login timed out.", "TIMEOUT"));
		const query = new URLSearchParams({
			challenge,
			challenge_method: "S256",
			nonce,
			machine_id: machineID,
			client_id: "e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb",
			...machineIdentityParams(machineIdentity)
		});
		return {
			url: `${resolveQoderEndpoints(this.options.region).loginOrigin}/device/selectAccounts?${query}`,
			expiresAt,
			complete: async () => {
				try {
					const poll = new URL(`${resolveQoderEndpoints(this.options.region).openApiUrl}/api/v1/deviceToken/poll`);
					poll.search = new URLSearchParams({
						nonce,
						verifier,
						challenge_method: "S256",
						...machineIdentityParams(machineIdentity)
					}).toString();
					while (!combined.aborted) {
						let response;
						try {
							response = await (this.options.fetch ?? fetch)(poll, {
								headers: {
									accept: "application/json",
									"user-agent": defaultUserAgent
								},
								signal: AbortSignal.any([combined, AbortSignal.timeout(15e3)])
							});
						} catch {
							if (combined.aborted) break;
							await setTimeout$1(this.options.pollIntervalMs ?? 1e3, void 0, { signal: combined });
							continue;
						}
						if (response.status === 404 || response.status >= 500 || response.status === 429) {
							await response.body?.cancel();
							await setTimeout$1(this.options.pollIntervalMs ?? 1e3, void 0, { signal: combined });
							continue;
						}
						if (!response.ok) {
							await response.body?.cancel();
							throw new QoderLlmError("Qoder browser authorization was rejected.", "AUTH");
						}
						const raw = JSON.parse(await readLimitedText(response, defaultMaxJsonBytes, "Qoder browser authorization"));
						return await this.grant(raw, machineID, combined, machineIdentity);
					}
					throw new QoderLlmError("Qoder browser login timed out.", "TIMEOUT");
				} catch (error) {
					if (signal.aborted) throw new QoderLlmError("Qoder browser login was cancelled.", "ABORTED");
					if (deadline.aborted) throw new QoderLlmError("Qoder browser login timed out.", "TIMEOUT");
					if (error instanceof QoderLlmError) throw error;
					throw new QoderLlmError("Qoder browser authorization returned an invalid response.", "MALFORMED_RESPONSE");
				}
			}
		};
	}
	async refresh(grant, signal, rejectedToken) {
		if (grant.region !== regionOf(this.options.region)) throw new QoderLlmError("Qoder authorization region mismatch.", "AUTH");
		if (!(rejectedToken !== void 0 && rejectedToken === grant.credentials.authToken) && grant.expiresAt > Date.now() + 3e5) return grant;
		if (grant.refreshExpiresAt !== void 0 && grant.refreshExpiresAt <= Date.now()) throw new QoderLlmError("Qoder browser authorization expired. Sign in again.", "AUTH");
		const boundMachineID = typeof grant.credentials.machineID === "string" && grant.credentials.machineID.trim().length > 0 ? grant.credentials.machineID : void 0;
		const boundIdentity = normalizeMachineIdentity(grant.credentials);
		const [machineID, machineIdentity] = boundMachineID !== void 0 ? [boundMachineID, boundIdentity] : await awaitWithAbort(Promise.all([this.resolveMachineId(), boundIdentity.machineToken ? boundIdentity : resolveQoderMachineIdentity(this.options)]), signal, () => new QoderLlmError("Qoder browser refresh was aborted.", "ABORTED"));
		signal?.throwIfAborted();
		const raw = await openApiJsonRequest(this.options.fetch ?? fetch, {
			url: `${resolveQoderEndpoints(this.options.region).openApiUrl}/api/v1/deviceToken/refresh`,
			body: {
				refresh_token: grant.refreshToken,
				machine_id: machineID,
				...machineIdentityParams(machineIdentity)
			},
			signal,
			operation: "BrowserRefresh"
		});
		const token = raw.device_token ?? raw.token;
		if (!token || typeof token !== "string" || !raw.refresh_token || typeof raw.refresh_token !== "string") throw new QoderLlmError("Qoder refresh returned incomplete credentials.", "MALFORMED_RESPONSE");
		const { machineToken: _staleMachineToken, machineType: _staleMachineType, machineCode: _staleMachineCode, ...baseCredentials } = grant.credentials;
		return {
			...grant,
			credentials: {
				...baseCredentials,
				authToken: token,
				machineID,
				...machineIdentity
			},
			refreshToken: raw.refresh_token,
			expiresAt: deviceExpiry(raw.expires_at, raw.expires_in) ?? Date.now() + 864e5,
			refreshExpiresAt: refreshExpiry(raw) ?? grant.refreshExpiresAt
		};
	}
	async grant(raw, machineID, signal, machineIdentity) {
		if (!raw.token || typeof raw.token !== "string" || !raw.refresh_token || typeof raw.refresh_token !== "string") throw new QoderLlmError("Qoder browser authorization returned incomplete credentials.", "MALFORMED_RESPONSE");
		const credentials = await new QoderAuthManager({
			region: this.options.region,
			fetch: this.options.fetch,
			resolveMachineId: this.options.resolveMachineId
		}).credentialsForToken(raw.token, machineID, signal, void 0, machineIdentity);
		return {
			id: randomUUID(),
			region: regionOf(this.options.region),
			credentials,
			refreshToken: raw.refresh_token,
			expiresAt: deviceExpiry(raw.expires_at, raw.expires_in) ?? Date.now() + 864e5,
			refreshExpiresAt: refreshExpiry(raw)
		};
	}
};
function refreshExpiry(raw) {
	return deviceExpiry(raw.refresh_token_expires_at, raw.refresh_token_expires_in);
}
/** Device-flow durations are seconds, including multi-day refresh-token lifetimes. */
function deviceExpiry(absolute, seconds) {
	if (absolute !== void 0) {
		const parsed = typeof absolute === "string" ? Date.parse(absolute) : absolute > 0xe8d4a51000 ? absolute : absolute * 1e3;
		if (Number.isFinite(parsed)) return parsed;
	}
	if (typeof seconds === "number" && Number.isFinite(seconds * 1e3) && seconds > 0) return Date.now() + seconds * 1e3;
}
//#endregion
//#region src/qoder/transport/wire/model-server-sse.ts
function malformedFrameDetails(rawData, eventType, error) {
	const marker = /^\[[A-Z][A-Z_]{0,63}\]/u.exec(rawData)?.[0];
	const safeEventType = eventType && /^[a-z][\w.-]{0,40}$/iu.test(eventType) ? eventType : void 0;
	const message = error instanceof SyntaxError ? error.message : "";
	const offset = /\bposition (\d+)\b/u.exec(message)?.[1];
	const first = rawData.charAt(0);
	const last = rawData.charAt(rawData.length - 1);
	return {
		...safeEventType === void 0 ? {} : { eventType: safeEventType },
		...marker === void 0 ? {} : { marker },
		chars: rawData.length,
		lines: rawData.split("\n").length,
		shape: rawData.startsWith("data:") ? "nested-data" : first === "{" ? "object" : first === "[" ? "array" : first === "\"" ? "string" : "other",
		endsWith: last === "}" ? "object" : last === "]" ? "array" : last === "\"" ? "string" : "other",
		syntax: /end of JSON input|Unterminated string/u.test(message) || offset === String(rawData.length) ? "truncated" : /non-whitespace character after JSON/u.test(message) ? "trailing-data" : /control character/u.test(message) ? "invalid-control" : "invalid-json",
		...offset === void 0 ? {} : { syntaxOffset: Number(offset) },
		...rawData.includes("\r") ? { hasCarriageReturn: true } : {},
		...rawData.includes("�") ? { hasReplacementCharacter: true } : {}
	};
}
function decodeModelServerFrame(rawData, options, eventType) {
	const controlKind = qoderControlFrameKind(rawData);
	if (controlKind !== void 0) {
		options.onControlFrame?.(controlKind);
		return;
	}
	let value;
	try {
		value = JSON.parse(rawData);
	} catch (error) {
		const details = malformedFrameDetails(rawData, eventType, error);
		options.onMalformedFrame?.(details);
		if (eventType === "error") throw qoderModelServerError(options.httpStatus ?? 200, { error: { message: "Qoder model-server emitted a non-JSON error SSE event." } }, "sse", options.headers);
		throw new QoderMalformedJsonFrameError(details.syntax === "truncated", /^\{\s*"choices"\s*:\s*\[\s*\]\s*[,}]/u.test(rawData));
	}
	if (eventType === "error") throw qoderModelServerError(options.httpStatus ?? 200, value, "sse", options.headers);
	if (value === null || typeof value !== "object") throw new QoderLlmError("Malformed model-server SSE frame.", "MALFORMED_RESPONSE");
	const payload = value;
	if (payload.error !== void 0) throw qoderModelServerError(options.httpStatus ?? 200, payload, "sse", options.headers);
	return payload;
}
function parseModelServerSse(stream, options = {}) {
	return parseQoderChunks(stream, decodeModelServerFrame, options, {
		ignoreMalformedAfterFinish: true,
		allowIncompleteAuxiliaryFrames: true,
		recoverUnprefixedContinuations: true
	});
}
//#endregion
//#region src/qoder/transport/model-server.ts
/** Convert the shared Qoder turn into the model-server's OpenAI-shaped request. */
function modelServerBody(request) {
	return {
		model: request.modelKey,
		messages: request.messages,
		stream: true,
		stream_options: { include_usage: true },
		metadata: {
			context: {
				request_id: request.requestId,
				request_set_id: request.requestSetId,
				session_id: request.sessionId,
				task_id: request.taskId,
				client_type: "5"
			},
			business: request.business
		},
		...request.tools.length > 0 ? { tools: request.tools } : {},
		max_tokens: request.maxTokens,
		...request.contextLength === void 0 ? {} : { context_length: request.contextLength },
		...request.reasoningEffort === void 0 ? {} : { reasoning_effort: request.reasoningEffort }
	};
}
async function* streamModelServerChat(options, model, credentials, messages, dependencies) {
	const request = await prepareQoderRequest(options, credentials.userID, messages, model, void 0, void 0, scopeKey(dependencies.region), dependencies.hostRun);
	const body = JSON.stringify(modelServerBody(request));
	const startedAt = performance.now();
	dependencies.logger?.debug?.("[Qoder Stream] Request context", {
		requestId: request.requestId,
		model: request.modelKey,
		region: dependencies.region,
		purpose: options.purpose ?? "chat",
		transport: "http"
	});
	const controller = new AbortController();
	const onAbort = () => controller.abort(options.signal?.reason);
	options.signal?.addEventListener("abort", onAbort, { once: true });
	if (options.signal?.aborted) onAbort();
	let headerTimedOut = false;
	let idleTimedOut = false;
	let headerTimer;
	let idleTimer;
	const clearTimers = () => {
		if (headerTimer) clearTimeout(headerTimer);
		if (idleTimer) clearTimeout(idleTimer);
	};
	const resetIdle = () => {
		if (idleTimer) clearTimeout(idleTimer);
		idleTimer = setTimeout(() => {
			idleTimedOut = true;
			controller.abort("stream idle timeout");
		}, dependencies.streamIdleTimeoutMs);
	};
	try {
		const compression = new QoderRequestCompression();
		let activeCredentials = credentials;
		for (let attempt = 0; attempt < 2; attempt++) {
			if (controller.signal.aborted) throw new QoderLlmError("Qoder model request was aborted.", "ABORTED");
			let response;
			try {
				response = await compression.send({
					url: getQoderModelServerUrl(dependencies.region),
					protocol: "http",
					body,
					enabled: dependencies.requestCompression,
					minChars: dependencies.requestCompressionMinChars,
					level: dependencies.requestCompressionLevel,
					signal: controller.signal,
					logger: dependencies.logger,
					requestId: request.requestId,
					onRejection: async (rejection) => {
						dependencies.logger?.warn?.("[Qoder Stream] Compression rejected", {
							requestId: request.requestId,
							status: rejection.status,
							contentType: rejection.contentType,
							serverRequestId: rejection.serverRequestId,
							bodyTruncated: rejection.bodyTruncated,
							reason: rejection.reason,
							request: compression.diagnostics
						});
					},
					dispatch: async (wireBody, headers) => {
						headerTimer = setTimeout(() => {
							headerTimedOut = true;
							controller.abort("response header timeout");
						}, dependencies.responseHeaderTimeoutMs);
						try {
							dependencies.hostRun?.assertDispatchAllowed?.();
							const pending = dependencies.fetch(getQoderModelServerUrl(dependencies.region), {
								method: "POST",
								headers,
								body: wireBody,
								signal: controller.signal
							});
							dependencies.onBusinessRequest?.({
								business: request.business,
								sessionId: request.sessionId,
								modelKey: request.modelKey,
								credentials: activeCredentials
							});
							return await pending;
						} finally {
							if (headerTimer) clearTimeout(headerTimer);
						}
					},
					headers: {
						...attributionHeaders(),
						...qoderModelClientHeaders(),
						"Accept": "text/event-stream",
						"Content-Type": "application/json",
						"Authorization": `Bearer ${activeCredentials.authToken}`,
						"X-Request-ID": request.requestId,
						"X-Session-ID": request.sessionId
					}
				});
			} finally {
				if (headerTimer) clearTimeout(headerTimer);
			}
			const responseRequestId = qoderRequestId(response.headers);
			dependencies.logger?.debug?.("[Qoder Stream] Response headers received", {
				region: dependencies.region,
				transport: "http",
				status: response.status,
				contentType: response.headers.get("content-type"),
				contentEncoding: response.headers.get("content-encoding"),
				attempt: attempt + 1,
				durationMs: Math.round(performance.now() - startedAt),
				...responseRequestId === void 0 ? {} : { requestId: responseRequestId }
			});
			if (!response.ok) {
				if (response.status !== 401 && response.status !== 403) resetIdle();
				const cause = await readModelErrorBody(response, controller.signal, attempt === 0);
				if (idleTimer) clearTimeout(idleTimer);
				dependencies.logger?.warn?.("[Qoder Stream] HTTP request rejected", {
					requestId: request.requestId,
					status: response.status,
					contentType: response.headers.get("content-type"),
					serverRequestId: responseRequestId,
					request: compression.diagnostics,
					bodyAvailable: cause.length > 0
				});
				const error = qoderModelServerError(response.status, cause, "http", response.headers);
				if (attempt === 0 && canRefreshModelCredentials(error)) {
					activeCredentials = await dependencies.refreshCredentials(activeCredentials, options.signal);
					if (activeCredentials.userID !== credentials.userID) throw new QoderLlmError("Qoder subscriber identity changed during authentication recovery.", "AUTH");
					continue;
				}
				throw error;
			}
			if (!response.body) throw new QoderLlmError("Qoder model-server response has no body.", "EMPTY_RESPONSE");
			resetIdle();
			const streamStartedAt = performance.now();
			let chunkCount = 0;
			let firstChunkReceived = false;
			let finishReason;
			for await (const chunk of parseModelServerSse(response.body, {
				headers: response.headers,
				httpStatus: response.status,
				onActivity: resetIdle,
				onRefusal: dependencies.onRefusal,
				onControlFrame: (kind) => {
					if (kind !== "done") dependencies.logger?.warn?.("[Qoder Stream] Control frame skipped", {
						transport: "http",
						kind,
						...responseRequestId === void 0 ? {} : { requestId: responseRequestId }
					});
				},
				onMalformedFrame: (details) => dependencies.logger?.warn?.("[Qoder Stream] Malformed SSE frame", {
					transport: "http",
					...details,
					...responseRequestId === void 0 ? {} : { requestId: responseRequestId }
				})
			})) {
				compression.confirm();
				chunkCount++;
				if (!firstChunkReceived) {
					firstChunkReceived = true;
					dependencies.logger?.debug?.("[Qoder Stream] First chunk received", {
						transport: "http",
						durationMs: Math.round(performance.now() - startedAt),
						...responseRequestId === void 0 ? {} : { requestId: responseRequestId }
					});
				}
				if (chunk.type === "finish") {
					finishReason = chunk.reason.kind;
					if (finishReason !== "error" && finishReason !== "aborted") request.markStepCompleted();
				}
				yield chunk;
			}
			dependencies.logger?.debug?.("[Qoder Stream] Stream completed", {
				transport: "http",
				durationMs: Math.round(performance.now() - startedAt),
				streamDurationMs: Math.round(performance.now() - streamStartedAt),
				chunkCount,
				...finishReason === void 0 ? {} : { finishReason },
				...responseRequestId === void 0 ? {} : { requestId: responseRequestId }
			});
			return;
		}
	} catch (error) {
		if (options.signal?.aborted) throw new QoderLlmError("Qoder model request was aborted.", "ABORTED");
		if (headerTimedOut) throw new QoderLlmError("Qoder model-server response header timeout.", "TIMEOUT");
		if (idleTimedOut) throw new QoderLlmError("Qoder model-server stream idle timeout.", "TIMEOUT");
		throw error;
	} finally {
		clearTimers();
		options.signal?.removeEventListener("abort", onAbort);
		controller.abort("stream finished");
	}
}
//#endregion
//#region src/qoder/transport/business-finish.ts
/** Best-effort agent-run finalization, independent of model queue lease release. */
const hostedBusinesses = /* @__PURE__ */ new WeakMap();
function cloneFeatureSwitches(switches) {
	try {
		return JSON.parse(JSON.stringify(switches));
	} catch {
		return structuredClone(switches);
	}
}
/** Called immediately after dispatch, so rejected preparation never opens a business. */
function retainQoderBusiness(run, request, dependencies) {
	if (!run?.onEnd || !request.business.id) return;
	let businesses = hostedBusinesses.get(run);
	if (!businesses) hostedBusinesses.set(run, businesses = /* @__PURE__ */ new Map());
	const key = JSON.stringify([
		dependencies.region,
		request.credentials.userID,
		request.credentials.organizationId ?? "",
		request.sessionId,
		request.business.id
	]);
	const previous = businesses.get(key);
	if (previous?.started) return;
	const snapshot = {
		...request,
		business: {
			...request.business,
			...request.business.feature_switches === void 0 ? {} : { feature_switches: cloneFeatureSwitches(request.business.feature_switches) }
		},
		credentials: {
			...request.credentials,
			organizationTags: request.credentials.organizationTags?.slice()
		}
	};
	if (previous) {
		previous.request = previous.request.business.type !== "agent" && request.business.type === "agent" ? snapshot : {
			...previous.request,
			credentials: snapshot.credentials
		};
		previous.dependencies = dependencies;
		return;
	}
	const state = {
		request: snapshot,
		dependencies,
		started: false
	};
	businesses.set(key, state);
	run.onEnd(async (end) => {
		if (state.started) return;
		state.started = true;
		await reportQoderBusinessFinish(state.request, end, state.dependencies);
	});
}
/** A forbidden report is recoverable only for explicit subscriber expiry (105). */
function hasBusinessAuthExpiry(text) {
	const wrappers = /* @__PURE__ */ new Set([
		"403",
		"auth_error",
		"http_error",
		"protocol_error",
		"provider_error",
		"rate_limit",
		"server_error",
		"stream_error"
	]);
	const queue = [{
		value: JSON.parse(text),
		depth: 0
	}];
	let remaining = 100;
	while (queue.length && remaining-- > 0) {
		const { value: raw, depth } = queue.shift();
		let value = raw;
		if (depth > 10) continue;
		if (typeof value === "string" && depth > 0) try {
			value = JSON.parse(value);
		} catch {
			continue;
		}
		if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
		const object = value;
		const code = typeof object.code === "number" ? String(object.code) : typeof object.code === "string" ? object.code.trim() : void 0;
		if (code && !wrappers.has(code)) return code === "105";
		for (const field of [
			"error",
			"data",
			"body",
			"message",
			"cause",
			"details",
			"qoderApiError",
			"providerError",
			"responseBody"
		]) if (object[field] !== void 0) queue.push({
			value: object[field],
			depth: depth + 1
		});
	}
	return false;
}
async function expiredBusinessCredentials(response, signal) {
	if (!response.body) return false;
	const reader = response.body.getReader();
	const cancel = () => {
		reader.cancel().catch(() => {});
	};
	signal.addEventListener("abort", cancel, { once: true });
	let text = "";
	let bytes = 0;
	const decoder = new TextDecoder();
	try {
		for (;;) {
			signal.throwIfAborted();
			const { done, value } = await reader.read();
			signal.throwIfAborted();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > 16384) return false;
			text += decoder.decode(value, { stream: true });
		}
		return hasBusinessAuthExpiry(text + decoder.decode());
	} catch {
		signal.throwIfAborted();
		return false;
	} finally {
		signal.removeEventListener("abort", cancel);
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}
/** One ten-second budget covers credentials, dispatch, response cleanup and recovery. */
async function reportQoderBusinessFinish(request, end, deps) {
	const modelKey = request.business.model_key ?? request.modelKey;
	const controller = new AbortController();
	let interrupt;
	const interrupted = new Promise((_resolve, reject) => {
		interrupt = () => reject(/* @__PURE__ */ new Error("deadline"));
	});
	const timer = setTimeout(() => {
		controller.abort();
		interrupt();
	}, 1e4);
	let status;
	let reason = "transport";
	const operation = async () => {
		const identity = request.credentials;
		const mid = identity.machineID || await getMachineId(qoderMachineIdPaths(regionOf(deps.region)));
		const rid = randomUUID();
		const event = {
			event_time: Date.now(),
			event_type: "BUSINESS_FINISH",
			mid,
			aid: "",
			rid,
			oid: identity.organizationId ?? "",
			yid: "",
			uid: identity.userID,
			event_data: {
				session_id: request.sessionId,
				business: {
					product: request.business.product,
					version: request.business.version,
					type: request.business.type,
					id: request.business.id,
					...modelKey === void 0 ? {} : { model_key: modelKey },
					end_at: end.endedAt,
					stage: end.stage,
					name: request.business.name,
					...request.business.orphan === void 0 ? {} : { orphan: request.business.orphan },
					...request.business.feature_switches === void 0 ? {} : { feature_switches: request.business.feature_switches }
				}
			}
		};
		const body = qoderEncodeBody(JSON.stringify({
			payload: JSON.stringify(event),
			encodeVersion: "1"
		}));
		const url = getQoderBusinessFinishUrl(deps.region);
		let credentials = await deps.resolveCredentials(controller.signal);
		for (let attempt = 0; attempt < 2; attempt++) {
			controller.signal.throwIfAborted();
			if (credentials.userID !== identity.userID || (credentials.organizationId ?? "") !== (identity.organizationId ?? "")) {
				reason = "identity";
				throw new Error("identity");
			}
			const response = await deps.fetch(url, {
				method: "POST",
				body,
				signal: controller.signal,
				headers: {
					...attributionHeaders(),
					...buildAuthHeaders(body, url, {
						...credentials,
						machineID: mid
					}),
					"Content-Type": "application/json",
					Accept: "application/json",
					"X-Request-Id": rid,
					"X-Session-ID": request.sessionId
				}
			});
			status = response.status;
			const expired = status === 403 && attempt === 0 ? await expiredBusinessCredentials(response, controller.signal) : false;
			if (status !== 403 || attempt !== 0) await response.body?.cancel();
			controller.signal.throwIfAborted();
			if ((status === 401 || expired) && attempt === 0) {
				credentials = await deps.resolveCredentials(controller.signal, credentials.authToken);
				continue;
			}
			if (!response.ok) {
				reason = "http";
				throw new Error("http");
			}
			return;
		}
	};
	try {
		await Promise.race([operation(), interrupted]);
	} catch {
		deps.logger?.warn?.("[Qoder Business] Finish failed", {
			region: deps.region,
			reason: controller.signal.aborted ? "timeout" : reason,
			...status === void 0 ? {} : { status }
		});
	} finally {
		clearTimeout(timer);
		controller.abort();
	}
}
//#endregion
//#region src/qoder/transport/checkin.ts
/** Qoder's client identity for campaign routes. */
const campaignClientType = "10";
/** Longest span still treated as a daily window; longer campaigns are not check-in. */
const dailyWindowMaxMs = 1440 * 60 * 1e3;
const utc8OffsetMs = 480 * 60 * 1e3;
/** `YYYY-MM-DD` for the UTC+8 wall clock, which is the day upstream resets on. */
function utc8Date(atMs) {
	return new Date(atMs + utc8OffsetMs).toISOString().slice(0, 10);
}
/**
* Attribute a served campaign to a UTC+8 day.
*
* `open` is today's window, `earlier` is a previous day still being served (claiming
* it would settle a day that already passed), `not-open` is a future window, and
* `unknown` is a campaign whose span is not a daily window at all.
*/
function classifyWindow(campaign, nowMs) {
	const startAt = typeof campaign.startAt === "number" && Number.isFinite(campaign.startAt) ? campaign.startAt : void 0;
	if (startAt === void 0 || startAt <= 0) return { kind: "unknown" };
	const endAt = typeof campaign.endAt === "number" && Number.isFinite(campaign.endAt) ? campaign.endAt : void 0;
	if (endAt !== void 0) {
		const spanMs = (endAt - startAt) * 1e3;
		if (spanMs <= 0 || spanMs > dailyWindowMaxMs) return { kind: "unknown" };
	}
	const startMs = startAt * 1e3;
	if (startMs > nowMs) return { kind: "not-open" };
	const date = utc8Date(startMs);
	return date === utc8Date(nowMs) ? {
		kind: "open",
		date
	} : {
		kind: "earlier",
		date
	};
}
/** Daily benefit check-in for one deployment. */
var QoderCheckInClient = class {
	options;
	constructor(options) {
		this.options = options;
	}
	/** Read the campaigns currently served to this subscriber. */
	async campaigns(token, signal) {
		const url = getQoderCampaignsUrl(this.options.region);
		const data = await openApiJsonRequest(this.options.fetch, {
			url,
			token,
			headers: {
				origin: new URL(url).origin,
				"cosy-clienttype": campaignClientType
			},
			signal,
			...this.options.timeoutMs === void 0 ? {} : { timeoutMs: this.options.timeoutMs },
			logger: this.options.logger,
			operation: "Campaigns"
		});
		return Array.isArray(data?.campaigns) ? data.campaigns : [];
	}
	/** Claim one campaign. */
	async claim(token, campaignId, signal) {
		const url = getQoderClaimCampaignUrl(this.options.region, campaignId);
		return await openApiJsonRequest(this.options.fetch, {
			url,
			method: "POST",
			token,
			headers: {
				origin: new URL(url).origin,
				"cosy-clienttype": campaignClientType
			},
			signal,
			...this.options.timeoutMs === void 0 ? {} : { timeoutMs: this.options.timeoutMs },
			logger: this.options.logger,
			operation: "ClaimCampaign"
		});
	}
	/**
	* Attempt today's check-in.
	*
	* The caller supplies the resolved credential rather than a PAT: the job token is
	* what authorizes the campaign route, and exchanging here would duplicate the
	* transport's cache and cancellation rules.
	*/
	async checkIn(credentials, signal) {
		const nowMs = Date.now();
		const today = utc8Date(nowMs);
		const token = credentials.authToken;
		const base = {
			date: today,
			atMs: nowMs
		};
		try {
			const benefit = (await this.campaigns(token, signal)).find((campaign) => campaign.actionType === "CLAIM_BENEFIT");
			if (benefit === void 0) return {
				...base,
				status: "no-campaign",
				message: "No claimable benefit campaign is served today"
			};
			const campaignKey = typeof benefit.campaignKey === "string" ? benefit.campaignKey : void 0;
			const window = classifyWindow(benefit, nowMs);
			if (window.kind === "not-open" || window.kind === "earlier") return {
				...base,
				status: "before-window",
				...campaignKey === void 0 ? {} : { campaignKey },
				message: window.kind === "not-open" ? "Today's benefit window has not opened yet" : `Upstream is still serving the benefit window of ${window.date}`
			};
			const amount = typeof benefit.benefit?.amount === "number" ? benefit.benefit.amount : void 0;
			if (benefit.claimStatus === "CLAIMED") return {
				...base,
				status: "already-claimed",
				...campaignKey === void 0 ? {} : { campaignKey },
				...amount === void 0 ? {} : { amount },
				message: "Already claimed today"
			};
			const campaignId = typeof benefit.campaignId === "string" ? benefit.campaignId : void 0;
			if (campaignId === void 0) return {
				...base,
				status: "error",
				message: "Benefit campaign carries no campaign id"
			};
			const claimed = await this.claim(token, campaignId, signal);
			if (claimed?.status !== "CLAIMED") return {
				...base,
				status: "error",
				...campaignKey === void 0 ? {} : { campaignKey },
				message: `Claim returned status ${String(claimed?.status ?? "unknown")}`
			};
			const claimedAmount = typeof claimed.benefit?.amount === "number" ? claimed.benefit.amount : amount;
			const replayed = claimed.replayed === true;
			return {
				...base,
				status: replayed ? "already-claimed" : "claimed",
				...campaignKey === void 0 ? {} : { campaignKey },
				...claimedAmount === void 0 ? {} : { amount: claimedAmount },
				message: replayed ? "Already claimed today" : `Claimed ${String(claimedAmount ?? "")} credits`
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.options.logger?.error?.(`[Qoder CheckIn] Check-in failed: ${message}`);
			return {
				...base,
				status: "error",
				message
			};
		}
	}
};
//#endregion
//#region src/qoder/transport/default-transport.ts
const defaultStreamIdleTimeoutMs = 300 * 1e3;
function aborted$1(message) {
	return new QoderLlmError(message, "ABORTED");
}
var DefaultQoderTransport = class {
	authorization;
	resolveCredential;
	resolveMachineId;
	outerProviders;
	includeEnterpriseByok;
	region;
	requestCompression;
	requestCompressionMinChars;
	requestCompressionLevel;
	modelTransport;
	resolvePat;
	fetchImpl;
	logger;
	streamIdleTimeoutMs;
	responseHeaderTimeoutMs;
	metadataTimeoutMs;
	auth;
	usage;
	modelFlights = new SingleFlight();
	attachments;
	imageUploader;
	credentialLeases = /* @__PURE__ */ new WeakMap();
	preserveThinking;
	replaceSystemPrompt;
	modelQueueMaxWaitMs;
	onQueueUpdate;
	onModelRefusal;
	captureQueueLeaseOwner;
	constructor(options) {
		this.modelQueueMaxWaitMs = options.modelQueueMaxWaitMs;
		this.onQueueUpdate = options.onQueueUpdate;
		this.onModelRefusal = options.onModelRefusal;
		this.captureQueueLeaseOwner = options.captureQueueLeaseOwner;
		this.region = options.region;
		this.requestCompression = options.requestCompression ?? true;
		this.requestCompressionMinChars = options.requestCompressionMinChars ?? 4096;
		this.requestCompressionLevel = options.requestCompressionLevel ?? 1;
		this.modelTransport = options.modelTransport ?? "legacy";
		this.resolvePat = options.resolvePat;
		this.resolveCredential = options.resolveCredential;
		this.resolveMachineId = options.resolveMachineId ?? (() => getMachineId(qoderMachineIdPaths(regionOf(this.region))));
		this.outerProviders = options.outerProviders?.slice();
		this.includeEnterpriseByok = options.includeEnterpriseByok;
		this.authorization = new QoderBrowserAuthorization(options);
		this.fetchImpl = options.fetch ?? globalThis.fetch;
		this.logger = options.logger;
		this.logger?.debug?.("[Qoder Transport] Request compression configuration", {
			implementation: "zstd-v1",
			node: process.version,
			requestCompression: this.requestCompression,
			requestCompressionMinChars: this.requestCompressionMinChars,
			requestCompressionLevel: this.requestCompressionLevel
		});
		this.streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? 3e5;
		this.responseHeaderTimeoutMs = options.responseHeaderTimeoutMs ?? 6e4;
		this.metadataTimeoutMs = options.metadataTimeoutMs;
		this.attachments = options.attachments;
		this.preserveThinking = options.preserveThinking;
		this.replaceSystemPrompt = options.replaceSystemPrompt;
		this.auth = new QoderAuthManager({
			fetch: this.fetchImpl,
			logger: this.logger,
			region: this.region,
			resolveMachineId: this.resolveMachineId,
			resolveMachineIdentity: options.resolveMachineIdentity,
			resolveMachineToken: options.resolveMachineToken
		});
		this.usage = new QoderUsageReader({
			authService: this.auth,
			fetch: this.fetchImpl,
			logger: this.logger,
			region: this.region,
			timeoutMs: this.metadataTimeoutMs
		});
		this.imageUploader = new QoderImageUploader({
			fetch: this.fetchImpl,
			logger: this.logger,
			region: this.region,
			...options.imageUploadTimeoutMs === void 0 ? {} : { timeoutMs: options.imageUploadTimeoutMs },
			...options.imageUrlCacheTtlMs === void 0 ? {} : { cacheTtlMs: options.imageUrlCacheTtlMs },
			refreshCredentials: async (rejected, signal) => {
				const lease = rejected && this.credentialLeases.get(rejected);
				if (!lease) throw aborted$1("Qoder image credentials are no longer available.");
				return lease.resolve(signal, rejected.authToken);
			}
		});
	}
	stream(options, model) {
		return this.generate(options, model);
	}
	async discoverModels(signal) {
		const lease = await this.lease(signal);
		const key = lease.key;
		return this.modelFlights.run(key, signal, async (sharedSignal) => {
			const credentials = await lease.resolve(sharedSignal);
			const read = (resolved) => retryMetadataRead(sharedSignal, () => fetchQoderModels(resolved, {
				fetch: this.fetchImpl,
				signal: sharedSignal,
				logger: this.logger,
				region: this.region,
				timeoutMs: this.metadataTimeoutMs,
				outerProviders: this.outerProviders,
				includeEnterpriseByok: this.includeEnterpriseByok
			}));
			try {
				return await read(credentials);
			} catch (error) {
				if (!(error instanceof QoderLlmError) || error.code !== "AUTH") throw error;
				return read(await lease.resolve(sharedSignal, credentials.authToken));
			}
		}, () => aborted$1("Qoder model discovery was aborted."));
	}
	/**
	* Claim today's daily benefit through this account's own deployment.
	*
	* Delegated here rather than to the caller because the check-in authorizes with
	* the job token this transport already caches, and because the campaign routes are
	* resolved from the same deployment as every other request.
	*/
	async checkIn(signal) {
		const lease = await this.lease(signal);
		const credentials = await lease.resolve(signal);
		const client = new QoderCheckInClient({
			fetch: this.fetchImpl,
			region: this.region,
			logger: this.logger,
			timeoutMs: this.metadataTimeoutMs
		});
		try {
			return await client.checkIn(credentials, signal);
		} catch (error) {
			if (!(error instanceof QoderLlmError) || error.code !== "AUTH") throw error;
			return await client.checkIn(await lease.resolve(signal, credentials.authToken), signal);
		}
	}
	async readAccount(options) {
		const lease = await this.lease(options?.signal);
		return this.usage.readWithCredentials(lease.key, (signal) => lease.resolve(signal), {
			...options,
			refresh: (rejected, signal) => lease.resolve(signal, rejected.authToken)
		});
	}
	async searchWeb(request, signal) {
		const lease = await this.lease(signal);
		return new QoderSearchClient({
			fetch: this.fetchImpl,
			logger: this.logger,
			region: this.region,
			resolveCredentials: async (nextSignal) => {
				return lease.resolve(nextSignal);
			},
			refreshCredentials: (rejected, nextSignal) => lease.resolve(nextSignal, rejected.authToken)
		}).search(request, signal);
	}
	async searchImages(request, signal) {
		validateImageSearch(request);
		let lease;
		return searchImages(request, {
			fetch: this.fetchImpl,
			region: this.region,
			logger: this.logger,
			resolveCredentials: async (nextSignal) => {
				lease = await this.lease(nextSignal);
				return lease.resolve(nextSignal);
			},
			refreshCredentials: (rejected, nextSignal) => lease.resolve(nextSignal, rejected.authToken)
		}, signal);
	}
	async generateImage(request, signal) {
		validateImageGeneration(request);
		const hostRun = request.hostRun ?? (request.sessionId === void 0 ? void 0 : this.captureQueueLeaseOwner?.(request.sessionId)?.run);
		return generateImage({
			...request,
			hostRun
		}, await this.imageToolDependencies(signal, hostRun), signal);
	}
	async imageToolDependencies(signal, hostRun) {
		const lease = await this.lease(signal);
		return {
			fetch: this.fetchImpl,
			region: this.region,
			logger: this.logger,
			resolveCredentials: (nextSignal) => lease.resolve(nextSignal),
			refreshCredentials: (rejected, nextSignal) => lease.resolve(nextSignal, rejected.authToken),
			assertDispatchAllowed: hostRun?.assertDispatchAllowed,
			onBusinessRequest: (request) => retainQoderBusiness(hostRun, request, {
				fetch: this.fetchImpl,
				region: this.region,
				logger: this.logger,
				resolveCredentials: (nextSignal, rejectedToken) => lease.resolve(nextSignal, rejectedToken)
			})
		};
	}
	async requirePat(signal) {
		if (signal?.aborted) throw aborted$1("Qoder request was aborted.");
		const pat = (await this.resolvePat()).trim();
		if (!pat) throw new QoderLlmError("Qoder Personal Access Token is missing. Configure Qoder in the Qoder settings page.", "MISSING_CREDENTIAL");
		if (signal?.aborted) throw aborted$1("Qoder request was aborted.");
		return pat;
	}
	async lease(signal) {
		if (signal?.aborted) throw aborted$1("Qoder request was aborted.");
		const managed = await this.resolveCredential?.(signal);
		if (managed) return {
			key: managed.key,
			resolve: async (nextSignal, rejectedToken) => {
				const credentials = await managed.resolve(nextSignal, rejectedToken);
				if (credentials.machineID) return credentials;
				const machineID = await this.resolveMachineId() || await getMachineId(qoderMachineIdPaths(regionOf(this.region)));
				if (nextSignal?.aborted) throw aborted$1("Qoder request was aborted.");
				return {
					...credentials,
					machineID
				};
			}
		};
		const pat = await this.requirePat(signal);
		return {
			key: opaqueCredentialKey(pat),
			resolve: async (nextSignal, rejectedToken) => {
				const current = await this.auth.getCredentials(pat, nextSignal);
				const credentials = rejectedToken !== void 0 && current.authToken === rejectedToken ? await this.auth.refreshCredentials(pat, current, nextSignal) : current;
				if (credentials.machineID) return credentials;
				const machineID = await getMachineId(qoderMachineIdPaths(regionOf(this.region)));
				if (nextSignal?.aborted) throw aborted$1("Qoder request was aborted.");
				return {
					...credentials,
					machineID
				};
			}
		};
	}
	async *generate(options, model) {
		if (options.signal?.aborted) throw aborted$1("Request was aborted prior to generation.");
		const queueOwner = options.sessionId === void 0 ? void 0 : this.captureQueueLeaseOwner?.(String(options.sessionId));
		validateQoderRequestShape(options, model, this.attachments);
		const lease = await this.lease(options.signal);
		const credentials = await lease.resolve(options.signal);
		this.credentialLeases.set(credentials, lease);
		const messages = await translateQoderMessages(options, this.attachments, {
			uploader: this.imageUploader,
			credentials,
			preserveThinking: this.preserveThinking,
			replaceSystemPrompt: this.replaceSystemPrompt,
			onImagesTrimmed: (counts) => this.logger?.debug?.("[Qoder Stream] Trimmed request history images", counts)
		});
		const chatCredentials = await lease.resolve(options.signal);
		yield* (this.modelTransport === "legacy" ? streamQoderChat : streamModelServerChat)(options, model, chatCredentials, messages, {
			fetch: this.fetchImpl,
			logger: this.logger,
			region: this.region,
			requestCompression: this.requestCompression,
			requestCompressionMinChars: this.requestCompressionMinChars,
			requestCompressionLevel: this.requestCompressionLevel,
			responseHeaderTimeoutMs: this.responseHeaderTimeoutMs,
			streamIdleTimeoutMs: this.streamIdleTimeoutMs,
			modelQueueMaxWaitMs: this.modelQueueMaxWaitMs,
			onQueueUpdate: this.onQueueUpdate,
			onRefusal: () => {
				if (options.purpose !== void 0 || options.sessionId === void 0 || options.signal?.aborted) return;
				try {
					this.onModelRefusal?.(String(options.sessionId), queueOwner?.run);
				} catch {
					this.logger?.warn?.("[Qoder Stream] Could not publish model refusal");
				}
			},
			hostRun: queueOwner?.run,
			onBusinessRequest: options.purpose === void 0 ? (request) => retainQoderBusiness(queueOwner?.run, request, {
				fetch: this.fetchImpl,
				region: this.region,
				logger: this.logger,
				resolveCredentials: (signal, rejectedToken) => lease.resolve(signal, rejectedToken)
			}) : void 0,
			onQueueLease: queueOwner?.retain,
			resolveCredentials: async (refresh, signal) => {
				const current = await lease.resolve(signal);
				return refresh ? lease.resolve(signal, current.authToken) : current;
			},
			refreshCredentials: async (rejected, signal) => {
				return lease.resolve(signal, rejected.authToken);
			}
		});
	}
};
//#endregion
//#region src/qoder/transport/umid-cache.ts
const maxCacheBytes = 1024 * 1024;
function isRecord(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
/** Read the native CLI's region- and host-specific UMID cache. */
async function readQoderUmidCache(region = "global", options = {}) {
	try {
		const path = join(qoderCliConfigDir(region, options.env, options.home), "umid-cache.json");
		const stat = await lstat(path);
		if (!stat.isFile() || stat.size > maxCacheBytes) return void 0;
		const bytes = await readFile(path);
		if (bytes.length > maxCacheBytes) return void 0;
		const cache = JSON.parse(bytes.toString("utf8"));
		if (!isRecord(cache) || cache.version !== 1 || cache.environment !== (region === "china" ? 0 : 4) || cache.platform !== (options.platform ?? process.platform) || cache.arch !== (options.arch ?? process.arch) || !isRecord(cache.info)) return void 0;
		const { machineToken, ...optional } = normalizeMachineIdentity(cache.info);
		return machineToken ? {
			machineToken,
			...optional
		} : void 0;
	} catch {
		return;
	}
}
//#endregion
//#region src/qoder/transport/index.ts
function createQoderTransport(options) {
	return new DefaultQoderTransport(options);
}
//#endregion
//#region src/dsh/config.ts
/** DSH configuration schema and per-account model catalog selection. */
const catalogModel = z.object({
	id: z.string().required(),
	name: z.string().required(),
	description: z.string(),
	enabled: z.boolean(),
	missingFromCatalog: z.boolean(),
	contextWindow: z.number().step(1).min(1),
	maxContextWindow: z.number().step(1).min(1),
	contextTier: z.string(),
	maxTokens: z.number().step(1).min(1),
	source: z.string(),
	isReasoning: z.boolean(),
	supportsEffort: z.boolean(),
	reasoningEfforts: z.array(z.object({
		id: z.string().required(),
		name: z.string().required(),
		description: z.string()
	})),
	defaultReasoningEffort: z.string(),
	priceFactor: z.number().min(0),
	originalPriceFactor: z.number().min(0),
	isFree: z.boolean(),
	supportsImages: z.boolean(),
	/** Manual image override that outranks the discovered capability. */
	imageCapability: z.union([
		"auto",
		"yes",
		"no"
	]),
	contextOptions: z.dict(z.object({
		tokenCount: z.number().step(1).min(1),
		isDefault: z.boolean()
	}))
});
const accountSchema = z.object({
	id: z.string().required(),
	label: z.string(),
	region: z.union(["global", "china"]).default("china"),
	vpcInstance: z.string().description("Qoder CN enterprise VPC instance name (for example \"acme\"); empty uses the public site"),
	kind: z.union(["enterprise", "personal"]),
	enabled: z.boolean(),
	models: z.array(catalogModel),
	autoCheckIn: z.boolean(),
	checkInMinute: z.number().step(1).min(0).max(1439)
});
const modelsByRegionSchema = z.dict(z.array(catalogModel));
const Config = z.object({
	modelQueueMaxWaitMs: z.number().step(1).min(1).max(2147483647).default(defaultModelQueueMaxWaitMs).description("Maximum cumulative model queue wait in milliseconds; changes apply to new calls"),
	accounts: z.array(accountSchema).default(void 0).description("Qoder accounts; each one contributes its own provider route and model group. Omit for legacy single-account mode; an explicit empty list disables all accounts"),
	region: z.union(["global", "china"]).default("global"),
	vpcInstance: z.string().description("Legacy single-account VPC instance; only used when accounts is omitted"),
	providerDisplayName: z.string().description("Selector name for the legacy single account; empty shows \"Qoder\""),
	modelsByRegion: modelsByRegionSchema.default({}),
	streamIdleTimeoutMs: z.number().step(1).min(1).default(defaultStreamIdleTimeoutMs),
	responseHeaderTimeoutMs: z.number().step(1).min(1).default(defaultResponseHeaderTimeoutMs),
	preserveThinking: z.boolean().default(true),
	replaceSystemPrompt: z.boolean().default(true),
	webSearchMode: z.union([
		"auto",
		"always",
		"disabled"
	]).default("auto"),
	imageSearchEnabled: z.boolean().default(true),
	imageGenEnabled: z.boolean().default(true),
	showModelRates: z.boolean().default(true).description("Display billing rates and promotion tags in model options; false hides them"),
	showContextSelect: z.boolean().default(false).description("Draw a standalone context tier selector next to the chat input; the tier is also available in the composer credit panel"),
	requestCompression: z.boolean().default(true),
	requestCompressionMinChars: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(defaultRequestCompressionMinChars),
	requestCompressionLevel: z.number().step(1).min(1).max(22).default(1),
	modelTransport: z.union(["http", "legacy"]).default("legacy"),
	autoCheckIn: z.boolean().default(false).description("Claim the daily Qoder credits automatically at the configured moment"),
	checkInMinute: z.number().step(1).min(0).max(1439).default(600).description("Default check-in moment as minutes past midnight UTC+8; 600 = 10:00")
});
const PluginConfig = typeof Config.volatile === "function" ? Config.volatile() : Config;
function readConfig(value) {
	return "get" in value ? Config(structuredClone(value.get())) : value;
}
function resolveModels(models) {
	const resolved = models ?? defaultModels;
	const seen = /* @__PURE__ */ new Set();
	return resolved.map((model) => {
		if (!model.id || !model.name) throw new Error("qoder-worker: model id and name must be non-empty");
		if (seen.has(model.id)) throw new Error(`qoder-worker: duplicate model id "${model.id}"`);
		seen.add(model.id);
		return { ...model };
	});
}
/** Legacy single-account catalog lookup, kept for configurations with omitted accounts. */
function modelsFor(config, region) {
	return resolveModels(config.modelsByRegion?.[region]);
}
/** Catalog for one account; falls back to the legacy region catalog, then defaults. */
function accountModels(config, account) {
	const own = resolveModels(account.models);
	return own.length > 0 ? own : resolveModels(config.modelsByRegion?.[account.region]);
}
//#endregion
//#region node_modules/.pnpm/@deepseek-ai+dsh-brand@0.2.0-rc.2_@deepseek-ai+cordis@4.0.4/node_modules/@deepseek-ai/dsh-brand/lib/index.js
/**
* Duplicate-install-safe nominal primitive helpers.
*
* A brand makes structurally identical strings or numbers non-interchangeable
* at the type level: a `SessionId` cannot be passed where a `ToolCallId` is
* expected, and an event sequence cannot be passed as a log offset. Comparison,
* logging, and serialization retain the underlying primitive behavior.
*
* This package owns no concrete domain value and keeps no runtime identity or mutable
* state, so independently installed copies produce interchangeable values.
*
* @module @deepseek-ai/dsh-brand
*/
/**
* Apply a compile-time string brand without changing the value.
* @param value - string admitted by the domain that owns the target brand.
* @returns the same string with the requested compile-time brand.
*/
function brandString(value) {
	return value;
}
//#endregion
//#region node_modules/.pnpm/@deepseek-ai+dsh-session@0.2.0-rc.2_@deepseek-ai+cordis@4.0.4_@deepseek-ai+dsh-scope@0._c9dee8deba3bd498ce58eb9c566c157f/node_modules/@deepseek-ai/dsh-session/lib/types/types.js
/**
* Brand a string as a {@link SessionId}.
* @param id - the raw session id string.
* @returns the same string with the session-id brand.
*/
function SessionId(id) {
	return brandString(id);
}
//#endregion
//#region src/dsh/queue-leases.ts
/** Correlate transport-owned release actions with committed DSH turn boundaries. */
/** Bind committed boundaries and recover ownership when loaded during an open turn. */
function bindQoderQueueLeases(ctx, leases) {
	ctx.on("session/event", (session, event) => {
		if (event.type === "turn/start") leases.start(session.id, event.data.turn);
		if (event.type === "turn/end") leases.end(session.id, event.data.turn, {
			stage: qoderEndStage(event.data.reason),
			endedAt: event.time
		});
	});
	ctx.on("agent/request", async ({ agent, turn }, next) => {
		leases.start(agent.session.id, turn);
		return next();
	});
}
function qoderEndStage(reason) {
	switch (reason.kind) {
		case "completed": return "complete";
		case "aborted":
		case "blocked":
		case "interrupted":
		case "forked": return "abort";
		default: return "error";
	}
}
var QoderQueueLeases = class {
	runs = /* @__PURE__ */ new Map();
	pending = /* @__PURE__ */ new Set();
	disposed = false;
	start(sessionId, turn) {
		if (this.disposed || this.runs.get(sessionId)?.turn === turn) return;
		this.end(sessionId);
		const owner = {
			turn,
			leases: /* @__PURE__ */ new Map(),
			finishers: /* @__PURE__ */ new Set(),
			run: Object.freeze({
				id: randomUUID(),
				assertDispatchAllowed: () => {
					if (this.disposed) throw new QoderLlmError("Qoder provider is unloading.", "ABORTED");
				},
				onEnd: (finish) => {
					if (owner.end) this.cleanup([() => finish(owner.end)]);
					else owner.finishers.add(finish);
				}
			})
		};
		this.runs.set(sessionId, owner);
	}
	/** Bind ownership before provider I/O; a late old call cannot join a newer turn. */
	capture = (sessionId) => {
		const owner = this.runs.get(sessionId);
		if (!owner || this.disposed) return void 0;
		return {
			run: owner.run,
			retain: (lease) => {
				if (this.disposed || lease.sessionId !== sessionId || this.runs.get(sessionId) !== owner) return false;
				if (!owner.leases.has(lease.key)) owner.leases.set(lease.key, lease);
				return true;
			}
		};
	};
	async end(sessionId, turn, end = {
		stage: "abort",
		endedAt: Date.now()
	}) {
		const run = this.runs.get(sessionId);
		if (!run || turn !== void 0 && turn !== run.turn) return;
		this.runs.delete(sessionId);
		run.end = Object.freeze({ ...end });
		await this.cleanup([...[...run.leases.values()].map((lease) => () => lease.release()), ...[...run.finishers].map((finish) => () => finish(run.end))]);
		run.leases.clear();
		run.finishers.clear();
	}
	async cleanup(actions) {
		const cleanup = Promise.allSettled(actions.map((action) => Promise.resolve().then(action)));
		this.pending.add(cleanup);
		try {
			await cleanup;
		} finally {
			this.pending.delete(cleanup);
		}
	}
	async dispose() {
		this.disposed = true;
		await Promise.allSettled([...this.runs.keys()].map((id) => this.end(id)));
		await Promise.allSettled([...this.pending]);
	}
};
//#endregion
//#region src/dsh/queue-status.ts
var QoderQueueStatusStore = class {
	calls = /* @__PURE__ */ new Map();
	active = true;
	update = (event) => {
		if (!this.active) return;
		if (event.type === "clear") this.calls.delete(event.callId);
		else this.calls.set(event.snapshot.callId, { ...event.snapshot });
	};
	read(sessionId) {
		return [...this.calls.values()].filter((value) => value.sessionId === sessionId).map((value) => ({ ...value }));
	}
	dispose() {
		this.active = false;
		this.calls.clear();
	}
};
//#endregion
//#region src/dsh/model-refusals.ts
/** Keep a refusal pending until a client finishes showing its toast. */
var QoderModelRefusals = class {
	notices = /* @__PURE__ */ new Map();
	report(sessionId) {
		this.notices.set(sessionId, randomUUID());
	}
	read(sessionId) {
		return this.notices.get(sessionId);
	}
	dismiss(sessionId, id) {
		if (this.notices.get(sessionId) === id) this.clear(sessionId);
	}
	clear(sessionId) {
		this.notices.delete(sessionId);
	}
	dispose() {
		this.notices.clear();
	}
};
//#endregion
//#region src/dsh/image-artifacts.ts
/** Preserve generated image bytes in the host's verbatim attachment store. */
function imageArtifactName(name, mediaType) {
	const extension = {
		"image/png": "png",
		"image/jpeg": "jpg",
		"image/webp": "webp",
		"image/gif": "gif",
		"image/avif": "avif"
	}[mediaType];
	if (!extension) throw new Error(`Unsupported generated image media type: ${mediaType}`);
	return `${name.normalize("NFKC").replace(/\.[^.]*$/, "").replace(/[^\p{L}\p{N}_-]+/gu, "_").slice(0, 80).replace(/^_+|_+$/g, "") || "image"}-${randomUUID()}.${extension}`;
}
async function saveImageArtifact(attachments, fs, name, image, signal) {
	signal.throwIfAborted();
	const attachment = await attachments.saveFile({
		data: image.bytes,
		name: imageArtifactName(name, image.mediaType)
	});
	const hostPath = attachments.fileHostPath(attachment);
	const path = hostPath === void 0 ? void 0 : fs.processPathFromHostPath(hostPath);
	if (!path || !isAbsolute(path) && !win32.isAbsolute(path)) throw new Error(`Generated image was saved as attachment ${attachment.attachmentId} (${attachment.name}), but the host cannot expose a readable absolute path. Do not generate again.`);
	return {
		path,
		attachment
	};
}
//#endregion
//#region src/dsh/image-tools.ts
/** Recovery metadata identifies the accepted generation; it must not be replayed. */
var QoderImageArtifactDeliveryError = class extends Error {
	code = "IMAGE_DELIVERY_FAILED";
	requestId;
	constructor(requestId, imageUrl, cause) {
		super(`Qoder image was generated, but file delivery failed. Automatic recovery is unavailable. Do not call ImageGen again; report requestId=${requestId} to the user.`, { cause });
		this.name = "QoderImageArtifactDeliveryError";
		this.requestId = requestId;
		Object.defineProperty(this, "imageUrl", {
			value: imageUrl,
			enumerable: false
		});
	}
};
function nonblank(value, name) {
	if (!value.trim()) throw new Error(`${name} must be a non-empty string`);
	return value;
}
/** Register only while enabled; execute checks also reject retained old schemas. */
function bindQoderImageTools(ctx, options) {
	const registrations = /* @__PURE__ */ new Set();
	const refreshers = /* @__PURE__ */ new Set();
	ctx.inject(["tools"], (toolCtx) => {
		let removeSearch;
		const refresh = () => {
			if (!options.getImageSearchEnabled() || !options.resolveTransport().searchImages) {
				removeSearch?.();
				removeSearch = void 0;
			} else if (!removeSearch) removeSearch = toolCtx.tools.register(defineTool({
				name: "ImageSearch",
				description: "Search Qoder for images. Returns image and source URLs; does not download images.",
				parameters: {
					query: {
						type: "string",
						required: true,
						description: "Image search query (first 100 Unicode characters are used)."
					},
					count: {
						type: "integer",
						description: "Number of results, from 1 to 10; defaults to 5."
					}
				},
				output: {
					schema: { type: "json" },
					render: (_args, value) => [{
						type: "text",
						text: JSON.stringify(value)
					}]
				},
				async execute(args, exec) {
					const started = performance.now();
					if (!options.getImageSearchEnabled()) throw new Error("Qoder image search is disabled.");
					const query = Array.from(nonblank(args.query, "query")).slice(0, 100).join("");
					const count = args.count ?? 5;
					if (!Number.isInteger(count) || count < 1 || count > 10) throw new Error("count must be an integer from 1 to 10");
					const transport = options.resolveTransport();
					if (!transport.searchImages) throw new Error("Qoder image search is unavailable.");
					exec.signal.throwIfAborted();
					const result = await transport.searchImages({
						query,
						count
					}, exec.signal);
					exec.signal.throwIfAborted();
					return JSON.parse(JSON.stringify({
						query,
						durationSeconds: (performance.now() - started) / 1e3,
						results: result.results,
						requestId: result.requestId
					}));
				}
			}));
		};
		refreshers.add(refresh);
		refresh();
		const dispose = () => {
			refreshers.delete(refresh);
			removeSearch?.();
		};
		registrations.add(dispose);
		toolCtx.effect(() => () => {
			registrations.delete(dispose);
			dispose();
		});
	});
	ctx.inject([
		"tools",
		"attachments",
		"fs"
	], (imageCtx) => {
		let removeGeneration;
		const fs = imageCtx.get("fs");
		const refresh = () => {
			if (!(options.getImageGenEnabled() && options.resolveTransport().generateImage && typeof fs?.processPathFromHostPath === "function" && typeof imageCtx.attachments.saveFile === "function" && typeof imageCtx.attachments.fileHostPath === "function")) {
				removeGeneration?.();
				removeGeneration = void 0;
				return;
			}
			if (removeGeneration) return;
			removeGeneration = imageCtx.tools.register(defineTool({
				name: "ImageGen",
				description: "Generate an image with Qoder and save its original bytes as a durable file. Returns an absolute path; use read_image to view it when available. Does not require a vision chat model. Do not repeat generation after a delivery failure.",
				parameters: {
					name: {
						type: "string",
						required: true,
						description: "Display filename; directory components are removed."
					},
					prompt: {
						type: "string",
						required: true,
						description: "Description of the image to generate."
					},
					size: {
						type: "string",
						description: "Image dimensions; defaults to 1024x1024."
					}
				},
				output: {
					schema: {
						type: "object",
						additionalProperties: false,
						properties: {
							path: {
								type: "string",
								required: true
							},
							requestId: {
								type: "string",
								required: true
							},
							attachment: {
								type: "object",
								required: true,
								additionalProperties: false,
								properties: {
									attachmentId: {
										type: "string",
										required: true
									},
									name: {
										type: "string",
										required: true
									},
									bytes: {
										type: "number",
										required: true
									}
								}
							}
						}
					},
					render: (_args, result) => [{
						type: "text",
						text: JSON.stringify({
							path: result.path,
							requestId: result.requestId
						})
					}, {
						type: "file",
						attachment: {
							...result.attachment,
							attachmentId: AttachmentId(result.attachment.attachmentId)
						}
					}]
				},
				async execute(args, exec) {
					if (!options.getImageGenEnabled()) throw new Error("Qoder image generation is disabled.");
					nonblank(args.name, "name");
					nonblank(args.prompt, "prompt");
					if (args.size !== void 0 && !/^\d{2,5}x\d{2,5}$/.test(args.size)) throw new Error("size must have the form WIDTHxHEIGHT");
					const transport = options.resolveTransport();
					if (!transport.generateImage || !fs) throw new Error("Qoder image generation is unavailable.");
					const sessionId = exec.agent?.session.id;
					const hostRun = sessionId === void 0 ? void 0 : options.captureHostRun?.(sessionId);
					exec.signal.throwIfAborted();
					const image = await transport.generateImage({
						prompt: args.prompt,
						size: args.size,
						sessionId,
						hostRun
					}, exec.signal);
					const started = Date.now();
					options.logger?.debug?.("[Qoder Image] Attachment save started", {
						requestId: image.requestId,
						stage: "attachment-save",
						byteLength: image.bytes.length
					});
					try {
						const artifact = await saveImageArtifact(imageCtx.attachments, fs, args.name, image, exec.signal);
						options.logger?.debug?.("[Qoder Image] Attachment save completed", {
							requestId: image.requestId,
							stage: "attachment-save",
							durationMs: Date.now() - started
						});
						const { attachmentId, name, bytes } = artifact.attachment;
						return {
							path: artifact.path,
							requestId: image.requestId,
							attachment: {
								attachmentId,
								name,
								bytes
							}
						};
					} catch (error) {
						options.logger?.warn?.("[Qoder Image] Failed", {
							requestId: image.requestId,
							stage: "attachment-save",
							durationMs: Date.now() - started,
							cancelled: exec.signal.aborted,
							...imageFailureDetails(error)
						});
						throw new QoderImageArtifactDeliveryError(image.requestId, image.imageUrl, error);
					}
				}
			}));
		};
		refreshers.add(refresh);
		refresh();
		const dispose = () => {
			refreshers.delete(refresh);
			removeGeneration?.();
		};
		registrations.add(dispose);
		imageCtx.effect(() => () => {
			registrations.delete(dispose);
			dispose();
		});
	});
	ctx.effect(() => () => {
		for (const dispose of registrations) dispose();
		registrations.clear();
	});
	return { refresh: () => {
		for (const refresh of refreshers) refresh();
	} };
}
//#endregion
//#region src/dsh/transport-runtime.ts
/** Extract the knobs every account shares. */
function sharedTransportConfig(value) {
	return {
		streamIdleTimeoutMs: value.streamIdleTimeoutMs ?? 3e5,
		responseHeaderTimeoutMs: value.responseHeaderTimeoutMs ?? 6e4,
		modelQueueMaxWaitMs: value.modelQueueMaxWaitMs ?? 12e4,
		preserveThinking: value.preserveThinking ?? true,
		replaceSystemPrompt: value.replaceSystemPrompt ?? true,
		requestCompression: value.requestCompression ?? true,
		requestCompressionMinChars: value.requestCompressionMinChars ?? 4096,
		requestCompressionLevel: value.requestCompressionLevel ?? 1,
		modelTransport: value.modelTransport ?? "legacy"
	};
}
/** Bind the shared knobs to one deployment. */
function runtimeConfigFor(shared, scope) {
	return {
		...shared,
		region: scope.region,
		...scope.vpcInstance === void 0 ? {} : { vpcInstance: scope.vpcInstance }
	};
}
//#endregion
//#region src/dsh/request-error.ts
/** A confirmed invalid local caller parameter, distinct from upstream rejections. */
var QoderRequestError = class extends QoderLlmError {
	constructor(message) {
		super(message, "INVALID_REQUEST");
	}
};
/** An advertised tier disappeared before the host could commit a catalog edit. */
var QoderCatalogTierUnavailableError = class extends QoderLlmError {
	modelIds;
	constructor(modelIds) {
		super("A Qoder context tier is no longer available.", "CATALOG_TIER_UNAVAILABLE");
		this.modelIds = modelIds;
	}
};
//#endregion
//#region src/dsh/catalog-lifecycle.ts
/** Region-scoped Qoder model discovery and catalog updates. */
const defaultPersistenceConflictBackoffMs = [
	50,
	100,
	200
];
const contextFields = [
	"contextTier",
	"contextWindow",
	"contextOptions",
	"maxContextWindow"
];
const contextFieldSet = new Set(contextFields);
const catalogEditing = () => new QoderLlmError("Another Qoder model catalog edit is being saved.", "CATALOG_EDITING");
/**
* One line describing why an attempt failed.
*
* The code is kept because it is what identifies the class of failure, and the
* message is kept because it is what names the account or endpoint at fault.
*/
function failureDetail(error) {
	if (error instanceof QoderLlmError) return error.code === void 0 ? error.message : `${error.code}: ${error.message}`;
	if (error instanceof Error) return error.message;
}
/** Revert the changes from a stale write while preserving later changes to the same records. */
function revertCatalogWrite(current, { before, after }) {
	const previous = new Map(before.map((model) => [model.id, model]));
	const written = new Map(after.map((model) => [model.id, model]));
	return current.flatMap((model) => {
		const stale = written.get(model.id);
		if (!stale) return [model];
		const original = previous.get(model.id);
		if (!original) return isDeepStrictEqual(model, stale) ? [] : [model];
		const result = { ...model };
		const contextUnchanged = contextFields.every((key) => isDeepStrictEqual(model[key], stale[key]));
		for (const key of Object.keys({
			...original,
			...stale
		})) {
			if (!(contextFieldSet.has(key) ? contextUnchanged : isDeepStrictEqual(model[key], stale[key])) || isDeepStrictEqual(original[key], stale[key])) continue;
			if (Object.hasOwn(original, key)) Object.assign(result, { [key]: original[key] });
			else delete result[key];
		}
		return [result];
	});
}
const aborted = () => new QoderLlmError("Qoder model discovery was aborted.", "ABORTED");
function waitForDiscovery(pending, signal) {
	if (!signal) return pending;
	return new Promise((resolve, reject) => {
		const onAbort = () => reject(aborted());
		signal.addEventListener("abort", onAbort, { once: true });
		if (signal.aborted) onAbort();
		pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
	});
}
var QoderCatalogLifecycle = class {
	catalogs = {
		global: {
			models: [],
			expiresAt: 0
		},
		china: {
			models: [],
			expiresAt: 0
		}
	};
	listeners = /* @__PURE__ */ new Set();
	settings;
	disposed = false;
	activeTransport;
	activeRegion;
	options;
	constructor(options) {
		this.options = options;
	}
	status(region) {
		const state = this.catalogs[region];
		return {
			region,
			refreshing: state.running !== void 0,
			failure: state.failure,
			...state.failureMessage === void 0 ? {} : { message: state.failureMessage }
		};
	}
	subscribe(listener) {
		this.listeners.add(listener);
		listener(this.status("global"));
		listener(this.status("china"));
		return () => {
			this.listeners.delete(listener);
		};
	}
	publish(region) {
		const status = this.status(region);
		for (const listener of this.listeners) try {
			listener(status);
		} catch {}
	}
	invalidate(region) {
		const state = this.catalogs[region];
		state.running?.controller.abort();
		if (!state.running?.persisting) state.running = void 0;
		state.expiresAt = 0;
		state.failure = void 0;
		state.failureMessage = void 0;
		state.needsPersistence = false;
		this.publish(region);
	}
	/** Apply a host change after the active transport has been updated. */
	hostChanged(reason, publishHostState) {
		if (reason === "browser-authorization" || reason === "managed-pat") this.clearDiscovered();
		this.observeTransport();
		publishHostState?.();
		if (reason === "browser-authorization") this.refresh();
		if (reason === "settings-changed") this.retryPersistence();
	}
	/** Observe transport changes, including switching away and back. */
	observeTransport() {
		const transport = this.options.resolveTransport();
		const region = this.options.region();
		if (transport === this.activeTransport && region === this.activeRegion) return;
		const previous = this.activeRegion;
		this.activeTransport = transport;
		this.activeRegion = region;
		if (previous !== void 0 && previous !== region) this.invalidate(previous);
		this.invalidate(region);
	}
	models() {
		this.observeTransport();
		const region = this.options.region();
		const state = this.catalogs[region];
		const configured = this.options.configuredModels(region);
		const running = state.running;
		return mergeQoderDiscoveryMetadata(running?.controller.signal.aborted && running.committedWrite ? revertCatalogWrite(configured, running.committedWrite) : configured, state.models);
	}
	clearDiscovered() {
		for (const region of ["global", "china"]) {
			this.catalogs[region].models = [];
			this.invalidate(region);
		}
	}
	/** Reads can use the accepted catalog while an expired discovery is revalidated. */
	async refresh() {
		while (!this.disposed) {
			this.observeTransport();
			const region = this.activeRegion;
			const state = this.catalogs[region];
			const transport = this.activeTransport;
			if (state.running?.controller.signal.aborted) {
				const settling = state.running.completion.catch(() => {});
				if (state.models.length > 0) {
					settling.then(() => {
						this.observeTransport();
						if (transport === this.activeTransport && region === this.activeRegion) return this.refresh();
					}).catch(() => {});
					return;
				}
				await settling;
				continue;
			}
			const running = state.running ?? (Date.now() >= state.expiresAt && !state.editing ? this.startRefresh(region, false) : void 0);
			if (running) running.keepAlive = true;
			const pending = running?.completion ?? state.editing?.catch(() => {}).then(() => this.refresh());
			if (state.models.length > 0) {
				pending?.catch(() => {});
				return;
			}
			await pending?.catch(() => {});
			this.observeTransport();
			if (transport === this.activeTransport && region === this.activeRegion) return;
		}
	}
	/** DSH discovery returns upstream entries. A foreign credential is an isolated preview. */
	discover(signal, requestTransport) {
		if (this.disposed || signal?.aborted) return Promise.reject(aborted());
		this.observeTransport();
		if (requestTransport && requestTransport !== this.activeTransport) return requestTransport.discoverModels(signal);
		const region = this.activeRegion;
		const state = this.catalogs[region];
		if (state.editing) {
			const transport = this.activeTransport;
			return waitForDiscovery(state.editing.catch(() => {}), signal).then(() => {
				this.observeTransport();
				if (this.activeRegion !== region || this.activeTransport !== transport) throw aborted();
				return this.discover(signal, requestTransport);
			});
		}
		const running = state.running ?? this.startRefresh(region, false);
		return this.joinRefresh(region, running, running.discovery, signal);
	}
	refreshCatalog(region, signal) {
		this.observeTransport();
		if (this.disposed || signal?.aborted) return Promise.reject(aborted());
		if (region !== this.activeRegion) return Promise.reject(new QoderRequestError("The active Qoder service region is required."));
		const state = this.catalogs[region];
		if (state.running && !state.running.manual) return Promise.reject(new QoderLlmError("The Qoder model catalog is being updated.", "CATALOG_REFRESHING"));
		if (state.editing) return Promise.reject(catalogEditing());
		const running = state.running ?? this.startRefresh(region, true);
		return this.joinRefresh(region, running, running.completion, signal);
	}
	joinRefresh(region, running, pending, signal) {
		running.waiters++;
		return waitForDiscovery(pending, signal).finally(() => {
			running.waiters--;
			if (signal?.aborted && !running.waiters && !running.keepAlive && !running.persisting) {
				const state = this.catalogs[region];
				const owned = state.running === running;
				if (owned) state.running = void 0;
				running.controller.abort();
				if (owned) this.publish(region);
			}
		});
	}
	startRefresh(region, manual, cached) {
		const state = this.catalogs[region];
		const transport = this.activeTransport;
		const controller = new AbortController();
		const knownAtStart = manual ? new Set((this.settings?.read(region)?.models ?? this.options.configuredModels(region)).map((model) => model.id)) : void 0;
		const discovery = Promise.resolve().then(async () => {
			if (controller.signal.aborted) throw aborted();
			const models = cached ?? await transport.discoverModels(controller.signal);
			if (!models.length) throw new QoderLlmError("Qoder model discovery returned no enabled models.", "EMPTY_RESPONSE");
			return models;
		});
		const completion = discovery.then(async (models) => {
			this.observeTransport();
			if (controller.signal.aborted) throw aborted();
			running.persisting = true;
			const saved = await this.persistRefresh(region, models, running, knownAtStart);
			this.observeTransport();
			if (controller.signal.aborted) {
				if (running.committedWrite) await this.revertRefresh(region, running.committedWrite);
				throw aborted();
			}
			state.models = models.map(cloneCatalogModel);
			state.expiresAt = Date.now() + 300 * 1e3;
			state.needsPersistence = saved === void 0;
			try {
				Promise.resolve(this.options.onDiscovered?.(transport, state.models)).catch(() => {});
			} catch {}
			return saved ?? this.options.configuredModels(region);
		}, (error) => {
			if (!controller.signal.aborted) {
				state.failure = "fetch";
				state.failureMessage = failureDetail(error);
			}
			throw error;
		}).finally(() => {
			if (state.running?.controller !== controller) return;
			state.running = void 0;
			this.publish(region);
			if (state.needsPersistence) this.retryPersistence();
		});
		completion.catch(() => {});
		const running = {
			controller,
			manual,
			persisting: false,
			keepAlive: cached !== void 0,
			waiters: 0,
			discovery,
			completion
		};
		state.running = running;
		state.failure = void 0;
		state.failureMessage = void 0;
		this.publish(region);
		return running;
	}
	async persistRefresh(region, models, running, knownAtStart) {
		const state = this.catalogs[region];
		const signal = running.controller.signal;
		try {
			return await this.writeCatalog(region, (current) => {
				const reconciled = reconcileQoderCatalog(current, models, running.manual);
				if (!knownAtStart) return reconciled;
				const saved = new Set(current.map((model) => model.id));
				return reconciled.filter((model) => saved.has(model.id) || !knownAtStart.has(model.id));
			}, {
				signal,
				allowUnavailable: !running.manual,
				onCommit: (write) => {
					running.committedWrite = write;
				}
			});
		} catch (error) {
			if (signal.aborted) throw aborted();
			state.needsPersistence = false;
			state.failure = "save";
			state.failureMessage = failureDetail(error);
			state.expiresAt = Date.now() + 300 * 1e3;
			this.options.onPersistenceError?.(error);
			throw new QoderLlmError("The Qoder model catalog update was not saved.", "CATALOG_SAVE_FAILED");
		}
	}
	async revertRefresh(region, write) {
		try {
			await this.writeCatalog(region, (current) => revertCatalogWrite(current, write));
		} catch (error) {
			this.catalogs[region].failure = "save";
			this.options.onPersistenceError?.(error);
			throw new QoderLlmError("The stale Qoder model catalog update could not be reverted.", "CATALOG_SAVE_FAILED");
		}
	}
	async editCatalog(region, edit) {
		this.observeTransport();
		const state = this.catalogs[region];
		if (state.running) throw new QoderLlmError("The Qoder model catalog is being updated.", "CATALOG_REFRESHING");
		if (state.editing) throw catalogEditing();
		const committed = this.writeCatalog(region, (models) => {
			if (edit.action === "editBatch" || edit.action === "toggle") {
				const changes = edit.action === "editBatch" ? edit.changes : [edit];
				const desired = new Map(changes.map((change) => [change.id, change]));
				const savedIds = new Set(models.map((model) => model.id));
				if (changes.some((change) => !savedIds.has(change.id))) throw new QoderRequestError("The model is no longer saved in this region.");
				const unavailableTiers = models.flatMap((model) => {
					const tierKey = desired.get(model.id)?.tierKey;
					return tierKey !== void 0 && !applyQoderCatalogChange(model, {
						id: model.id,
						tierKey
					}) ? [model.id] : [];
				});
				if (unavailableTiers.length) throw new QoderCatalogTierUnavailableError(unavailableTiers);
				return models.flatMap((model) => {
					const change = desired.get(model.id);
					if (!change) return [model];
					const updated = applyQoderCatalogChange(model, change);
					if (updated === void 0) throw new QoderRequestError("A catalog edit is no longer valid.");
					return updated === null ? [] : [updated];
				});
			}
			if (edit.action === "setImageCapability") {
				const updated = models.map((candidate) => candidate.id === edit.id ? applyQoderCatalogChange(candidate, {
					id: edit.id,
					imageCapability: edit.capability
				}) ?? candidate : candidate);
				if (!models.some((candidate) => candidate.id === edit.id)) throw new QoderRequestError("The model is no longer saved in this region.");
				return updated;
			}
			const model = models.find((candidate) => candidate.id === edit.id);
			if (!model) throw new QoderRequestError("The model is no longer saved in this region.");
			if (edit.action === "delete") {
				if (!model.missingFromCatalog || model.enabled !== false) throw new QoderRequestError("Only unchecked models missing from the catalog can be deleted.");
				return models.filter((candidate) => candidate.id !== model.id);
			}
			const tokenCount = model.contextOptions?.[edit.tierKey]?.tokenCount;
			if (model.enabled === false || typeof tokenCount !== "number" || !Number.isFinite(tokenCount) || tokenCount <= 0) throw new QoderRequestError("The Qoder context tier is unavailable.");
			return models.map((candidate) => candidate.id === model.id ? {
				...candidate,
				contextTier: edit.tierKey,
				contextWindow: tokenCount
			} : candidate);
		}).then((models) => models);
		state.editing = committed;
		try {
			const models = await committed;
			state.failure = void 0;
			this.publish(region);
			return models;
		} finally {
			if (state.editing === committed) state.editing = void 0;
		}
	}
	async writeCatalog(region, reconcile, { signal, allowUnavailable, onCommit } = {}) {
		const settings = this.settings;
		const delays = this.options.persistenceConflictBackoffMs ?? defaultPersistenceConflictBackoffMs;
		for (let attempt = 0;; attempt++) {
			if (signal?.aborted || this.disposed) throw aborted();
			const snapshot = this.settings === settings ? settings?.read(region) : void 0;
			if (!snapshot || !settings) {
				if (allowUnavailable) return;
				throw new Error("Qoder catalog settings are unavailable.");
			}
			const updated = reconcile(snapshot.models);
			if (hasSameQoderDiscoveryMetadata(snapshot.models, updated)) return snapshot.models;
			const models = modelsFor(Config({ modelsByRegion: { [region]: updated } }), region);
			if (hasSameQoderDiscoveryMetadata(snapshot.models, models)) return snapshot.models;
			try {
				await settings.write(region, models, snapshot.revision);
				if (this.settings !== settings) throw new Error("Qoder catalog settings changed during the save.");
				onCommit?.({
					before: snapshot.models,
					after: models
				});
				return models;
			} catch (error) {
				if (!(error instanceof SettingsConflictError) || attempt >= delays.length) throw error;
				const delay = delays[attempt] ?? 0;
				if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
			}
		}
	}
	bindSettings(settings) {
		this.settings = settings;
		this.retryPersistence();
	}
	/** Persist an accepted discovery when settings first become available. */
	retryPersistence() {
		this.observeTransport();
		const region = this.activeRegion;
		const state = this.catalogs[region];
		if (!this.disposed && state.needsPersistence && !state.running && !state.editing && this.settings?.read(region)) this.startRefresh(region, false, state.models);
	}
	dispose() {
		this.disposed = true;
		this.settings = void 0;
		for (const state of Object.values(this.catalogs)) state.running?.controller.abort();
		this.listeners.clear();
	}
};
//#endregion
//#region src/dsh/provider.ts
/** DSH model provider route, matching the plugin package name. */
const QODER_PROVIDER_ID = "dsh-qoder-worker";
//#endregion
//#region src/dsh/adapter.ts
/** Thin DSH adapter over the Qoder transport seam. */
function modelInfo(provider, model) {
	const price = model.priceFactor ?? (model.isFree ? 0 : void 0);
	const original = model.originalPriceFactor;
	const badge = price === void 0 ? void 0 : {
		text: price === 0 ? {
			en: "Free",
			zh: "免费"
		} : `${formatRateFactor(price)}×`,
		tone: original !== void 0 && original > price ? "success" : "neutral"
	};
	return {
		provider,
		id: model.id,
		name: model.name,
		description: model.description,
		inputModalities: model.supportsImages === true ? ["text", "image"] : ["text"],
		...badge === void 0 ? {} : { badge }
	};
}
var QoderAdapter = class extends LlmAdapter {
	resolveTransport;
	catalogModels;
	providerId;
	providerName;
	catalog;
	historyRegion;
	/**
	* Whether the historical request window may still be trusted.
	*
	* A freshly built adapter starts detached from history: the host rebuilds an
	* account when its deployment changes, and a window recorded under the previous
	* deployment must not be reapplied to the new one.
	*/
	historyRegionChanged = false;
	region;
	sessionTiers = /* @__PURE__ */ new Map();
	tierListeners = /* @__PURE__ */ new Set();
	sessions;
	agents;
	constructor(options) {
		super();
		this.resolveTransport = options.resolveTransport;
		this.catalogModels = options.models ?? defaultModels;
		this.providerId = options.providerId ?? "dsh-qoder-worker";
		this.providerName = options.providerName ?? "Qoder";
		this.region = options.region ?? (() => "global");
		this.catalog = options.catalog ?? new QoderCatalogLifecycle({
			resolveTransport: this.resolveTransport,
			region: this.region,
			configuredModels: () => this.catalogModels,
			onDiscovered: options.onModelsDiscovered
		});
		this.historyRegion = this.region();
		this.sessions = options.sessions;
		this.agents = options.agents;
	}
	setSessionTier(sessionId, modelId, tierKey, region = this.region()) {
		const model = this.effectiveModels().find((candidate) => candidate.id === modelId);
		this.validateSessionTierScope(region, sessionId);
		if (!model) throw new QoderRequestError("Unknown Qoder model reference.");
		if (!contextTiersOf(model).some((tier) => tier.key === tierKey)) throw new QoderRequestError("Unknown Qoder Context Tier reference.");
		this.sessionTiers.set(JSON.stringify([
			region,
			sessionId,
			modelId
		]), tierKey);
		for (const listener of this.tierListeners) try {
			listener({
				region,
				sessionId,
				modelId
			});
		} catch {}
	}
	forgetSession(sessionId) {
		for (const key of this.sessionTiers.keys()) if (JSON.parse(key)[1] === sessionId) this.sessionTiers.delete(key);
	}
	subscribeSessionTiers(listener) {
		this.tierListeners.add(listener);
		return () => {
			this.tierListeners.delete(listener);
		};
	}
	readSessionTier(scope) {
		const { region, sessionId, modelId } = scope;
		this.validateSessionTierScope(region, sessionId);
		const model = this.resolveEffectiveModelForSession(modelId, sessionId);
		const tier = model && resolveContextTier(model, model.contextTier);
		if (!model) throw new QoderRequestError("Unknown Qoder model reference.");
		if (!tier) throw new QoderRequestError("Model has no Context Tiers.");
		return {
			...scope,
			tierKey: tier.key,
			tokenCount: tier.tokenCount
		};
	}
	validateSessionTierScope(region, sessionId) {
		if (region !== this.region()) throw new QoderRequestError("The active Qoder service region is required.");
		if (!sessionId || this.sessions && !this.sessions.get(sessionId)) throw new QoderRequestError("Unknown session reference.");
	}
	getSessionTier(sessionId, modelId) {
		return this.sessionTiers.get(JSON.stringify([
			this.region(),
			sessionId,
			modelId
		]));
	}
	/** Region this adapter currently serves, for a host that rebuilds accounts. */
	currentRegion() {
		return this.region();
	}
	observeRegion() {
		if (this.region() !== this.historyRegion) {
			this.historyRegionChanged = true;
			this.historyRegion = this.region();
		}
	}
	/**
	* Declare that this adapter replaced one serving a different deployment.
	*
	* A rebuilt account inherits no request window: the previous deployment's context
	* budget does not describe the models the new one advertises.
	*/
	detachHistory() {
		this.historyRegionChanged = true;
	}
	resolveEffectiveModelForSession(modelId, sessionId) {
		this.observeRegion();
		const base = this.effectiveModels().find((candidate) => candidate.id === modelId);
		if (base === void 0) return void 0;
		if (sessionId) {
			const manualTierKey = this.getSessionTier(sessionId, modelId);
			const reqCtx = this.sessions?.get(sessionId)?.requestContext?.();
			const tier = resolveContextTier(base, manualTierKey, !this.historyRegionChanged && reqCtx?.provider === this.providerId && reqCtx.model === modelId ? reqCtx.contextWindow : void 0);
			if (tier) return {
				...base,
				contextTier: tier.key,
				contextWindow: tier.tokenCount
			};
		}
		return base;
	}
	providerInfo(provider) {
		return {
			id: provider,
			name: this.providerName
		};
	}
	async listModels(provider) {
		await this.catalog.refresh();
		return this.effectiveModels().filter((model) => model.enabled !== false).map((model) => modelInfo(provider, model));
	}
	effectiveModels() {
		return this.catalog.models();
	}
	replaceModels(models) {
		this.observeRegion();
		this.catalogModels = models;
	}
	resolveModel(provider, modelId, signal) {
		if (signal?.aborted) return Promise.reject(new QoderLlmError("Qoder model resolution was aborted.", "ABORTED"));
		const sessionId = this.agents?.currentInitiator()?.session?.id;
		const configured = this.resolveEffectiveModelForSession(modelId, sessionId);
		return this.resolvedModel(provider, modelId, configured);
	}
	prepareCall(provider, modelId, signal) {
		if (signal?.aborted) return Promise.reject(new QoderLlmError("Qoder model resolution was aborted.", "ABORTED"));
		const configured = this.resolveEffectiveModelForSession(modelId, this.agents?.currentInitiator()?.session?.id);
		const snapshot = configured === void 0 ? void 0 : structuredClone(configured);
		const transport = this.resolveTransport();
		return this.resolvedModel(provider, modelId, snapshot).then((model) => ({
			model,
			stream: (options) => {
				if (options.provider !== this.providerId) throw new QoderLlmError(`Qoder adapter does not own provider "${options.provider}".`, "INVALID_PROVIDER");
				return transport.stream(options, snapshot);
			}
		}));
	}
	resolvedModel(provider, modelId, configured) {
		if (configured === void 0) return Promise.resolve({
			provider,
			id: modelId,
			name: modelId,
			inputModalities: ["text"]
		});
		const contextWindow = effectiveContextWindow(configured);
		return Promise.resolve({
			...modelInfo(provider, configured),
			...contextWindow === void 0 ? {} : { context: { contextWindow } },
			...configured.maxTokens === void 0 ? {} : { defaultMaxTokens: configured.maxTokens },
			...configured.reasoningEfforts === void 0 || configured.reasoningEfforts.length === 0 ? {} : { reasoning: {
				efforts: configured.reasoningEfforts.map((effort) => ({
					id: ReasoningEffortId(effort.id),
					name: effort.name,
					...effort.description === void 0 ? {} : { description: effort.description }
				})),
				...configured.isReasoning === false || configured.defaultReasoningEffort === void 0 ? {} : { defaultEffort: ReasoningEffortId(configured.defaultReasoningEffort) }
			} }
		});
	}
	stream(options) {
		if (options.provider !== this.providerId) throw new QoderLlmError(`Qoder adapter does not own provider "${options.provider}".`, "INVALID_PROVIDER");
		const model = this.resolveEffectiveModelForSession(options.model || "cmodel", options.sessionId);
		return this.resolveTransport().stream(options, model);
	}
};
//#endregion
//#region src/dsh/search-provider.ts
/**
* DSH WebSearchProvider implementation with initiator-aware dynamic routing.
*
* Implements the `@deepseek-ai/dsh-web` capability seam, routing search queries
* to Qoder Center when an agent runs with a Qoder model (`dsh-qoder-worker`),
* while the host owns selection when another model is active.
*
* @module dsh-qoder-worker/dsh/search-provider
*/
const QODER_SEARCH_PROVIDER_ID = "qoder";
function initiatingModelProvider(ctx) {
	return (ctx.get("agents")?.currentInitiator())?.options.provider ?? ctx.get("agentDefaultModel")?.currentSelection().provider;
}
function shouldUseQoderSearch(mode, provider) {
	return mode === "always" || mode === "auto" && provider === "dsh-qoder-worker";
}
var QoderSearchProvider = class {
	id = QODER_SEARCH_PROVIDER_ID;
	ctx;
	resolveTransport;
	getWebSearchMode;
	constructor(options) {
		this.ctx = options.ctx;
		this.resolveTransport = options.resolveTransport;
		this.getWebSearchMode = options.getWebSearchMode;
	}
	available() {
		return shouldUseQoderSearch(this.getWebSearchMode(), initiatingModelProvider(this.ctx));
	}
	async search(request, signal) {
		if (!this.available()) throw new WebError("Qoder web search is unavailable for the current model and search mode.", "WEB_PROVIDER_UNAVAILABLE");
		const result = await this.resolveTransport().searchWeb(request, signal);
		if (request.maxResults === void 0 || result.sources.length <= request.maxResults) return result;
		return {
			...result,
			sources: result.sources.slice(0, request.maxResults),
			truncated: true
		};
	}
};
/** Keep host selection authoritative whenever Qoder is not eligible. */
function bindQoderSearch(ctx, options) {
	ctx.inject(["web"], (webCtx) => {
		if (typeof webCtx.web.search !== "function") throw new Error("Qoder web search requires the DSH WebRuntime.search API.");
		const provider = new QoderSearchProvider({
			...options,
			ctx
		});
		webCtx.web.registerSearchProvider(provider);
		const originalDescriptor = Object.getOwnPropertyDescriptor(webCtx.web, "search");
		const originalSearch = webCtx.web.search;
		webCtx.effect(() => {
			const routedSearch = (request, signal) => provider.available() ? provider.search(request, signal) : originalSearch.call(webCtx.web, request, signal);
			webCtx.web.search = routedSearch;
			return () => {
				if (Object.getOwnPropertyDescriptor(webCtx.web, "search")?.value !== routedSearch) return;
				if (originalDescriptor) Object.defineProperty(webCtx.web, "search", originalDescriptor);
				else Reflect.deleteProperty(webCtx.web, "search");
			};
		}, "qoder-worker: transparent web search router");
	});
}
//#endregion
//#region src/dsh/credential-contract.ts
/** Stable per-account identifier grammar; also a valid credential-key segment. */
const accountIdPattern = /^[a-z0-9][a-z0-9-]*$/;
/** Longest identifier accepted from stored configuration. */
const maxAccountIdLength = 40;
/**
* Whether a stored id is usable as an account identifier.
*
* The id becomes a credential-key segment and part of the provider route name, so
* anything outside the grammar could not address either of them.
*/
function isQoderAccountId(value) {
	return typeof value === "string" && value.length > 0 && value.length <= maxAccountIdLength && accountIdPattern.test(value);
}
/**
* Credential reference holding one account's PAT.
*
* The reference grammar is ENV-shaped, so the account id is folded into the name
* rather than appended as a path segment.
*/
function accountPatRef(accountId) {
	return `QODER_PAT_${accountId.toUpperCase().replace(/[^A-Z0-9]/gu, "_")}`;
}
/** Legacy single-account reference, still read so an upgrade keeps the saved PAT. */
const qoderCredentialRef = "QODER_MANAGED_CREDENTIAL";
/** DSH's local provider uses `env` and `*-env` for ambient credential layers. */
function isEnvironmentCredentialSource(source) {
	return source === "env" || source?.endsWith("-env") === true;
}
/** Provider route name for one account, unique among Qoder accounts. */
function accountProviderId(accountId) {
	return `dsh-qoder-worker-${accountId}`;
}
//#endregion
//#region src/dsh/credential.ts
/** DSH host-side resolution of one account's managed Qoder credential. */
/** Credential reference for the historical single-account PAT. */
const managedQoderCredentialRef = credentialRef(qoderCredentialRef);
/** Credential reference holding one account's PAT. */
function managedQoderAccountRef(accountId) {
	return credentialRef(accountPatRef(accountId));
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
async function resolveManagedQoderPat(credentials, source) {
	const refs = source?.legacy === true ? [managedQoderCredentialRef] : source === void 0 ? [managedQoderCredentialRef] : [managedQoderAccountRef(source.id)];
	for (const ref of refs) {
		const hit = await credentials.resolve(ref);
		if (hit === void 0 || isEnvironmentCredentialSource(hit.source)) continue;
		const value = hit.value.trim();
		if (value.length > 0) return value;
	}
	return "";
}
//#endregion
//#region src/dsh/settings.ts
/** Resolve the settings namespace from the owning Loader entry. */
function qoderSettingsNamespace(owner) {
	return owner.fiber.entry?.options.id ?? "qoder-worker";
}
function bindQoderSettings(owner, ctx, input, options) {
	const namespace = qoderSettingsNamespace(owner);
	const get = () => readConfig(input);
	options.validate?.(get());
	ctx.effect(() => owner.on("internal/config", function(_raw, next) {
		const value = next();
		if (this === owner.fiber) options.validate?.(Config(value));
		return value;
	}));
	return {
		namespace,
		scope: {
			get,
			update: (patch) => ctx.settings.update(namespace, patch),
			watch: (listener) => {
				return ctx.effect(() => owner.on("loader/volatile-update", () => {
					Promise.resolve().then(listener).catch((error) => ctx.emit("internal/error", error));
				}));
			}
		}
	};
}
/**
* Absolute Fetch-route prefix. Connection mounts its shared, authenticated API
* channel at `/api`, and every exact Fetch route lives directly below it.
*/
const qoderRpcApiPath = `/api/qoder-subscription`;
/** Endpoints used by Qoder settings and composer controls. */
const qoderRpcEndpoints = [
	"account",
	"models",
	"refreshCatalog",
	"editCatalog",
	"catalogStatus",
	"catalogEvents",
	"modelRates",
	"queue",
	"conversationStatus",
	"sessionTier",
	"readSessionTier",
	"sessionTierEvents",
	"authorization",
	"beginLogin",
	"cancelLogin",
	"selectAuthorization",
	"bootstrap",
	"accounts",
	"addAccount",
	"updateAccount",
	"removeAccount",
	"setAccountPat",
	"checkInStatus",
	"checkInNow",
	"modelCapabilities"
];
/** Absolute Fetch-route path of one endpoint. */
function qoderRpcPath(endpoint) {
	return `${qoderRpcApiPath}/${endpoint}`;
}
/** Type guard for an untrusted endpoint name. */
function isQoderRpcEndpoint(value) {
	return typeof value === "string" && qoderRpcEndpoints.includes(value);
}
//#endregion
//#region src/dsh/rpc-handler.ts
function publicError(code, message, details = { issues: [] }) {
	return {
		ok: false,
		error: {
			code,
			message,
			details
		}
	};
}
function validSessionId(value) {
	return typeof value === "string" && value.trim().length > 0 && value.length <= 256;
}
async function executeRpc(_endpoint, operation, task, signal, logger) {
	try {
		return {
			ok: true,
			value: await task()
		};
	} catch (error) {
		if (signal.aborted || error instanceof QoderLlmError && error.code === "ABORTED") {
			logger?.debug?.(`[Qoder RPC] ${operation} was aborted`);
			return publicError("ABORTED", "Request aborted");
		}
		let code = "INTERNAL";
		if (error instanceof QoderLlmError) {
			if (error instanceof QoderCatalogTierUnavailableError) return publicError("CATALOG_TIER_UNAVAILABLE", error.message, { modelIds: error.modelIds });
			if (error instanceof QoderRequestError) code = "INVALID_REQUEST";
			else if (error.code === "CATALOG_REFRESHING" || error.code === "CATALOG_EDITING") return publicError(error.code, error.message);
			else if (error.code === "CATALOG_SAVE_FAILED") code = "CATALOG_SAVE_FAILED";
			else if (error.code === "INTERNAL") code = "INTERNAL";
			else if (error.code === "MISSING_CREDENTIAL" || error.code === "NO_CREDENTIALS") code = "NO_CREDENTIALS";
			else if (error.code === "AUTH") code = "UNAUTHENTICATED";
			else if (error.code === "TIMEOUT") code = "TIMEOUT";
			else code = "UPSTREAM_ERROR";
		}
		logger?.error?.(`[Qoder RPC] Failed to ${operation}`, redactLogValue(error));
		return publicError(code, error instanceof Error ? error.message : `Failed to ${operation}`);
	}
}
function catalogEdit(value) {
	if (typeof value !== "object" || value === null) return;
	const { action, id, enabled, tierKey, changes } = value;
	if (action === "editBatch") {
		if (!Array.isArray(changes) || !changes.length) return;
		const parsed = [];
		const ids = /* @__PURE__ */ new Set();
		for (const change of changes) {
			if (typeof change !== "object" || change === null || Array.isArray(change)) return;
			const { id, enabled, tierKey, remove } = change;
			if (typeof id !== "string" || !id.trim() || ids.has(id)) return;
			if (enabled !== void 0 && typeof enabled !== "boolean") return;
			if (tierKey !== void 0 && (typeof tierKey !== "string" || !tierKey.trim())) return;
			if (remove !== void 0 && (remove !== true || tierKey !== void 0 || enabled === true)) return;
			if (enabled === void 0 && tierKey === void 0 && remove === void 0) return;
			ids.add(id);
			parsed.push({
				id,
				enabled,
				tierKey,
				remove
			});
		}
		return {
			action,
			changes: parsed
		};
	}
	if (typeof id !== "string" || !id.trim()) return;
	if (action === "delete") return {
		action,
		id
	};
	if (action === "toggle" && typeof enabled === "boolean") return {
		action,
		id,
		enabled
	};
	if (action === "selectTier" && typeof tierKey === "string" && tierKey.trim()) return {
		action,
		id,
		tierKey
	};
	if (action === "setImageCapability") {
		const capability = value.capability;
		if (capability === "auto" || capability === "yes" || capability === "no") return {
			action,
			id,
			capability
		};
	}
}
/** Create a handler without registering routes or taking ownership of dependencies. */
function createQoderRpcHandler(options) {
	const { resolveTransport, discoverModels, authorization, adapter, readQueue, restoreSession, logger } = options;
	const settingsNamespace = options.settingsNamespace ?? (() => "qoder-worker");
	/** Current accounts view, shared by every account mutation reply. */
	const readAccountsView = () => {
		const view = options.readAccounts?.() ?? {
			accounts: [],
			autoCheckIn: false,
			checkInMinute: 600
		};
		return {
			...view,
			accounts: [...view.accounts]
		};
	};
	/** A region is addressable when an account serves it. */
	/** Read the adapter on each use, so a rebuilt account is not served by a stale one. */
	const adapterOf = () => typeof options.adapter === "function" ? options.adapter() : options.adapter;
	const regionServed = (region) => options.servesRegion !== void 0 ? options.servesRegion(region) : region === options.region();
	return async (endpoint, payload, signal) => {
		if (!isQoderRpcEndpoint(endpoint)) return publicError("UNKNOWN_ENDPOINT", `Unknown endpoint: ${endpoint}`);
		if (signal.aborted) return publicError("ABORTED", "Request aborted");
		if (endpoint === "sessionTierEvents" || endpoint === "catalogEvents") return publicError("UNKNOWN_ENDPOINT", "This endpoint requires the event stream handler");
		if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return publicError("INVALID_REQUEST", "An object payload is required");
		const data = payload;
		if (endpoint === "bootstrap") {
			const namespace = settingsNamespace();
			if (!namespace.trim()) return publicError("INTERNAL", "Qoder settings namespace is unavailable");
			const state = options.settingsState?.();
			return {
				ok: true,
				value: {
					settingsNamespace: namespace,
					...state === void 0 ? {} : {
						settingsLive: state.live,
						settingsWritable: state.writable
					}
				}
			};
		}
		if (endpoint === "authorization" || endpoint === "beginLogin" || endpoint === "cancelLogin" || endpoint === "selectAuthorization") {
			const region = data?.region;
			if (region !== "global" && region !== "china") return publicError("INVALID_REQUEST", "A valid Qoder service region is required");
			const accountId = typeof data.accountId === "string" && data.accountId.length > 0 ? data.accountId : void 0;
			let target;
			try {
				target = options.resolveAuthorizationTarget(accountId, region);
			} catch (error) {
				if (error instanceof QoderLlmError && error.code === "INVALID_REQUEST") return publicError("INVALID_REQUEST", error.message);
				throw error;
			}
			const method = data.method;
			if (endpoint === "selectAuthorization" && method !== "pat" && method !== "browser" && method !== "none") return publicError("INVALID_REQUEST", "Invalid authorization method.");
			return executeRpc(endpoint, "manage Qoder authorization", async () => {
				if (endpoint === "beginLogin") return authorization.begin(target);
				if (endpoint === "cancelLogin") {
					await authorization.cancel(target);
					return authorization.describe(target);
				}
				if (endpoint === "selectAuthorization") return authorization.select(target, method);
				return authorization.describe(target);
			}, signal, logger);
		}
		if (endpoint === "queue" || endpoint === "conversationStatus") {
			const sessionId = data.sessionId;
			if (!validSessionId(sessionId)) return publicError("INVALID_REQUEST", "A valid sessionId is required");
			if (endpoint === "queue") return {
				ok: true,
				value: readQueue(sessionId)
			};
			const dismissedRefusalId = data.dismissedRefusalId;
			if (dismissedRefusalId !== void 0) {
				if (typeof dismissedRefusalId !== "string" || !dismissedRefusalId || dismissedRefusalId.length > 64) return publicError("INVALID_REQUEST", "Invalid dismissedRefusalId");
				options.dismissModelRefusal?.(sessionId, dismissedRefusalId);
			}
			const refusalId = options.readModelRefusal?.(sessionId);
			return {
				ok: true,
				value: {
					queue: readQueue(sessionId),
					refused: refusalId !== void 0,
					...refusalId === void 0 ? {} : { refusalId }
				}
			};
		}
		if (endpoint === "accounts") return await executeRpc(endpoint, "read Qoder accounts", async () => readAccountsView(), signal, logger);
		if (endpoint === "addAccount" || endpoint === "updateAccount" || endpoint === "removeAccount" || endpoint === "setAccountPat") {
			const accountId = typeof data.id === "string" ? data.id.trim() : "";
			if (accountId.length === 0 || accountId.length > 40 || !/^[a-z0-9][a-z0-9-]*$/.test(accountId)) return publicError("INVALID_REQUEST", "A lowercase account id (letters, digits, hyphens) is required");
			if (endpoint === "addAccount") {
				const run = options.addAccount;
				if (run === void 0) return publicError("INTERNAL", "Qoder account management is unavailable");
				const label = data.label;
				if (label !== void 0 && (typeof label !== "string" || label.length > 60)) return publicError("INVALID_REQUEST", "label must be a string of at most 60 characters");
				const region = data.region;
				if (region !== void 0 && region !== "global" && region !== "china") return publicError("INVALID_REQUEST", "A valid region is required");
				const vpcInstance = data.vpcInstance;
				if (vpcInstance !== void 0 && (typeof vpcInstance !== "string" || vpcInstance.length > 63)) return publicError("INVALID_REQUEST", "vpcInstance must be a string of at most 63 characters");
				const kind = data.kind;
				if (kind !== void 0 && kind !== "enterprise" && kind !== "personal") return publicError("INVALID_REQUEST", "kind must be enterprise or personal");
				const pat = data.pat;
				if (pat !== void 0 && (typeof pat !== "string" || pat.length > 256)) return publicError("INVALID_REQUEST", "pat must be a string");
				const copyModelsFrom = data.copyModelsFrom;
				if (copyModelsFrom !== void 0 && typeof copyModelsFrom !== "string") return publicError("INVALID_REQUEST", "copyModelsFrom must be an account id");
				return await executeRpc(endpoint, "add a Qoder account", async () => {
					await run({
						id: accountId,
						...typeof label === "string" ? { label } : {},
						...region === void 0 ? {} : { region },
						...typeof vpcInstance === "string" ? { vpcInstance } : {},
						...kind === void 0 ? {} : { kind },
						...typeof pat === "string" && pat.trim().length > 0 ? { pat: pat.trim() } : {},
						...typeof copyModelsFrom === "string" ? { copyModelsFrom } : {}
					});
					return readAccountsView();
				}, signal, logger);
			}
			if (endpoint === "updateAccount") {
				const run = options.updateAccount;
				if (run === void 0) return publicError("INTERNAL", "Qoder account management is unavailable");
				const label = data.label;
				if (label !== void 0 && (typeof label !== "string" || label.length > 60)) return publicError("INVALID_REQUEST", "label must be a string of at most 60 characters");
				const vpcInstance = data.vpcInstance;
				if (vpcInstance !== void 0 && vpcInstance !== null && (typeof vpcInstance !== "string" || vpcInstance.length > 63)) return publicError("INVALID_REQUEST", "vpcInstance must be a string or null");
				const kind = data.kind;
				if (kind !== void 0 && kind !== "enterprise" && kind !== "personal") return publicError("INVALID_REQUEST", "kind must be enterprise or personal");
				const enabled = data.enabled;
				if (enabled !== void 0 && typeof enabled !== "boolean") return publicError("INVALID_REQUEST", "enabled must be a boolean");
				const autoCheckIn = data.autoCheckIn;
				if (autoCheckIn !== void 0 && typeof autoCheckIn !== "boolean") return publicError("INVALID_REQUEST", "autoCheckIn must be a boolean");
				const checkInMinute = data.checkInMinute;
				if (checkInMinute !== void 0 && (typeof checkInMinute !== "number" || !Number.isFinite(checkInMinute) || checkInMinute < 0 || checkInMinute > 1439)) return publicError("INVALID_REQUEST", "checkInMinute must be 0..1439");
				return await executeRpc(endpoint, "update a Qoder account", async () => {
					await run({
						id: accountId,
						...typeof label === "string" ? { label } : {},
						...vpcInstance === void 0 ? {} : { vpcInstance },
						...kind === void 0 ? {} : { kind },
						...typeof enabled === "boolean" ? { enabled } : {},
						...typeof autoCheckIn === "boolean" ? { autoCheckIn } : {},
						...typeof checkInMinute === "number" ? { checkInMinute: Math.trunc(checkInMinute) } : {}
					});
					return readAccountsView();
				}, signal, logger);
			}
			if (endpoint === "removeAccount") {
				const run = options.removeAccount;
				if (run === void 0) return publicError("INTERNAL", "Qoder account management is unavailable");
				return await executeRpc(endpoint, "remove a Qoder account", async () => {
					await run(accountId);
					return readAccountsView();
				}, signal, logger);
			}
			const run = options.setAccountPat;
			if (run === void 0) return publicError("INTERNAL", "Qoder account management is unavailable");
			const pat = typeof data.pat === "string" ? data.pat.trim() : "";
			if (pat.length === 0 || pat.length > 256) return publicError("INVALID_REQUEST", "A PAT is required");
			return await executeRpc(endpoint, "store a Qoder account PAT", async () => {
				await run(accountId, pat);
				return readAccountsView();
			}, signal, logger);
		}
		if (endpoint === "checkInStatus" || endpoint === "checkInNow") {
			if (endpoint === "checkInNow") {
				const accountId = typeof data.accountId === "string" ? data.accountId.trim() : "";
				if (!accountId || accountId.length > 64) return publicError("INVALID_REQUEST", "A valid accountId is required");
				const run = options.runCheckIn;
				if (run === void 0) return publicError("INTERNAL", "Qoder check-in is unavailable");
				return await executeRpc(endpoint, "claim the Qoder daily benefit", async () => {
					await run(accountId);
					const accounts = options.readAccounts?.() ?? {
						accounts: [],
						autoCheckIn: false,
						checkInMinute: 600
					};
					const checkIn = options.readCheckIn?.() ?? {
						logs: [],
						settled: []
					};
					return {
						logs: [...checkIn.logs],
						settled: [...checkIn.settled],
						accounts: [...accounts.accounts]
					};
				}, signal, logger);
			}
			return await executeRpc(endpoint, "read Qoder check-in status", async () => {
				const accounts = options.readAccounts?.() ?? {
					accounts: [],
					autoCheckIn: false,
					checkInMinute: 600
				};
				const checkIn = options.readCheckIn?.() ?? {
					logs: [],
					settled: []
				};
				return {
					logs: [...checkIn.logs],
					settled: [...checkIn.settled],
					accounts: [...accounts.accounts]
				};
			}, signal, logger);
		}
		if (endpoint === "models") return await executeRpc(endpoint, "discover Qoder models", () => discoverModels(signal), signal, logger);
		if (endpoint === "refreshCatalog" || endpoint === "editCatalog" || endpoint === "catalogStatus") {
			const { region } = data;
			const accountId = typeof data.accountId === "string" ? data.accountId : void 0;
			const catalog = options.catalog;
			if (!catalog) return publicError("INTERNAL", "Qoder catalog settings are unavailable.");
			if (region !== "global" && region !== "china") return publicError("INVALID_REQUEST", "A valid Qoder service region is required.");
			if (endpoint === "catalogStatus") return {
				ok: true,
				value: catalog.status(region, accountId)
			};
			if (endpoint === "refreshCatalog") return executeRpc(endpoint, "refresh the Qoder model catalog", () => catalog.refreshCatalog(region, signal, accountId), signal, logger);
			const edit = catalogEdit(data.edit);
			if (!edit) return publicError("INVALID_REQUEST", "Invalid Qoder catalog edit.");
			return executeRpc(endpoint, "edit the Qoder model catalog", () => catalog.editCatalog(region, edit, accountId), signal, logger);
		}
		if (endpoint === "modelRates") return await executeRpc(endpoint, "read Qoder model rates", async () => {
			const { region, models } = options.readModels();
			return {
				region,
				rates: models.map(({ id, priceFactor, originalPriceFactor, isFree }) => ({
					id,
					priceFactor,
					originalPriceFactor,
					isFree
				}))
			};
		}, signal, logger);
		if (endpoint === "sessionTier" || endpoint === "readSessionTier") {
			if (validSessionId(data.sessionId) && typeof data.modelId === "string" && data.modelId.trim() && (endpoint === "readSessionTier" || typeof data.tierKey === "string" && data.tierKey.trim()) && (data.region === "global" || data.region === "china")) {
				const { sessionId, modelId, tierKey, region } = data;
				return await executeRpc(endpoint, endpoint === "sessionTier" ? "select session context tier" : "read session context tier", async () => {
					if (!sessionId.trim() || !regionServed(region)) throw new QoderRequestError("The active Qoder service region is required.");
					try {
						await restoreSession(sessionId);
					} catch (error) {
						throw new Error("Failed to restore the host session.", { cause: error });
					}
					signal.throwIfAborted();
					if (endpoint === "sessionTier") adapterOf().setSessionTier(sessionId, modelId, tierKey, region);
					return adapterOf().readSessionTier({
						sessionId,
						modelId,
						region
					});
				}, signal, logger);
			}
			return publicError("INVALID_REQUEST", "Invalid session Context Tier payload");
		}
		if (endpoint === "modelCapabilities") {
			const accountId = typeof data.accountId === "string" && data.accountId.trim().length > 0 ? data.accountId.trim() : void 0;
			return await executeRpc(endpoint, "read Qoder model capabilities", async () => {
				const target = accountId ?? options.readModels().accountId ?? "default";
				return {
					accountId: target,
					models: [...options.readModelCapabilities?.(target) ?? []]
				};
			}, signal, logger);
		}
		if ("force" in data && typeof data.force !== "boolean") return publicError("INVALID_REQUEST", "force must be a boolean");
		if ("accountId" in data && data.accountId !== void 0 && typeof data.accountId !== "string") return publicError("INVALID_REQUEST", "accountId must be a string");
		const force = data.force === true;
		const requestedAccount = typeof data.accountId === "string" && data.accountId.trim().length > 0 ? data.accountId.trim() : void 0;
		const accountTransport = requestedAccount === void 0 ? void 0 : options.resolveAccountTransport?.(requestedAccount);
		if (requestedAccount !== void 0 && accountTransport === void 0) return publicError("INVALID_REQUEST", "Unknown Qoder account.");
		logger?.debug?.("[Qoder RPC] Reading subscriber account", {
			force,
			account: requestedAccount ?? "default"
		});
		const outcome = await executeRpc(endpoint, "load Qoder account", () => (accountTransport ?? resolveTransport()).readAccount({
			force,
			signal
		}), signal, logger);
		if (outcome.ok) logger?.debug?.("[Qoder RPC] Subscriber account resolved");
		return outcome;
	};
}
//#endregion
//#region src/dsh/rpc.ts
/**
* Mount every Qoder settings endpoint on the shared API channel.
*
* Registering is caller-owned: the returned disposer removes the routes again,
* so the caller can tie them to its fiber with `ctx.effect`.
*
* @param ctx - host context carrying the Connection service.
* @param handler - decoded endpoint handler, shared by every endpoint.
* @returns an idempotent disposer that settles after every route is removed.
* @throws when Connection exposes no exact Fetch registry.
*/
function registerQoderRpc(ctx, handler, subscribeTiers, subscribeCatalog) {
	const registry = ctx.connection?.fetch;
	if (typeof registry?.register !== "function") throw new Error("qoder-worker: connection exposes no exact Fetch route registry");
	const streams = /* @__PURE__ */ new Set();
	const disposers = [];
	let closing = false;
	try {
		for (const endpoint of qoderRpcEndpoints) disposers.push(registry.register({
			path: qoderRpcPath(endpoint),
			methods: ["POST"],
			requestBody: "buffered",
			fetch: (request) => {
				const subscribe = endpoint === "sessionTierEvents" ? subscribeTiers : endpoint === "catalogEvents" ? subscribeCatalog : void 0;
				if (subscribe) {
					if (closing) return Promise.resolve(new Response("qoder-worker: settings RPC is closing", { status: 503 }));
					return Promise.resolve(changeEvents(request, subscribe, streams));
				}
				return handleQoderRpcRequest(endpoint, handler, request);
			}
		}));
	} catch (error) {
		closing = true;
		disposeResources(streams, [...disposers].reverse()).catch((cleanupError) => {
			try {
				ctx.logger?.warn("[Qoder RPC] Registration rollback cleanup failed", { failedCleanups: cleanupError instanceof AggregateError ? cleanupError.errors.length : 1 });
			} catch {}
		});
		throw error;
	}
	let cleanup;
	return () => {
		closing = true;
		cleanup ??= disposeResources(streams, disposers);
		return cleanup;
	};
}
/** Close streams before unregistering routes, while collecting every failure. */
async function disposeResources(streams, disposers) {
	const streamClosures = [...streams];
	streams.clear();
	const invoke = (dispose) => {
		try {
			return Promise.resolve(dispose());
		} catch (error) {
			return Promise.reject(error);
		}
	};
	const streamPromises = streamClosures.map(invoke);
	const streamResults = streamPromises.length > 0 ? await Promise.allSettled(streamPromises) : [];
	const routeResults = await Promise.allSettled(disposers.map(invoke));
	const errors = [...streamResults.filter((result) => result.status === "rejected").map((result) => result.reason), ...routeResults.filter((result) => result.status === "rejected").map((result) => result.reason)];
	if (errors.length > 0) throw new AggregateError(errors, "qoder-worker: failed to dispose settings RPC routes");
}
/**
* Decode one request, run the endpoint handler, and encode its result.
*
* Failures stay inside the response envelope so the client keeps a single error
* path; only a malformed body and a handler crash use a transport status.
*/
async function handleQoderRpcRequest(endpoint, handler, request) {
	if (request.signal.aborted) return Response.json({
		ok: false,
		error: {
			code: "ABORTED",
			message: "Request aborted",
			details: { issues: [] }
		}
	});
	let payload = {};
	const body = await request.text();
	if (body.trim().length > 0) try {
		payload = JSON.parse(body);
	} catch {
		return new Response("body is not JSON", { status: 400 });
	}
	try {
		return Response.json(await handler(endpoint, payload, request.signal));
	} catch (error) {
		if (request.signal.aborted) return Response.json({
			ok: false,
			error: {
				code: "ABORTED",
				message: "Request aborted",
				details: { issues: [] }
			}
		});
		return new Response(`handler failure: ${String(error)}`, { status: 500 });
	}
}
/** Authenticated change stream; reconnecting clients reread on the initial ready item. */
function changeEvents(request, subscribe, streams) {
	let close = () => {};
	const encoder = new TextEncoder();
	const body = new ReadableStream({
		start(controller) {
			let ended = false;
			let unsubscribe = () => {};
			const send = (value) => {
				if (!ended) controller.enqueue(encoder.encode(JSON.stringify(value) + "\n"));
			};
			close = () => {
				if (ended) return;
				ended = true;
				const errors = [];
				try {
					unsubscribe();
				} catch (error) {
					errors.push(error);
				}
				try {
					request.signal.removeEventListener("abort", onAbort);
				} catch (error) {
					errors.push(error);
				}
				streams.delete(close);
				try {
					controller.close();
				} catch {}
				if (errors.length === 1) throw errors[0];
				if (errors.length > 1) throw new AggregateError(errors, "qoder-worker: failed to close a settings event stream");
			};
			unsubscribe = subscribe((scope) => send(scope));
			streams.add(close);
			const onAbort = () => {
				try {
					close();
				} catch {}
			};
			request.signal.addEventListener("abort", onAbort, { once: true });
			if (request.signal.aborted) onAbort();
			else send({ ready: true });
		},
		cancel() {
			close();
		}
	});
	return new Response(body, { headers: {
		"content-type": "application/x-ndjson",
		"cache-control": "no-store",
		"x-accel-buffering": "no"
	} });
}
//#endregion
//#region src/dsh/browser-authorization.ts
/** Instance-shared authorization lifecycle. Provider I/O is delegated to Qoder transport. */
/**
* Credential record holding one account's browser grant.
*
* Keyed by account id, not region: two accounts on the same region must not
* overwrite each other's grant. The historical region key stays readable so an
* upgrade keeps a signed-in single account.
*/
const browserAuthorizationKey = (accountId) => credentialKey("qoder-worker", accountId);
/** Legacy per-region record written before accounts existed. */
const legacyBrowserAuthorizationKey = (region) => credentialKey("qoder-worker", region);
/** Normalize a subject onto an explicit target. */
function authorizationTargetOf(subject) {
	if (typeof subject === "string") return {
		id: subject,
		region: subject,
		legacy: true
	};
	return subject;
}
/** Record key for one target. */
function targetKey(target) {
	return target.legacy === true ? legacyBrowserAuthorizationKey(target.region) : browserAuthorizationKey(target.id);
}
function decode$1(record, region) {
	if (record === void 0) return {
		version: 1,
		method: "pat"
	};
	const value = record.kind === "grant" ? record.payload : null;
	if (!value || value.version !== 1 || ![
		"pat",
		"browser",
		"none"
	].includes(value.method ?? "")) throw new QoderLlmError("Saved Qoder authorization is invalid. Remove it and sign in again.", "AUTH");
	if (value.grant) {
		const grant = value.grant;
		if (grant.region !== region || typeof grant.id !== "string" || !grant.id || typeof grant.refreshToken !== "string" || !grant.refreshToken || !Number.isFinite(grant.expiresAt) || !grant.credentials || typeof grant.credentials.userID !== "string" || !grant.credentials.userID || typeof grant.credentials.authToken !== "string" || !grant.credentials.authToken) throw new QoderLlmError("Saved Qoder browser authorization is invalid.", "AUTH");
		for (const field of [
			"machineToken",
			"machineType",
			"machineCode"
		]) {
			const value = grant.credentials[field];
			if (value === void 0) continue;
			if (typeof value !== "string") throw new QoderLlmError("Saved Qoder browser authorization is invalid.", "AUTH");
			const normalized = value.trim();
			if (normalized.length === 0) delete grant.credentials[field];
			else grant.credentials[field] = normalized;
		}
	}
	return value;
}
const record = (payload) => ({
	kind: "grant",
	payload: JSON.parse(JSON.stringify(payload))
});
const pending = (attempt) => attempt !== void 0 && [
	"waiting",
	"verifying",
	"saving"
].includes(attempt.phase);
const cancelled = () => new QoderLlmError("Qoder authorization changed or was cancelled.", "ABORTED");
var QoderBrowserAuthorizationManager = class {
	credentials;
	transport;
	changed;
	attempts = /* @__PURE__ */ new Map();
	volatile = /* @__PURE__ */ new Map();
	invalid = /* @__PURE__ */ new Set();
	renewals = /* @__PURE__ */ new Set();
	lifecycle = new AbortController();
	activeRegion;
	regionGeneration = 0;
	disposed = false;
	constructor(options) {
		this.credentials = options.credentials;
		this.transport = options.transport;
		this.changed = options.changed;
		this.activeRegion = options.region;
	}
	activateRegion(region) {
		if (this.activeRegion === region) return;
		this.activeRegion = region;
		this.regionGeneration++;
		for (const attempt of this.attempts.values()) attempt.controller.abort();
	}
	assertRegion(target, generation) {
		if (this.disposed || this.regionGeneration !== generation || this.activeRegion !== void 0 && this.activeRegion !== target.region) throw cancelled();
	}
	async resolvePat(target) {
		return resolveManagedQoderPat(this.credentials, target.legacy === true ? {
			id: target.id,
			legacy: true
		} : { id: target.id });
	}
	async read(target) {
		return decode$1(await this.credentials.readRecord?.(targetKey(target)), target.region);
	}
	async describe(subject) {
		const target = authorizationTargetOf(subject);
		const writable = await this.credentials.describeRecord?.(targetKey(target));
		let saved;
		try {
			saved = await this.read(target);
		} catch (error) {
			if (!(error instanceof QoderLlmError) || error.code !== "AUTH") throw error;
			return {
				region: target.region,
				method: "none",
				configured: false,
				writable: writable?.writable ?? false,
				expired: true
			};
		}
		const live = this.volatile.get(target.id);
		const grant = live && live.grant.id === saved.grant?.id && live.baseToken === saved.grant?.credentials.authToken ? live.grant : saved.grant;
		const attempt = this.attempts.get(target.id);
		const expired = grant !== void 0 && (saved.expired === true || this.invalid.has(grant.id) || grant.refreshExpiresAt !== void 0 && grant.refreshExpiresAt <= Date.now());
		return {
			region: target.region,
			method: saved.method,
			writable: writable?.writable ?? false,
			configured: saved.method === "pat" ? Boolean(await this.resolvePat(target)) : saved.method === "browser" && grant !== void 0 && !expired,
			...grant ? {
				profile: {
					id: grant.credentials.userID,
					name: grant.credentials.name,
					email: grant.credentials.email
				},
				expired: saved.method === "browser" && expired,
				unsaved: live?.grant === grant
			} : {},
			...attempt ? { attempt: {
				id: attempt.id,
				phase: attempt.phase,
				expiresAt: attempt.expiresAt,
				...attempt.failure ? { failure: attempt.failure } : {},
				...pending(attempt) ? { url: attempt.url } : {}
			} } : {}
		};
	}
	async begin(subject) {
		const target = authorizationTargetOf(subject);
		const generation = this.regionGeneration;
		await this.assertWritable(target);
		this.assertRegion(target, generation);
		if (pending(this.attempts.get(target.id))) return this.describe(target);
		const attempt = {
			id: randomUUID(),
			phase: "waiting",
			controller: new AbortController(),
			expiresAt: Date.now() + 3e5
		};
		this.attempts.set(target.id, attempt);
		attempt.done = this.login(target, attempt);
		await Promise.resolve();
		return this.describe(target);
	}
	async login(target, attempt) {
		let previous;
		let installed;
		try {
			const flow = await this.transport(target).begin(attempt.controller.signal);
			this.assertAttempt(target, attempt);
			attempt.url = flow.url;
			attempt.expiresAt = flow.expiresAt;
			const grant = await flow.complete();
			this.assertAttempt(target, attempt);
			attempt.phase = "saving";
			await this.credentials.modifyRecord(targetKey(target), async (current) => {
				this.assertAttempt(target, attempt);
				previous = current;
				installed = grant.id;
				return record({
					version: 1,
					method: "browser",
					grant
				});
			});
			this.assertAttempt(target, attempt);
			this.volatile.delete(target.id);
			attempt.phase = "complete";
			this.changed();
		} catch (error) {
			attempt.failure = attempt.phase === "saving" ? "storage" : error instanceof QoderLlmError && [
				"TRANSPORT",
				"SERVER",
				"TIMEOUT"
			].includes(error.code) ? "connection" : "authorization";
			if (installed && attempt.controller.signal.aborted) await this.credentials.modifyRecord(targetKey(target), async (current) => {
				if (decode$1(current, target.region).grant?.id !== installed) return void 0;
				return previous ?? record({
					version: 1,
					method: "pat"
				});
			}).catch(() => {
				attempt.cleanupFailed = true;
			});
			attempt.phase = attempt.cleanupFailed ? "failed" : attempt.controller.signal.aborted ? "cancelled" : error instanceof QoderLlmError && error.code === "TIMEOUT" && Date.now() >= attempt.expiresAt ? "timeout" : "failed";
		} finally {
			attempt.url = void 0;
		}
	}
	assertAttempt(target, attempt) {
		if (this.disposed || attempt.controller.signal.aborted || this.attempts.get(target.id) !== attempt) throw cancelled();
	}
	async cancel(subject) {
		const target = authorizationTargetOf(subject);
		const attempt = this.attempts.get(target.id);
		if (!pending(attempt)) return;
		attempt.controller.abort();
		await attempt.done;
		if (attempt.cleanupFailed) throw new QoderLlmError("Could not restore the previous Qoder authorization after cancellation. Reload account status.", "INTERNAL");
	}
	async select(subject, method) {
		const target = authorizationTargetOf(subject);
		const generation = this.regionGeneration;
		await this.assertWritable(target);
		await this.cancel(target);
		await this.credentials.modifyRecord(targetKey(target), async (current) => {
			this.assertRegion(target, generation);
			const saved = method === "none" ? {
				version: 1,
				method
			} : decode$1(current, target.region);
			if (method === "browser" && !saved.grant) throw new QoderLlmError("Sign in to Qoder first.", "MISSING_CREDENTIAL");
			return record(method === "none" ? {
				version: 1,
				method
			} : {
				...saved,
				method
			});
		});
		if (method === "none") this.volatile.delete(target.id);
		this.attempts.delete(target.id);
		this.changed();
		return this.describe(target);
	}
	async lease(subject, signal) {
		const target = authorizationTargetOf(subject);
		if (signal?.aborted || this.disposed) throw cancelled();
		const saved = await this.read(target);
		if (saved.method === "pat") return void 0;
		const grant = saved.grant;
		if (saved.method !== "browser" || !grant) throw new QoderLlmError("Sign in to Qoder or select a Managed Qoder PAT.", "MISSING_CREDENTIAL");
		if (saved.expired || this.invalid.has(grant.id)) throw new QoderLlmError("Qoder browser authorization expired. Sign in again.", "AUTH");
		let captured = grant;
		return {
			key: `browser:${grant.id}`,
			resolve: async (nextSignal, rejectedToken) => {
				if (nextSignal?.aborted || this.disposed) throw cancelled();
				const latest = await this.read(target);
				if (latest.method !== "browser" || latest.grant?.id !== grant.id) {
					if (rejectedToken !== void 0 || captured.expiresAt <= Date.now()) throw cancelled();
					return captured.credentials;
				}
				const combined = nextSignal ? AbortSignal.any([nextSignal, this.lifecycle.signal]) : this.lifecycle.signal;
				const renewal = this.renew(target, grant.id, combined, rejectedToken);
				this.renewals.add(renewal);
				try {
					captured = await renewal;
				} finally {
					this.renewals.delete(renewal);
				}
				if (combined.aborted) throw cancelled();
				return captured.credentials;
			}
		};
	}
	async renew(target, id, signal, rejectedToken) {
		if (this.invalid.has(id)) throw new QoderLlmError("Qoder browser authorization expired. Sign in again.", "AUTH");
		const snapshot = await this.read(target);
		const fresh = snapshot.method === "browser" && snapshot.grant?.id === id ? snapshot.grant : void 0;
		if (fresh && !snapshot.expired && !this.volatile.has(target.id) && fresh.expiresAt > Date.now() + 3e5 && rejectedToken !== fresh.credentials.authToken) return fresh;
		let rotated;
		let baseToken;
		try {
			await this.credentials.modifyRecord(targetKey(target), async (current) => {
				const saved = decode$1(current, target.region);
				if (this.disposed || signal?.aborted || saved.method !== "browser" || saved.grant?.id !== id) throw cancelled();
				if (saved.expired) throw new QoderLlmError("Qoder browser authorization expired. Sign in again.", "AUTH");
				const volatile = this.volatile.get(target.id);
				baseToken = saved.grant.credentials.authToken;
				const source = volatile?.grant.id === id && volatile.baseToken === baseToken ? volatile.grant : saved.grant;
				rotated = await this.transport(target).refresh(source, this.lifecycle.signal, rejectedToken);
				return rotated === saved.grant ? void 0 : record({
					...saved,
					grant: rotated
				});
			});
			this.volatile.delete(target.id);
			return rotated;
		} catch (error) {
			if (error instanceof QoderLlmError && error.code === "AUTH") {
				this.invalid.add(id);
				await this.credentials.modifyRecord(targetKey(target), async (current) => {
					const saved = decode$1(current, target.region);
					return saved.grant?.id === id ? record({
						...saved,
						expired: true
					}) : void 0;
				}).catch(() => {});
			}
			if (rotated && baseToken) {
				const saved = await this.read(target);
				if (saved.method === "browser" && saved.grant?.id === id && saved.grant.credentials.authToken === rotated.credentials.authToken) return saved.grant;
				if (saved.method === "browser" && saved.grant?.id === id && saved.grant.credentials.authToken === baseToken) {
					this.volatile.set(target.id, {
						baseToken,
						grant: rotated
					});
					return rotated;
				}
			}
			throw error;
		}
	}
	async assertWritable(target) {
		if (!(await this.credentials.describeRecord?.(targetKey(target)))?.writable) throw new QoderLlmError("Qoder authorization storage is read-only or unsupported.", "INTERNAL");
	}
	async dispose() {
		this.disposed = true;
		this.lifecycle.abort();
		for (const attempt of this.attempts.values()) attempt.controller.abort();
		await Promise.all([...this.attempts.values()].map((attempt) => attempt.done));
		await Promise.allSettled(this.renewals);
		this.volatile.clear();
		this.invalid.clear();
	}
};
//#endregion
//#region src/dsh/accounts.ts
/**
* Resolve the deployment of one account.
*
* The tenant belongs to the account rather than to a global switch: a personal
* account on the public China site and an enterprise account on a VPC tenant are
* both `china`, and one global switch would send one of them to the wrong host.
*/
function accountScope(account) {
	const instance = parseQoderVpcInstance(account.vpcInstance);
	return {
		region: account.region,
		...instance === void 0 ? {} : { vpcInstance: instance }
	};
}
/** Whether this account targets an enterprise VPC tenant. */
function accountUsesVpc(scope) {
	return scope.vpcInstance !== void 0 && isQoderVpcEndpoints(resolveQoderEndpoints(scope));
}
/**
* Selector label for one account.
*
* A bare `Qoder` repeated once per account would make the model menu unreadable, so
* an unlabelled account is described by what actually distinguishes it: the tenant
* for an enterprise account, the region otherwise.
*/
function accountLabel(account) {
	const explicit = account.label?.trim();
	if (explicit) return explicit;
	const instance = parseQoderVpcInstance(account.vpcInstance);
	if (instance !== void 0) return `Qoder ${instance} VPC`;
	return account.region === "china" ? "Qoder CN" : "Qoder Global";
}
/** Descriptor for one configured account. */
function accountDescriptor(account) {
	const scope = accountScope(account);
	return {
		id: account.id,
		label: accountLabel(account),
		region: scope.region,
		...scope.vpcInstance === void 0 ? {} : { vpcInstance: scope.vpcInstance },
		kind: account.kind ?? (scope.vpcInstance === void 0 ? "personal" : "enterprise")
	};
}
/**
* The historical single-account deployment.
*
* Configurations created before accounts existed carry `region` / `vpcInstance` and
* one managed PAT; they keep exactly one route named after the plugin so an upgrade
* neither loses the saved credential nor the selected model.
*/
function legacyScope(config) {
	const instance = parseQoderVpcInstance(config.vpcInstance);
	return {
		region: config.region ?? "global",
		...instance === void 0 ? {} : { vpcInstance: instance }
	};
}
//#endregion
//#region src/dsh/account-runtime.ts
/** Mutable transport holder so a settings change can swap it without rebuilding the adapter. */
var AccountTransportRuntime = class {
	configValue;
	transportValue;
	value;
	descriptor;
	deps;
	create;
	constructor(value, descriptor, deps, create) {
		this.value = value;
		this.descriptor = descriptor;
		this.deps = deps;
		this.create = create;
		this.configValue = runtimeConfigFor(deps.shared, value);
		this.transportValue = this.create(this.configValue);
	}
	get config() {
		return this.configValue;
	}
	get transport() {
		return this.transportValue;
	}
	/** Replace the transport; the caller decides whether the change matters. */
	update(config, force = false) {
		const frozen = Object.freeze({ ...config });
		if (!force && Object.keys(frozen).every((key) => frozen[key] === this.configValue[key])) return false;
		this.transportValue = this.create(frozen);
		this.configValue = frozen;
		return true;
	}
};
/** Authorization target addressing one account's stored grant. */
function targetOf(descriptor, legacy = false) {
	return {
		id: descriptor.id,
		region: descriptor.region,
		...descriptor.vpcInstance === void 0 ? {} : { vpcInstance: descriptor.vpcInstance },
		...legacy ? { legacy: true } : {}
	};
}
/** How many finished attempts one account keeps for display. */
const maxLogEntries = 30;
/** Clamp a configured moment onto one the upstream window can actually honour. */
function normalizeCheckInMinute(value) {
	if (typeof value !== "number" || !Number.isFinite(value)) return 600;
	const whole = Math.trunc(value);
	if (whole < 0 || whole > 1439) return 600;
	return Math.max(600, whole);
}
/**
* Milliseconds until the next occurrence of `minuteOfDay` on the UTC+8 wall clock.
*
* Computed in UTC+8 rather than the host zone: the window is defined in UTC+8, and a
* host in another zone would otherwise fire at the wrong moment.
*/
function msUntilCheckIn(minuteOfDay, nowMs = Date.now()) {
	const minute = normalizeCheckInMinute(minuteOfDay);
	const shifted = new Date(nowMs + 480 * 60 * 1e3);
	const target = new Date(shifted.getTime());
	target.setUTCHours(Math.floor(minute / 60), minute % 60, 5, 0);
	let diff = target.getTime() - shifted.getTime();
	if (diff <= 0) {
		target.setUTCDate(target.getUTCDate() + 1);
		diff = target.getTime() - shifted.getTime();
	}
	return diff;
}
/** Whether today's configured moment has already passed on the UTC+8 clock. */
function isPastCheckInMoment(minuteOfDay, nowMs = Date.now()) {
	const minute = normalizeCheckInMinute(minuteOfDay);
	const shifted = new Date(nowMs + 480 * 60 * 1e3);
	return shifted.getUTCHours() * 60 + shifted.getUTCMinutes() >= minute;
}
/** Schedules, catches up, and records check-ins for every account. */
var QoderCheckInScheduler = class {
	timers = /* @__PURE__ */ new Map();
	inFlight = /* @__PURE__ */ new Map();
	nextRuns = /* @__PURE__ */ new Map();
	options;
	disposed = false;
	constructor(options) {
		this.options = options;
	}
	/** Start: run the missed-day catch-up, then arm every account's timer. */
	start() {
		if (this.disposed) return;
		this.sweep(true);
		this.rearm();
	}
	/**
	* Re-run the catch-up once settings are readable.
	*
	* `start()` runs before the settings section hands over its stored values, so the
	* first sweep may see every switch off. The sweep is idempotent, so re-running it
	* costs one upstream read per qualifying account at worst.
	*/
	catchUp() {
		if (this.disposed) return;
		this.sweep(true);
		this.rearm();
	}
	dispose() {
		this.disposed = true;
		for (const timer of this.timers.values()) clearTimeout(timer);
		this.timers.clear();
		this.nextRuns.clear();
	}
	/** When each account's timer is next due, for the card to display. */
	nextRunAt(accountId) {
		return this.nextRuns.get(accountId);
	}
	/**
	* (Re)place every account's timer.
	*
	* Timers are placed for every account, including disabled ones: whether work is
	* due is decided inside the sweep, so a switch flipped on later does not need a
	* separate re-arm path.
	*/
	rearm() {
		if (this.disposed) return;
		for (const timer of this.timers.values()) clearTimeout(timer);
		this.timers.clear();
		this.nextRuns.clear();
		const nowMs = this.options.now?.() ?? Date.now();
		for (const target of this.options.targets()) {
			if (!target.eligible()) continue;
			const delay = msUntilCheckIn(target.minuteOfDay(), nowMs);
			this.nextRuns.set(target.id, nowMs + delay);
			const timer = setTimeout(() => {
				this.timers.delete(target.id);
				this.sweep(false, target.id).finally(() => this.rearm());
			}, delay);
			timer.unref?.();
			this.timers.set(target.id, timer);
		}
	}
	/**
	* Claim for every eligible account, or just one.
	*
	* `catchUp` relaxes the "is it time yet" question: after a restart the moment for
	* today may already have passed, and the user still wants today's credits.
	*/
	async sweep(catchUp, only) {
		if (this.disposed || !catchUp && !this.options.enabled()) return;
		for (const target of this.options.targets()) {
			if (only !== void 0 && target.id !== only) continue;
			if (!target.eligible()) continue;
			if (!this.options.enabled()) continue;
			if (!target.enabled()) continue;
			if (!catchUp && !isPastCheckInMoment(target.minuteOfDay(), this.options.now?.() ?? Date.now())) continue;
			const running = this.inFlight.get(target.id);
			if (running !== void 0) {
				await running;
				continue;
			}
			const run = this.runOne(target).finally(() => this.inFlight.delete(target.id));
			this.inFlight.set(target.id, run);
			await run;
		}
	}
	/** Run one account's claim now, ignoring whether today already looks settled. */
	async runNow(accountId) {
		const target = this.options.targets().find((entry) => entry.id === accountId);
		if (target === void 0 || !target.eligible()) return void 0;
		await this.runOne(target);
		return this.options.store.read().logs.find((entry) => entry.accountId === accountId);
	}
	/** Skip a day that is already settled, then attempt and record one claim. */
	async runOne(target) {
		const nowMs = this.options.now?.() ?? Date.now();
		const today = utc8Date(nowMs);
		const state = this.options.store.read();
		const key = `${target.id}/${today}`;
		if (state.settled[key] !== void 0) return;
		let result;
		try {
			result = await target.checkIn() ?? {
				status: "no-campaign",
				date: today,
				atMs: nowMs,
				message: "This deployment serves no daily campaign"
			};
		} catch (error) {
			result = {
				status: "error",
				date: today,
				atMs: nowMs,
				message: error instanceof Error ? error.message : String(error)
			};
		}
		const next = {
			version: 1,
			settled: { ...state.settled },
			logs: [{
				id: `${key}-${result.atMs}`,
				accountId: target.id,
				label: target.label,
				date: result.date,
				atMs: result.atMs,
				status: result.status,
				...result.amount === void 0 ? {} : { amount: result.amount },
				...result.message === void 0 ? {} : { message: result.message }
			}, ...state.logs.filter((entry) => entry.id !== `${key}-${result.atMs}`)].slice(0, maxLogEntries)
		};
		if (result.status === "claimed" || result.status === "already-claimed") next.settled[key] = {
			atMs: result.atMs,
			...result.amount === void 0 ? {} : { amount: result.amount }
		};
		this.options.store.write(next);
		this.options.onChange?.();
		if (result.status === "error") this.options.logger?.warn?.(`[Qoder CheckIn] ${target.label}: ${result.message ?? "failed"}`);
	}
};
//#endregion
//#region src/dsh/checkin-store.ts
/**
* Durable check-in state for this profile.
*
* The state is display-and-idempotence data, not a credential, so it lives in a
* plain JSON file beside the plugin's other per-profile data rather than in the
* credential store. A read failure degrades to an empty state instead of throwing:
* losing the log is not a reason to stop claiming, and the worst outcome of a lost
* `settled` marker is one redundant "already claimed" answer from upstream.
*/
/** Environment override for the whole data directory. */
const qoderDataDirEnv = "DSH_QODER_WORKER_DATA_DIR";
/**
* Directory holding this plugin's own state.
*
* `$DSH_HOME` is honoured so a non-default harness home keeps its data with it.
*/
function qoderDataDir(env = process.env) {
	const override = env[qoderDataDirEnv]?.trim();
	if (override) return override;
	return join(env.DSH_HOME?.trim() || join(homedir(), ".dsh"), "qoder-worker");
}
/** Report the file this store uses, for the card to display. */
function checkInStatePath(env = process.env) {
	return join(qoderDataDir(env), "checkin-status.json");
}
function emptyState() {
	return {
		version: 1,
		settled: {},
		logs: []
	};
}
/** Accept only the documented shape; anything else reads as empty. */
function decode(raw) {
	if (raw === null || typeof raw !== "object") return emptyState();
	const value = raw;
	if (value.version !== 1) return emptyState();
	const settled = {};
	if (value.settled !== null && typeof value.settled === "object") for (const [key, entry] of Object.entries(value.settled)) {
		if (entry === null || typeof entry !== "object") continue;
		const atMs = entry.atMs;
		const amount = entry.amount;
		if (typeof atMs !== "number" || !Number.isFinite(atMs)) continue;
		settled[key] = {
			atMs,
			...typeof amount === "number" && Number.isFinite(amount) ? { amount } : {}
		};
	}
	return {
		version: 1,
		settled,
		logs: Array.isArray(value.logs) ? value.logs.filter((entry) => entry !== null && typeof entry === "object" && typeof entry.id === "string" && typeof entry.accountId === "string" && typeof entry.date === "string" && typeof entry.atMs === "number") : []
	};
}
/** JSON-file store under this profile's data directory. */
var FileCheckInStore = class {
	path;
	constructor(path = checkInStatePath()) {
		this.path = path;
	}
	read() {
		try {
			if (!existsSync(this.path)) return emptyState();
			return decode(JSON.parse(readFileSync(this.path, "utf8")));
		} catch {
			return emptyState();
		}
	}
	write(state) {
		const temporary = `${this.path}.${randomUUID()}.tmp`;
		try {
			mkdirSync(dirname(this.path), {
				recursive: true,
				mode: 448
			});
			writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 384 });
			renameSync(temporary, this.path);
		} catch {} finally {
			rmSync(temporary, { force: true });
		}
	}
};
//#endregion
//#region src/dsh/plugin.ts
const name = "qoder-worker";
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
const inject = [
	"llm",
	"credentials",
	"connection",
	"attachments",
	"settings"
];
const fiberDisposed = 4;
const fiberUnloading = 5;
/** Account id used by the pre-accounts single-account layout. */
const legacyAccountId = "legacy";
/**
* Accounts this process should serve.
*
* An account whose id is outside the identifier grammar is skipped rather than
* thrown: a hand-edited profile must not take the whole provider down, and the
* missing group is visible in the model selector.
*/
function enabledAccounts(config) {
	const seen = /* @__PURE__ */ new Set();
	const accounts = [];
	for (const account of config.accounts ?? []) {
		if (!isQoderAccountId(account.id) || account.enabled === false || seen.has(account.id)) continue;
		seen.add(account.id);
		accounts.push(account);
	}
	return accounts;
}
function apply(ctx, input = {}) {
	const leases = new QoderQueueLeases();
	const queueStatus = new QoderQueueStatusStore();
	const modelRefusals = new QoderModelRefusals();
	let disposed = false;
	let authorization;
	ctx.effect(() => async () => {
		disposed = true;
		modelRefusals.dispose();
		queueStatus.dispose();
		try {
			await leases.dispose();
		} finally {
			await authorization?.dispose();
		}
	}, "qoder-worker: run and authorization lifecycle");
	bindQoderQueueLeases(ctx, leases);
	ctx.on("session/event", (session, event) => {
		if (event.type === "turn/start") modelRefusals.clear(session.id);
	});
	ctx.on("session/disposed", (session) => {
		for (const slot of slots.values()) slot.adapter.forgetSession(session.id);
		modelRefusals.clear(session.id);
	});
	const initial = readConfig(input);
	const settingsNamespace = qoderSettingsNamespace(ctx);
	const logger = ctx.logger;
	const shared = sharedTransportConfig(initial);
	/** Live configuration; the settings form replaces this after binding. */
	let current = () => initial;
	/**
	* Persistence for account edits.
	*
	* Assigned inside the settings injection: account management is only meaningful
	* once a writable profile patch exists.
	*/
	let persistAccounts;
	/**
	* The settings service, read at call time.
	*
	* `undefined` means this profile cannot persist (read-only), which callers treat as
	* "no catalog to save". A service that is momentarily unreachable is reported as such
	* rather than leaking the cordis wording about an inactive context.
	*/
	const liveSettings = () => {
		try {
			return ctx.settings;
		} catch {
			return;
		}
	};
	/** Persist a settings patch, naming the real reason when the service is unreachable. */
	const updateSettings = async (ns, patch, revision) => {
		try {
			await ctx.settings.update(ns, patch, revision);
		} catch (error) {
			if (error instanceof Error && error.message.includes("inactive context")) throw new QoderRequestError("Qoder settings are temporarily unavailable. Retry in a moment.");
			throw error;
		}
	};
	/** Wired accounts, keyed by account id. */
	const slots = /* @__PURE__ */ new Map();
	let bindCatalogSettings = () => {};
	const authorizationTransports = /* @__PURE__ */ new Map();
	authorization = new QoderBrowserAuthorizationManager({
		credentials: ctx.credentials,
		transport: (target) => {
			const key = target.legacy === true ? legacyAccountId : target.id;
			let transport = authorizationTransports.get(key);
			if (transport === void 0) {
				transport = createQoderTransport({
					region: target.vpcInstance === void 0 ? target.region : {
						region: target.region,
						vpcInstance: target.vpcInstance
					},
					resolvePat: () => Promise.resolve(""),
					resolveMachineIdentity: () => readQoderUmidCache(target.region)
				}).authorization;
				authorizationTransports.set(key, transport);
			}
			return transport;
		},
		changed: () => {
			for (const slot of slots.values()) slot.catalog.refresh();
		}
	});
	/**
	* Persist the authorization method for one account.
	*
	* Adapters tolerate a missing record, but writing it makes the method explicit and
	* gives sign-out something to clear. A failure stays non-fatal: the token itself is
	* what authorizes requests.
	*/
	const selectAccountAuthorization = async (account, descriptor) => {
		const target = descriptor ?? (account === void 0 ? void 0 : accountDescriptor(account));
		if (target === void 0) return;
		try {
			await authorization.select(target, "pat");
		} catch (error) {
			logger?.warn?.("[Qoder] PAT stored but its authorization method could not be recorded", redactLogValue(error));
		}
	};
	/**
	* Check one PAT against the deployment it is meant for.
	*
	* A token minted for the public site is rejected by an enterprise tenant and the
	* other way round, so validation must use the account's own endpoints rather than
	* a shared one. Exchange is the cheapest call that proves the credential.
	*/
	const validatePat = async (scope, pat) => {
		const { openApiUrl } = resolveQoderEndpoints(scope);
		const response = await fetch(`${openApiUrl}/api/v1/jobToken/exchange`, {
			method: "POST",
			headers: {
				accept: "application/json",
				"content-type": "application/json",
				"user-agent": "qoder/1.1.98",
				"cosy-version": "1.1.98",
				"cosy-clienttype": "5"
			},
			body: JSON.stringify({ personal_token: pat }),
			signal: AbortSignal.timeout(2e4)
		});
		if (!response.ok) {
			await response.body?.cancel();
			throw new QoderRequestError(`The Qoder deployment rejected this PAT (HTTP ${response.status}). Check that the token was issued by the same site or tenant.`);
		}
		await response.body?.cancel();
	};
	/** Provider route one descriptor owns. */
	const providerRouteFor = (descriptor) => descriptor.id === legacyAccountId ? QODER_PROVIDER_ID : accountProviderId(descriptor.id);
	/** Catalog for one account, falling back to the legacy region catalog. */
	const catalogFor = (accountId, region) => {
		const value = current();
		if (accountId !== legacyAccountId) {
			const account = (value.accounts ?? []).find((entry) => entry.id === accountId);
			if (account !== void 0) return accountModels(value, account);
		}
		return modelsFor(value, region);
	};
	const buildSlot = (descriptor, scope, vpc, replacingDeployment = false) => {
		const providerId = providerRouteFor(descriptor);
		const accountShared = {
			...shared,
			modelTransport: vpc ? "legacy" : shared.modelTransport
		};
		const accountTarget = targetOf(descriptor, descriptor.id === legacyAccountId);
		let announce = () => {};
		const createTransport = (config) => createQoderTransport({
			...config,
			region: scope,
			resolveMachineIdentity: () => readQoderUmidCache(scope.region),
			resolvePat: () => resolveManagedQoderPat(ctx.credentials, {
				id: descriptor.id,
				...descriptor.id === legacyAccountId ? { legacy: true } : {}
			}),
			resolveCredential: (signal) => authorization.lease(accountTarget, signal),
			logger,
			attachments: ctx.attachments,
			onQueueUpdate: queueStatus.update,
			onModelRefusal: (sessionId, run) => {
				if (disposed || run && leases.capture(sessionId)?.run !== run) return;
				modelRefusals.report(sessionId);
			},
			captureQueueLeaseOwner: leases.capture
		});
		const runtime = new AccountTransportRuntime(scope, descriptor, {
			ctx,
			logger,
			leases,
			queueStatus,
			modelRefusals,
			isDisposed: () => disposed,
			authorization: () => authorization,
			shared: accountShared
		}, (config) => createTransport(config));
		const catalog = new QoderCatalogLifecycle({
			resolveTransport: () => runtime.transport,
			region: () => scope.region,
			configuredModels: (region) => catalogFor(descriptor.id, region),
			onDiscovered: () => {
				announce(providerId);
			},
			onPersistenceError: (error) => logger?.error?.("[Qoder Settings] Failed to synchronize model catalog", redactLogValue(error))
		});
		ctx.effect(() => () => catalog.dispose(), `qoder-worker: catalog lifecycle (${descriptor.id})`);
		const adapter = new QoderAdapter({
			resolveTransport: () => runtime.transport,
			catalog,
			region: () => scope.region,
			providerId,
			providerName: descriptor.label,
			sessions: ctx.get("sessions"),
			agents: ctx.get("agents")
		});
		if (replacingDeployment) adapter.detachHistory();
		const imageTools = bindQoderImageTools(ctx, {
			logger,
			resolveTransport: () => runtime.transport,
			getImageSearchEnabled: () => current().imageSearchEnabled ?? true,
			getImageGenEnabled: () => current().imageGenEnabled ?? true,
			captureHostRun: (sessionId) => leases.capture(sessionId)?.run
		});
		const registration = ctx.llm.registerAdapter([providerId], adapter);
		announce = () => registration.replace([providerId]);
		return {
			descriptor,
			scope,
			providerId,
			vpc,
			runtime,
			catalog,
			adapter,
			imageTools,
			registration,
			builtRegion: scope.region
		};
	};
	/**
	* Rebuild the account set from live configuration.
	*
	* A slot survives a settings change when its deployment is unchanged, so an
	* unrelated edit does not discard a warm catalog or an in-flight run.
	*/
	const syncAccounts = () => {
		const value = current();
		const accounts = enabledAccounts(value);
		/** Deployment identity of one slot, for reuse decisions. */
		const identity = (scope) => `${scope.region}/${scope.vpcInstance ?? ""}`;
		const wanted = /* @__PURE__ */ new Map();
		if (value.accounts === void 0) {
			const scope = legacyScope(value);
			wanted.set(legacyAccountId, {
				descriptor: {
					id: legacyAccountId,
					label: value.providerDisplayName?.trim() || "Qoder",
					region: scope.region,
					...scope.vpcInstance === void 0 ? {} : { vpcInstance: scope.vpcInstance },
					kind: scope.vpcInstance === void 0 ? "personal" : "enterprise"
				},
				scope,
				vpc: accountUsesVpc(scope)
			});
		} else for (const account of accounts) {
			const scope = accountScope(account);
			wanted.set(account.id, {
				descriptor: accountDescriptor(account),
				scope,
				vpc: accountUsesVpc(scope)
			});
		}
		const reusable = /* @__PURE__ */ new Set();
		for (const [id, target] of wanted) {
			const existing = slots.get(id);
			if (existing !== void 0 && identity(existing.scope) === identity(target.scope) && existing.descriptor.label === target.descriptor.label && existing.providerId === providerRouteFor(target.descriptor) && existing.builtRegion === target.scope.region) reusable.add(id);
		}
		/** Accounts that already existed and are being rebuilt, so history must be dropped. */
		const replaced = /* @__PURE__ */ new Set();
		for (const [id, slot] of [...slots]) {
			if (reusable.has(id)) continue;
			replaced.add(id);
			slot.catalog.dispose();
			try {
				slot.registration();
			} catch (error) {
				logger?.warn?.("[Qoder] Failed to release an account route", redactLogValue(error));
			}
			slots.delete(id);
		}
		for (const [id, target] of wanted) {
			if (reusable.has(id)) continue;
			const slot = buildSlot(target.descriptor, target.scope, target.vpc, replaced.has(id));
			slots.set(id, slot);
			bindCatalogSettings(slot);
		}
	};
	/** Swap each account's transport and models after a settings change. */
	const refreshAccounts = (reason) => {
		for (const slot of slots.values()) {
			const models = catalogFor(slot.descriptor.id, slot.scope.region);
			slot.adapter.replaceModels(models);
			slot.catalog.hostChanged(reason, () => {
				slot.adapter.replaceModels(models);
				slot.registration.replace([slot.providerId]);
				slot.imageTools.refresh();
			});
		}
	};
	syncAccounts();
	const refreshAuthentication = (reason) => {
		refreshAccounts(reason);
	};
	ctx.on("credentials/record-updated", (key) => {
		const record = String(key);
		const accountId = record.startsWith("qoder-worker/") ? record.slice(13) : void 0;
		if (accountId === void 0) return;
		if ([...slots.values()].find((slot) => slot.descriptor.id === accountId || slot.descriptor.id === legacyAccountId && slot.scope.region === accountId) === void 0) return;
		refreshAuthentication("browser-authorization");
	});
	ctx.on("credentials/reference-updated", (ref) => {
		if (String(ref).startsWith("QODER_PAT_") || String(ref) === "QODER_MANAGED_CREDENTIAL") refreshAuthentication("managed-pat");
	});
	/**
	* Check-in targets for the accounts that have a daily campaign.
	*
	* Enterprise tenants serve no campaign, so they are skipped instead of spending a
	* request every day to be told there is nothing to claim.
	*/
	const checkInTargets = () => {
		const value = current();
		const globalSwitch = value.autoCheckIn === true;
		const defaultMinute = normalizeCheckInMinute(value.checkInMinute);
		return [...slots.values()].map((slot) => {
			const account = (value.accounts ?? []).find((entry) => entry.id === slot.descriptor.id);
			const corporate = slot.vpc || account?.kind === "enterprise";
			return {
				id: slot.descriptor.id,
				label: slot.descriptor.label,
				eligible: () => !corporate,
				enabled: () => globalSwitch && (account?.autoCheckIn ?? false),
				minuteOfDay: () => normalizeCheckInMinute(account?.checkInMinute ?? defaultMinute),
				checkIn: (signal) => slot.runtime.transport.checkIn?.(signal) ?? Promise.resolve(void 0)
			};
		});
	};
	/** Listeners told when the check-in log changes, so the card can re-read it. */
	const checkInListeners = /* @__PURE__ */ new Set();
	const checkInStore = new FileCheckInStore();
	const checkIn = new QoderCheckInScheduler({
		targets: checkInTargets,
		enabled: () => current().autoCheckIn === true,
		store: checkInStore,
		onChange: () => {
			for (const listener of checkInListeners) listener();
		},
		logger
	});
	ctx.effect(() => () => checkIn.dispose(), "qoder-worker: daily check-in scheduler");
	{
		const { scope, namespace } = bindQoderSettings(ctx, ctx, input, { validate: (value) => {
			for (const region of Object.keys(value.modelsByRegion ?? {})) if (region !== "global" && region !== "china") throw new Error(`qoder-worker: unsupported model catalog region "${region}"`);
			for (const account of value.accounts ?? []) {
				if (!isQoderAccountId(account.id)) throw new Error(`qoder-worker: invalid account id "${account.id}"`);
				if (account.region !== "global" && account.region !== "china") throw new Error(`qoder-worker: unsupported account region "${account.region}"`);
			}
			const ids = (value.accounts ?? []).map((account) => account.id);
			if (new Set(ids).size !== ids.length) throw new Error("qoder-worker: duplicate account id");
		} });
		current = () => scope.get();
		persistAccounts = (accounts) => updateSettings(namespace, { accounts });
		bindCatalogSettings = (slot) => slot.catalog.bindSettings({
			read: (region) => {
				const settings = liveSettings();
				if (settings === void 0 || !settings.writable) return void 0;
				const snapshot = settings.describe().find((section) => section.ns === namespace);
				return snapshot === void 0 ? void 0 : {
					models: [...catalogFor(slot.descriptor.id, region)],
					revision: snapshot.revision
				};
			},
			write: (region, models, revision) => {
				const account = (current().accounts ?? []).find((entry) => entry.id === slot.descriptor.id);
				return updateSettings(namespace, account === void 0 ? { modelsByRegion: { [region]: models } } : { accounts: (current().accounts ?? []).map((entry) => entry.id === account.id ? {
					...entry,
					models
				} : entry) }, revision);
			}
		});
		for (const slot of slots.values()) bindCatalogSettings(slot);
		syncAccounts();
		refreshAccounts("settings-binding");
		checkIn.catchUp();
		scope.watch(() => {
			if (ctx.fiber.state === fiberUnloading || ctx.fiber.state === fiberDisposed) return;
			syncAccounts();
			refreshAccounts("settings-changed");
		});
		ctx.effect(() => () => {
			bindCatalogSettings = () => {};
			for (const slot of slots.values()) slot.catalog.bindSettings(void 0);
			if (ctx.fiber.state === fiberUnloading || ctx.fiber.state === fiberDisposed) return;
			current = () => initial;
			refreshAccounts("settings-binding");
		});
	}
	/** Discovery for one account, honouring a one-shot PAT supplied by a settings form. */
	const discoverModels = async (signal, suppliedPat, accountId) => {
		const slot = (accountId === void 0 ? void 0 : slots.get(accountId)) ?? slots.get(legacyAccountId) ?? [...slots.values()][0];
		if (slot === void 0) return [];
		const normalizedPat = suppliedPat?.trim();
		if (normalizedPat) {
			if (normalizedPat !== (await resolveManagedQoderPat(ctx.credentials, { id: slot.descriptor.id })).trim()) return createQoderTransport({
				...shared,
				region: slot.scope,
				resolvePat: () => Promise.resolve(normalizedPat),
				resolveMachineIdentity: () => readQoderUmidCache(slot.scope.region)
			}).discoverModels(signal);
		}
		return slot.catalog.discover(signal, slot.runtime.transport);
	};
	ctx.llm.registerModelDiscovery(settingsNamespace, async (request, signal) => {
		const route = request.provider;
		if (route !== void 0 && ![...slots.values()].some((slot) => slot.providerId === route)) throw new QoderLlmError(`Qoder discovery does not own provider "${route}".`, "INVALID_PROVIDER");
		const slot = route === void 0 ? void 0 : [...slots.values()].find((entry) => entry.providerId === route);
		return (await discoverModels(signal, request.apiKey, slot?.descriptor.id)).map((model) => ({
			id: model.id,
			name: model.name,
			contextWindow: model.contextWindow,
			maxTokens: model.maxTokens
		}));
	});
	/**
	* Authorization target for one RPC request.
	*
	* The card names the account it is showing; without an id the request addresses
	* the single legacy account, which is also how a pre-accounts profile stays usable.
	*/
	const resolveAuthorizationTarget = (accountId, region) => {
		if (accountId !== void 0) {
			const slot = slots.get(accountId);
			if (slot === void 0) throw new QoderRequestError("Unknown Qoder account.");
			return targetOf(slot.descriptor, slot.descriptor.id === legacyAccountId);
		}
		const slot = slots.get(legacyAccountId) ?? [...slots.values()][0];
		if (slot === void 0) throw new QoderRequestError("No Qoder account is configured.");
		if (slot.scope.region !== region && slots.size === 1) throw new QoderRequestError("The configured Qoder account serves a different region.");
		return targetOf(slot.descriptor, slot.descriptor.id === legacyAccountId);
	};
	/** Account list plus schedule, for the settings card. */
	const readAccounts = () => {
		const value = current();
		const defaultMinute = normalizeCheckInMinute(value.checkInMinute);
		return {
			accounts: [...slots.values()].map((slot) => {
				const account = (value.accounts ?? []).find((entry) => entry.id === slot.descriptor.id);
				const corporate = slot.vpc || account?.kind === "enterprise";
				const autoCheckIn = account?.autoCheckIn ?? false;
				const minute = normalizeCheckInMinute(account?.checkInMinute ?? defaultMinute);
				const eligible = !corporate;
				const next = eligible && autoCheckIn && value.autoCheckIn === true ? checkIn.nextRunAt(slot.descriptor.id) : void 0;
				return {
					id: slot.descriptor.id,
					label: slot.descriptor.label,
					region: slot.scope.region,
					...slot.descriptor.vpcInstance === void 0 ? {} : { vpcInstance: slot.descriptor.vpcInstance },
					kind: corporate ? "enterprise" : "personal",
					providerId: slot.providerId,
					enabled: account?.enabled !== false,
					checkInEligible: eligible,
					autoCheckIn,
					checkInMinute: minute,
					...next === void 0 ? {} : { nextCheckInAt: next }
				};
			}),
			autoCheckIn: value.autoCheckIn === true,
			checkInMinute: defaultMinute
		};
	};
	const readCheckIn = () => {
		const state = checkInStore.read();
		return {
			logs: state.logs,
			settled: Object.keys(state.settled)
		};
	};
	const catalogOf = (accountId) => {
		const slot = (accountId === void 0 ? void 0 : slots.get(accountId)) ?? slots.get(legacyAccountId) ?? [...slots.values()][0];
		if (slot === void 0) throw new QoderRequestError("No Qoder account is configured.");
		return slot.catalog;
	};
	const handler = createQoderRpcHandler({
		region: () => slots.get(legacyAccountId)?.scope.region ?? [...slots.values()][0]?.scope.region ?? current().region ?? "global",
		resolveAuthorizationTarget,
		resolveTransport: () => {
			return (slots.get(legacyAccountId) ?? [...slots.values()][0])?.runtime.transport ?? { readAccount: async () => {
				throw new QoderLlmError("Qoder account is not configured.", "MISSING_CREDENTIAL");
			} };
		},
		discoverModels: (signal) => discoverModels(signal),
		catalog: {
			refreshCatalog: (region, signal, accountId) => catalogOf(accountId).refreshCatalog(region, signal),
			editCatalog: (region, edit, accountId) => catalogOf(accountId).editCatalog(region, edit),
			status: (region, accountId) => catalogOf(accountId).status(region)
		},
		settingsState: () => {
			const settings = liveSettings();
			return {
				live: settings !== void 0,
				writable: settings?.writable === true
			};
		},
		readModels: () => {
			const slot = slots.get(legacyAccountId) ?? [...slots.values()][0];
			return slot === void 0 ? {
				region: "global",
				models: []
			} : {
				region: slot.scope.region,
				models: slot.catalog.models(),
				accountId: slot.descriptor.id
			};
		},
		authorization,
		adapter: () => {
			const slot = slots.get(legacyAccountId) ?? [...slots.values()][0];
			if (slot === void 0) throw new QoderRequestError("No Qoder account is configured.");
			return slot.adapter;
		},
		readQueue: (sessionId) => queueStatus.read(sessionId),
		readAccounts,
		readCheckIn,
		/**
		* Create one account.
		*
		* The model catalog is cloned from a sibling account on the same deployment so a
		* new account inherits the enable/context/image choices already made, instead of
		* appearing with an empty menu and looking broken.
		*/
		addAccount: async (input) => {
			const value = current();
			const accounts = [...value.accounts ?? []];
			if (accounts.some((account) => account.id === input.id)) throw new QoderRequestError(`An account with id "${input.id}" already exists.`);
			const region = input.region ?? value.region ?? "china";
			const vpcInstance = parseQoderVpcInstance(input.vpcInstance);
			const models = ((input.copyModelsFrom === void 0 ? void 0 : accounts.find((account) => account.id === input.copyModelsFrom)) ?? accounts.find((account) => account.region === region && parseQoderVpcInstance(account.vpcInstance) === vpcInstance) ?? accounts.find((account) => account.region === region) ?? accounts[0])?.models ?? value.modelsByRegion?.[region] ?? [];
			const account = {
				id: input.id,
				label: input.label?.trim(),
				region,
				...vpcInstance === void 0 ? {} : { vpcInstance },
				kind: input.kind ?? (vpcInstance === void 0 ? "personal" : "enterprise"),
				enabled: true,
				autoCheckIn: input.kind === "enterprise" || vpcInstance !== void 0 ? false : true,
				checkInMinute: 600,
				models: models.map((model) => ({ ...model }))
			};
			if (input.pat !== void 0) {
				await validatePat(accountScope(account), input.pat);
				await ctx.credentials.set(credentialRef(accountPatRef(input.id)), input.pat);
				await selectAccountAuthorization(account, void 0);
			}
			if (persistAccounts === void 0) throw new QoderRequestError("Qoder settings are not writable in this profile.");
			await persistAccounts([...accounts, account]);
		},
		/** Change one account's descriptive and schedule fields. */
		updateAccount: async (input) => {
			if (persistAccounts === void 0) throw new QoderRequestError("Qoder settings are not writable in this profile.");
			const accounts = current().accounts ?? [];
			if (!accounts.some((account) => account.id === input.id)) throw new QoderRequestError("Unknown Qoder account.");
			await persistAccounts(accounts.map((account) => {
				if (account.id !== input.id) return account;
				const next = { ...account };
				if (input.label !== void 0) next.label = input.label.trim();
				if (input.kind !== void 0) next.kind = input.kind;
				if (input.enabled !== void 0) next.enabled = input.enabled;
				if (input.autoCheckIn !== void 0) next.autoCheckIn = input.autoCheckIn;
				if (input.checkInMinute !== void 0) next.checkInMinute = input.checkInMinute;
				if (input.vpcInstance !== void 0) if (input.vpcInstance === null) delete next.vpcInstance;
				else next.vpcInstance = input.vpcInstance;
				return next;
			}));
		},
		/** Remove one account and the PAT stored for it. */
		removeAccount: async (id) => {
			if (persistAccounts === void 0) throw new QoderRequestError("Qoder settings are not writable in this profile.");
			const accounts = current().accounts ?? [];
			if (!accounts.some((account) => account.id === id)) throw new QoderRequestError("Unknown Qoder account.");
			const remaining = accounts.filter((account) => account.id !== id);
			await persistAccounts(remaining);
			try {
				await ctx.credentials.unset(credentialRef(accountPatRef(id)));
			} catch (error) {
				logger?.warn?.("[Qoder] Account removed but its stored PAT could not be cleared", redactLogValue(error));
			}
			try {
				await ctx.credentials.deleteRecord(browserAuthorizationKey(id));
			} catch (error) {
				logger?.warn?.("[Qoder] Account removed but its authorization record could not be cleared", redactLogValue(error));
			}
			if (remaining.length === 0) {
				try {
					await ctx.credentials.unset(managedQoderCredentialRef);
				} catch (error) {
					logger?.warn?.("[Qoder] Last account removed but the legacy PAT could not be cleared", redactLogValue(error));
				}
				for (const region of ["global", "china"]) try {
					await ctx.credentials.deleteRecord(legacyBrowserAuthorizationKey(region));
				} catch (error) {
					logger?.warn?.("[Qoder] Last account removed but a legacy authorization record could not be cleared", redactLogValue(error));
				}
			}
		},
		/** Validate one account's PAT against its deployment, then store it. */
		setAccountPat: async (id, pat) => {
			const account = (current().accounts ?? []).find((entry) => entry.id === id);
			const slot = slots.get(id);
			const scope = account !== void 0 ? accountScope(account) : slot?.scope;
			if (scope === void 0) throw new QoderRequestError("Unknown Qoder account.");
			await validatePat(scope, pat);
			await ctx.credentials.set(credentialRef(accountPatRef(id)), pat);
			await selectAccountAuthorization(account, slot?.descriptor);
		},
		/** Account status is per deployment, so route to the account that was named. */
		resolveAccountTransport: (accountId) => slots.get(accountId)?.runtime.transport,
		/** Effective image capability of one account's models, after manual overrides. */
		readModelCapabilities: (accountId) => {
			const slot = slots.get(accountId);
			if (slot === void 0) return [];
			return catalogFor(slot.descriptor.id, slot.scope.region).map((model) => ({
				id: model.id,
				...typeof model.supportsImages === "boolean" ? { supportsImages: model.supportsImages } : {}
			}));
		},
		servesRegion: (region) => [...slots.values()].some((slot) => slot.scope.region === region),
		runCheckIn: async (accountId) => {
			await checkIn.runNow(accountId);
			checkIn.rearm();
		},
		readModelRefusal: (sessionId) => modelRefusals.read(sessionId),
		dismissModelRefusal: (sessionId, id) => modelRefusals.dismiss(sessionId, id),
		restoreSession: async (sessionId) => {
			const sessions = ctx.get("sessions");
			if (!sessions || sessions.get(SessionId(sessionId))) return;
			const controller = ctx.get("sessionController");
			if (!controller) return;
			const result = await controller.resolveAgent(SessionId(sessionId));
			if ("error" in result) throw result.error;
		},
		settingsNamespace: () => settingsNamespace,
		logger
	});
	try {
		const first = slots.get(legacyAccountId) ?? [...slots.values()][0];
		ctx.effect(() => registerQoderRpc(ctx, handler, (listener) => first?.adapter.subscribeSessionTiers(listener) ?? (() => {}), (listener) => first?.catalog.subscribe(listener) ?? (() => {})), "qoder-worker: settings RPC routes");
	} catch (error) {
		logger?.error?.("[Qoder RPC] Failed to register the settings RPC routes", redactLogValue(error));
	}
	bindQoderSearch(ctx, {
		resolveTransport: () => {
			const slot = slots.get(legacyAccountId) ?? [...slots.values()][0];
			if (slot === void 0) throw new QoderLlmError("Qoder account is not configured.", "MISSING_CREDENTIAL");
			return slot.runtime.transport;
		},
		getWebSearchMode: () => current().webSearchMode ?? "auto"
	});
}
//#endregion
export { PluginConfig as Config, QODER_SEARCH_PROVIDER_ID, QoderSearchProvider, apply, inject, name };
