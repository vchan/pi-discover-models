// Behaviour tests for extensions/discover-models.ts.
// Run with: npm test   (needs Node >= 22.19 for direct TypeScript imports)
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import discoverModels from "../extensions/discover-models.ts";

const BASE_URL = "http://router.test/v1";
const marked = (extra = {}) => ({ baseUrl: BASE_URL, apiKey: "k", routerDiscovery: true, ...extra });
const listed = (id, input = 200, output = 20) => ({ id, max_input_tokens: input, max_output_tokens: output });
/** A deployment whose upstream is the model `main`, so `main` is the canonical name of every other row. */
const deployed = (name, base = "a") => ({
	model_name: name,
	litellm_params: { model: "openai/main", api_base: base },
});
const tuplesOf = (models) => models.map((m) => [m.id, m.contextWindow, m.maxTokens]);

/** Writes models.json in a temp agent dir and points pi's getAgentDir() at it for this test. */
function writeAgentDir(t, content) {
	const dir = mkdtempSync(join(tmpdir(), "pi-discover-models-"));
	if (content !== undefined) {
		writeFileSync(join(dir, "models.json"), typeof content === "string" ? content : JSON.stringify({ providers: content }));
	}
	const before = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	t.after(() => {
		if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = before;
		rmSync(dir, { recursive: true, force: true });
	});
}

/** Stubs the router. Without `info`, `/model/info` answers HTTP 500. */
function setup(t, models, info, providers = { alpha: marked() }) {
	writeAgentDir(t, providers);
	const requests = [];
	t.mock.method(globalThis, "fetch", async (url, init = {}) => {
		const request = new Request(url, init);
		requests.push({ url: request.url, authorization: request.headers.get("authorization") });
		if (!request.url.endsWith("/model/info")) return Response.json({ data: models });
		return info ? Response.json({ data: info }) : new Response(null, { status: 500 });
	});
	const registered = new Map();
	discoverModels({ registerProvider: (provider) => registered.set(provider.id, provider) });
	const persisted = [];
	const refreshAs = (id, baseUrl = BASE_URL) => (stored) =>
		registered.get(id).refreshModels({
			baseUrl,
			credential: { type: "api_key", key: "k" },
			stored,
			allowNetwork: true,
			signal: new AbortController().signal,
			publish: async ({ persist, update }) => {
				if (persist !== undefined) persisted.push(persist);
				update?.();
				return true;
			},
		});
	const modelsOf = (id = "alpha") => registered.get(id).getModels();
	return {
		registered,
		persisted,
		refresh: refreshAs("alpha"),
		refreshAs,
		modelsOf,
		ids: (id) => modelsOf(id).map((m) => m.id),
		tuples: (id) => tuplesOf(modelsOf(id)),
		requests,
	};
}

test("maps every accepted limit field, first field wins, unusable rows are skipped", async (t) => {
	const { refresh, tuples, requests, modelsOf } = setup(
		t,
		[
			{
				id: "r1",
				max_input_tokens: 101,
				top_provider: { context_length: 102, max_completion_tokens: 12 },
				context_length: 103,
				context_window: 104,
				max_model_len: 105,
				max_context_length: 106,
				max_output_tokens: 11,
				max_completion_tokens: 13,
				max_tokens: 14,
			},
			{
				id: "r2",
				top_provider: { context_length: 102, max_completion_tokens: 12 },
				context_length: 103,
				context_window: 104,
				max_model_len: 105,
				max_context_length: 106,
				max_completion_tokens: 13,
				max_tokens: 14,
			},
			{ id: "r3", context_length: 103, context_window: 104, max_model_len: 105, max_context_length: 106, max_completion_tokens: 13, max_tokens: 14 },
			{ id: "r4", context_window: 104, max_model_len: 105, max_context_length: 106, max_tokens: 14 },
			{ id: "r5", max_model_len: 105, max_context_length: 106, max_tokens: 14 },
			{ id: "r6", max_context_length: 106, max_tokens: 14 },
			{
				id: "falls-through",
				max_input_tokens: 0,
				top_provider: { context_length: null, max_completion_tokens: null },
				context_length: 103,
				max_output_tokens: null,
				max_tokens: 14,
			},
			{ id: "no-output", max_input_tokens: 200 },
			{ id: "no-input", max_output_tokens: 20 },
			{ id: "zero", max_input_tokens: 0, max_output_tokens: 20 },
			{ id: "fraction", max_input_tokens: 200.5, max_output_tokens: 20 },
			{ id: "string", max_input_tokens: "200", max_output_tokens: 20 },
			listed(" "),
		],
		[],
	);
	await refresh();
	assert.deepEqual(tuples(), [
		["r1", 101, 11],
		["r2", 102, 12],
		["r3", 103, 13],
		["r4", 104, 14],
		["r5", 105, 14],
		["r6", 106, 14],
		["falls-through", 103, 14],
	]);
	assert.equal(modelsOf()[0].baseUrl, BASE_URL);
	assert.deepEqual(
		requests.map((r) => r.url).sort(),
		[`${BASE_URL}/model/info`, `${BASE_URL}/models`],
	);
	assert.deepEqual([...new Set(requests.map((r) => r.authorization))], ["Bearer k"]);
});

