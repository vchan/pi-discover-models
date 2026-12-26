/**
 * Fills pi provider catalogs from the routers behind them. A provider in
 * `models.json` opts in with `"routerDiscovery": true`, and its models and
 * token limits then come from `GET {baseUrl}/models` instead of static
 * `models` entries that go stale.
 *
 * `models.json` keeps everything else for an opted-in provider: `baseUrl`,
 * `apiKey`, provider-level `compat`, and per-model `modelOverrides`. Every
 * model registered here is text input only, non-reasoning, at zero cost, and
 * `modelOverrides` sets each of those independently: `reasoning: true` with a
 * `thinkingLevelMap` naming the thinking values the router accepts, `input`
 * where the model accepts more than text, `cost` where it is not free.
 *
 * A provider with an empty stored catalog cannot be selected by `--model`: pi
 * resolves that flag against the stored catalog, before any network refresh.
 * Interactive and RPC startup, and opening `/model`, request a background
 * refresh of the configured providers under a 15 s deadline. Initial model
 * selection instead refreshes the providers carrying the startup hook, in
 * turn, under one shared 5 s deadline, and only while it has not found a
 * stored model: `pi -p` and `--mode json` reach it when the resumed or saved
 * default model is not in the stored catalog. `pi --list-models` reads the
 * stored catalog without refreshing, and `pi update --models` does not load
 * extensions.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	createProvider,
	envApiKeyAuth,
	openAICompletionsApi,
	type Model,
	type RefreshModelsContext,
} from "@earendil-works/pi-ai/compat";
import { getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const LIST_TIMEOUT_MS = 10_000;
/**
 * Alias metadata is optional, and this caps how long the model list waits for
 * it: a stalled `/model/info` holds publication for up to this long. pi's
 * initial model selection refreshes the providers it needs one after another
 * under a single 5 s signal, so a provider refreshed later has less of that
 * budget; when the signal expires first, pi publishes nothing for the refresh.
 */
const INFO_TIMEOUT_MS = 4_000;

/**
 * Where a router may report each limit, as flattened field paths; the first
 * positive integer wins. This extension reads `max_tokens` as an output limit.
 */
const CONTEXT_FIELDS = [
	"max_input_tokens",
	"top_provider.context_length",
	"context_length",
	"context_window",
	"max_model_len",
	"max_context_length",
];
const OUTPUT_FIELDS = [
	"max_output_tokens",
	"top_provider.max_completion_tokens",
	"max_completion_tokens",
	"max_tokens",
];

interface AdvertisedModel {
	id: string;
	contextWindow: number;
	maxTokens: number;
}

interface Deployment {
	/** `litellm_params` as the router sent it, compared for equality with the other name's. */
	params: unknown;
	/** `gpt-4o` in `openai/gpt-4o`; absent when the router left it out. */
	canonical: string | undefined;
}

/** Same normalization pi applies to `models.json`: a leading BOM, `//` line comments, trailing commas. */
function stripJsonDialect(input: string): string {
	const text = input.startsWith("\uFEFF") ? input.slice(1) : input;
	return text
		.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (m) => (m[0] === '"' ? m : ""))
		.replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (m, tail) => tail ?? (m[0] === '"' ? m : ""));
}

/**
 * Ids marked for discovery, minus the ones pi already builds providers for
 * (built-in ids, the bundled `llama.cpp`, `oauth: "radius"`) and blank ids,
 * which pi rejects at registration. An unreadable or malformed file yields
 * none: pi reports that failure itself as a warning, while a throw from an
 * extension factory makes pi exit.
 */
function discoveryProviderIds(): string[] {
	const builtins = new Set<string>([...getBuiltinProviders(), "llama.cpp"]);
	try {
		const text = readFileSync(join(getAgentDir(), "models.json"), "utf-8");
		const parsed = JSON.parse(stripJsonDialect(text)) as { providers?: Record<string, unknown> } | null;
		return Object.entries(parsed?.providers ?? {})
			.filter(([id, entry]) => {
				if (id.trim() === "") return false;
				const record = entry as { routerDiscovery?: unknown; oauth?: unknown } | null;
				return record?.routerDiscovery === true && record.oauth !== "radius" && !builtins.has(id);
			})
			.map(([id]) => id);
	} catch {
		return [];
	}
}

async function getJson(url: string, key: string, signal: AbortSignal, timeoutMs: number): Promise<unknown> {
	const response = await fetch(url, {
		headers: { Accept: "application/json", Authorization: `Bearer ${key}` },
		signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
	});
	if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
	return response.json();
}

function rowsOf(payload: unknown): unknown[] {
	const data = (payload as { data?: unknown } | null)?.data;
	return Array.isArray(data) ? data : [];
}

function fieldAt(record: Record<string, unknown>, path: string): unknown {
	let value: unknown = record;
	for (const key of path.split(".")) {
		if (!value || typeof value !== "object") return undefined;
		value = (value as Record<string, unknown>)[key];
	}
	return value;
}