test("strips a trailing slash from the configured baseUrl", async (t) => {
	const { refreshAs, ids, modelsOf, requests } = setup(t, [listed("m")], []);
	await refreshAs("alpha", `${BASE_URL}/`)();
	assert.deepEqual(ids(), ["m"]);
	assert.equal(modelsOf()[0].baseUrl, BASE_URL);
	assert.deepEqual(
		requests.map((r) => r.url).sort(),
		[`${BASE_URL}/model/info`, `${BASE_URL}/models`],
	);
});

test("keeps the stored catalog when no listed model is usable", async (t) => {
	const { persisted, refresh, ids } = setup(t, [{ id: "m" }], []);
	await assert.rejects(refresh({ models: [{ id: "old", provider: "alpha" }] }));
	assert.deepEqual(persisted, []);
	assert.deepEqual(ids(), ["old"]);
});

test("registers only providers whose entry opts in", (t) => {
	const { registered } = setup(t, [], [], {
		alpha: marked(),
		unmarked: { baseUrl: BASE_URL, apiKey: "k" },
		falsey: { ...marked(), routerDiscovery: false },
		text: { ...marked(), routerDiscovery: "true" },
		"": marked(),
		" ": marked(),
	});
	assert.deepEqual([...registered.keys()], ["alpha"]);
	assert.equal(typeof registered.get("alpha").getDefaultModelId, "function");
});

test("registers nothing when models.json is missing", (t) => {
	writeAgentDir(t);
	discoverModels({ registerProvider: () => assert.fail("registered a provider") });
});

test("registers nothing when models.json is malformed", (t) => {
	writeAgentDir(t, '{ "providers": {');
	discoverModels({ registerProvider: () => assert.fail("registered a provider") });
});

test("never registers a built-in provider or an oauth radius entry", (t) => {
	const { registered } = setup(t, [], [], {
		anthropic: marked(),
		"llama.cpp": marked(),
		"my-radius": marked({ oauth: "radius" }),
		alpha: marked(),
	});
	assert.deepEqual([...registered.keys()], ["alpha"]);
});

test("reads a models.json in pi's dialect", (t) => {
	const { registered } = setup(t, [], [], [
		`\uFEFF{`,
		`\t// a comment with "quotes" and a trailing /`,
		`\t"providers": {`,
		`\t\t"alpha": { "baseUrl": "https://router.test/v1", "apiKey": "https://example.test/key", "routerDiscovery": true, },`,
		`\t},`,
		`}`,
	].join("\n"));
	assert.deepEqual([...registered.keys()], ["alpha"]);
});

test("refreshes a second opted-in provider under its own name", async (t) => {
	const { refreshAs, ids, modelsOf } = setup(t, [listed("m")], [], { alpha: marked("alpha"), beta: marked("beta") });
	await refreshAs("beta")();
	assert.deepEqual(ids("beta"), ["m"]);
	assert.equal(modelsOf("beta")[0].provider, "beta");
	assert.deepEqual(ids("alpha"), []);
});

test("a repeated id keeps its last advertised row when it survives", async (t) => {
	const { persisted, refresh, tuples } = setup(
		t,
		[listed("main", 8192, 20), listed("main", 100, 20), listed("alias", 200, 20)],
		[deployed("main"), deployed("alias")],
	);
	await refresh();
	assert.deepEqual(tuples(), [["main", 100, 20], ["alias", 200, 20]]);
	assert.deepEqual(tuplesOf(persisted[0].models), [["main", 100, 20], ["alias", 200, 20]]);
});

test("a repeated id is removed by its last row's limits", async (t) => {
	const { persisted, refresh } = setup(
		t,
		[listed("main", 4096, 20), listed("alias", 8192, 20), listed("main", 200, 20), listed("alias", 200, 20)],
		[deployed("main"), deployed("alias")],
	);
	await refresh();
	assert.deepEqual(tuplesOf(persisted[0].models), [["main", 200, 20]]);
});

const both = [listed("main"), listed("alias")];
for (const [title, models, info, kept] of [
	["drops a second name for one deployment", both, [deployed("main"), deployed("alias")], ["main"]],
	["keeps a name with its own route", both, [deployed("main"), deployed("alias", "b")], ["main", "alias"]],
	["keeps a name with two deployments", both, [deployed("main"), deployed("main"), deployed("alias")], ["main", "alias"]],
	[
		"keeps a name whose second deployment is unreadable",
		both,
		[deployed("main"), deployed("alias"), { model_name: "alias", litellm_params: {} }],
		["main", "alias"],
	],
	["keeps a name with its own limits", [listed("main"), listed("alias", 200, 10)], [deployed("main"), deployed("alias")], ["main", "alias"]],
	["keeps every name when /model/info fails", both, undefined, ["main", "alias"]],
]) {
	test(title, async (t) => {
		const { refresh, ids } = setup(t, models, info);
		await refresh();
		assert.deepEqual(ids().sort(), [...kept].sort());
	});
}