function limitOf(record: Record<string, unknown>, fields: readonly string[]): number | undefined {
	for (const name of fields) {
		const value = fieldAt(record, name);
		if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
	}
	return undefined;
}

/**
 * A repeated id keeps its last complete row, never an earlier one, which is
 * how pi merges the list itself. An incomplete row never becomes a model.
 */
function toAdvertisedModels(payload: unknown): Map<string, AdvertisedModel> {
	const models = new Map<string, AdvertisedModel>();
	for (const entry of rowsOf(payload)) {
		const record = entry as Record<string, unknown> | null;
		const id = record?.id;
		if (!record || typeof id !== "string" || id.trim() === "") continue;
		const contextWindow = limitOf(record, CONTEXT_FIELDS);
		const maxTokens = limitOf(record, OUTPUT_FIELDS);
		if (contextWindow === undefined || maxTokens === undefined) continue;
		models.set(id, { id, contextWindow, maxTokens });
	}
	return models;
}

/**
 * Every row named in `/model/info` counts, so a name with a second row the
 * extension cannot read still counts as having several deployments. A payload
 * without rows yields an empty map, which keeps every advertised name.
 */
function toDeployments(payload: unknown): Map<string, Deployment[]> {
	const byName = new Map<string, Deployment[]>();
	for (const entry of rowsOf(payload)) {
		const record = entry as Record<string, unknown> | null;
		const name = record?.model_name;
		if (typeof name !== "string" || name === "") continue;
		const params = record?.litellm_params;
		const upstream = (params as Record<string, unknown> | undefined)?.model;
		const list = byName.get(name) ?? [];
		list.push({
			params,
			canonical: typeof upstream === "string" ? upstream.slice(upstream.lastIndexOf("/") + 1) : undefined,
		});
		byName.set(name, list);
	}
	return byName;
}

/**
 * Drop names that only re-advertise another advertised name. A name survives
 * unless `/model/info` shows exactly one deployment for it and one for the
 * upstream model's own name, both deployments carry equal `litellm_params`,
 * and `/models` advertises both names with equal limits. Without `/model/info`
 * no further name is dropped.
 */
function dropAliases(advertised: Map<string, AdvertisedModel>, deployments: Map<string, Deployment[]>): AdvertisedModel[] {
	const single = (name: string): Deployment | undefined => {
		const list = deployments.get(name);
		return list?.length === 1 ? list[0] : undefined;
	};
	try {
		return [...advertised.values()].filter((model) => {
			const own = single(model.id);
			if (!own?.canonical) return true;
			if (own.canonical === model.id) return true;
			const target = single(own.canonical);
			const targetLimits = advertised.get(own.canonical);
			if (!target || !targetLimits || !isDeepStrictEqual(target.params, own.params)) return true;
			return targetLimits.contextWindow !== model.contextWindow || targetLimits.maxTokens !== model.maxTokens;
		});
	} catch {
		// Last-resort guard: a comparison failure, such as a stack overflow on deeply nested
		// `litellm_params`, must not cost the model list.
		return [...advertised.values()];
	}
}

async function discoverModels(
	providerId: string,
	context: RefreshModelsContext,
): Promise<readonly Model<"openai-completions">[]> {
	const baseUrl = context.baseUrl?.replace(/\/+$/, "");
	const credential = context.credential;
	if (!baseUrl || credential?.type !== "api_key" || !credential.key) {
		throw new Error(`Provider "${providerId}" needs a baseUrl and an API key to list models`);
	}
	const key = credential.key;
	// Both requests start together. Pi's initial model selection runs its refreshes in turn under
	// one 5 s signal, and pi's catalog refresh publishes the fetched list only if that signal has
	// not aborted by then.
	const deployments = getJson(`${baseUrl}/model/info`, key, context.signal, INFO_TIMEOUT_MS)
		.then(toDeployments)
		.catch((): Map<string, Deployment[]> => new Map());
	const advertised = toAdvertisedModels(await getJson(`${baseUrl}/models`, key, context.signal, LIST_TIMEOUT_MS));
	if (advertised.size === 0) {
		// A throw keeps the previous catalog; an empty list would erase it.
		throw new Error(`${baseUrl}/models returned no usable model for "${providerId}"`);
	}
	const models = dropAliases(advertised, await deployments);
	return models.map((model) => ({
		id: model.id,
		name: model.id,
		provider: providerId,
		api: "openai-completions",
		baseUrl,
		input: ["text"],
		reasoning: false,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
	}));
}

export default function routerModels(pi: ExtensionAPI): void {
	for (const providerId of discoveryProviderIds()) {
		pi.registerProvider(
			createProvider({
				id: providerId,
				auth: { apiKey: envApiKeyAuth(`${providerId} API key`, []) },
				api: { "openai-completions": openAICompletionsApi() },
				models: [],
				// Defined so pi asks this provider to refresh when startup cannot find the saved default
				// model: findInitialModel only does that for providers carrying this hook. It recommends
				// no model, so it never nominates one in place of the configured default.
				getDefaultModelId: () => undefined,
				fetchModels: (context) => discoverModels(providerId, context),
			}),
		);
	}
}
