import assert from "node:assert/strict";
import test from "node:test";
import { buildPoolSnapshot, normalizeModelId } from "../lib/grouping.js";

/** Minimal effort list used by fixtures. */
const EFFORTS = [
	{ id: "low", name: "Low" },
	{ id: "high", name: "High" },
	{ id: "max", name: "Max" },
];

/** Registry fixture with the same model served by several providers. */
function providers() {
	return [
		{
			id: "deepseek-account",
			name: "DeepSeek Account",
			models: [
				{
					id: "deepseek-v4-pro",
					name: "DeepSeek V4 Pro",
					reasoning: { efforts: [EFFORTS[0], EFFORTS[1]], defaultEffort: "high" },
					contextWindow: 128_000,
				},
				{ id: "deepseek-v4-flash", name: "DeepSeek V4 Flash", contextWindow: 64_000 },
			],
		},
		{
			id: "workbuddy",
			name: "WorkBuddy",
			models: [
				{
					id: "DeepSeek-V4-Pro",
					name: "DeepSeek V4 Pro (WB)",
					reasoning: { efforts: [EFFORTS[1], EFFORTS[2]], defaultEffort: "high" },
					contextWindow: 256_000,
				},
				{ id: "gpt-5", name: "GPT-5", contextWindow: 400_000 },
			],
		},
	];
}

test("normalizeModelId strips vendor prefixes", () => {
	assert.equal(normalizeModelId("openai/gpt-5"), "gpt-5");
	assert.equal(normalizeModelId("anthropic/claude-sonnet-4.5"), "claude-sonnet-4.5");
	assert.equal(normalizeModelId("model/x/y"), "y");
});

test("normalizeModelId lower-cases and collapses separators", () => {
	assert.equal(normalizeModelId("GPT-5"), "gpt-5");
	assert.equal(normalizeModelId("Qwen__2.5..Max"), "qwen-2.5-max");
	assert.equal(normalizeModelId("a---b___c"), "a-b-c");
	assert.equal(normalizeModelId("  spaced  "), "spaced");
});

test("normalizeModelId keeps version dots", () => {
	assert.equal(normalizeModelId("deepseek-v4.1-flash"), "deepseek-v4.1-flash");
	assert.equal(normalizeModelId("claude-3.5-sonnet"), "claude-3.5-sonnet");
	assert.equal(normalizeModelId("gpt-5."), "gpt-5");
});

test("normalizeModelId strips a trailing -latest", () => {
	assert.equal(normalizeModelId("gpt-5-latest"), "gpt-5");
	assert.equal(normalizeModelId("GPT-5_LATEST"), "gpt-5");
	assert.equal(normalizeModelId("latest-model"), "latest-model");
});

test("normalizeModelId tolerates empty and non-string input", () => {
	assert.equal(normalizeModelId(""), "");
	assert.equal(normalizeModelId(undefined), "");
	assert.equal(normalizeModelId(null), "");
	assert.equal(normalizeModelId(42), "");
});

test("buildPoolSnapshot groups providers' models by normalized id", () => {
	const snapshot = buildPoolSnapshot({ providers: providers() });
	assert.deepEqual(snapshot.models.map((model) => model.id), ["deepseek-v4-flash", "deepseek-v4-pro", "gpt-5"]);
	const pro = snapshot.models.find((model) => model.id === "deepseek-v4-pro");
	assert.equal(pro.name, "DeepSeek V4 Pro");
	assert.equal(pro.description, "2 providers");
	assert.deepEqual(pro.routes.map((route) => route.provider), ["deepseek-account", "workbuddy"]);
	assert.deepEqual(pro.routes.map((route) => route.model), ["deepseek-v4-pro", "DeepSeek-V4-Pro"]);
	assert.equal(pro.contextWindow, 128_000);
	assert.deepEqual(pro.reasoning.efforts.map((effort) => effort.id), ["low", "high", "max"]);
	assert.equal(pro.reasoning.defaultEffort, "high");
});

test("buildPoolSnapshot sorts models by name then id", () => {
	const snapshot = buildPoolSnapshot({
		providers: [
			{
				id: "p",
				models: [
					{ id: "z", name: "Same" },
					{ id: "a", name: "Same" },
					{ id: "m", name: "Alpha" },
				],
			},
		],
	});
	assert.deepEqual(snapshot.models.map((model) => model.id), ["m", "a", "z"]);
});

test("buildPoolSnapshot reports one provider per route in the description", () => {
	const snapshot = buildPoolSnapshot({ providers: [{ id: "solo", models: [{ id: "only", name: "Only" }] }] });
	assert.equal(snapshot.models[0].description, "1 provider");
	assert.equal(snapshot.models[0].contextWindow, undefined);
	assert.equal(snapshot.models[0].reasoning, undefined);
});

test("provider priority follows providerOrder, then registration order", () => {
	const snapshot = buildPoolSnapshot({
		providers: providers(),
		providerOrder: ["workbuddy"],
	});
	const pro = snapshot.models.find((model) => model.id === "deepseek-v4-pro");
	assert.deepEqual(pro.routes.map((route) => route.provider), ["workbuddy", "deepseek-account"]);
	assert.deepEqual(pro.routes.map((route) => route.priority), [0, 1000]);
	assert.equal(pro.name, "DeepSeek V4 Pro (WB)");
});

test("providerOrder entries that match no provider are harmless", () => {
	const snapshot = buildPoolSnapshot({ providers: providers(), providerOrder: ["ghost", "workbuddy"] });
	const pro = snapshot.models.find((model) => model.id === "deepseek-v4-pro");
	assert.deepEqual(pro.routes.map((route) => route.priority), [1, 1000]);
});

test("include is an allowlist by provider id", () => {
	const snapshot = buildPoolSnapshot({ providers: providers(), include: ["workbuddy"] });
	assert.deepEqual(snapshot.models.map((model) => model.id), ["deepseek-v4-pro", "gpt-5"]);
	assert.deepEqual(snapshot.models[0].routes.map((route) => route.provider), ["workbuddy"]);
});

test("exclude removes providers after the allowlist", () => {
	const snapshot = buildPoolSnapshot({ providers: providers(), exclude: ["deepseek-account"] });
	assert.deepEqual(snapshot.models.map((model) => model.id), ["deepseek-v4-pro", "gpt-5"]);
	const both = buildPoolSnapshot({ providers: providers(), include: ["workbuddy"], exclude: ["workbuddy"] });
	assert.deepEqual(both.models, []);
});

test("excludeModels matches an exact concrete id", () => {
	const snapshot = buildPoolSnapshot({ providers: providers(), excludeModels: ["gpt-5"] });
	assert.deepEqual(snapshot.models.map((model) => model.id), ["deepseek-v4-flash", "deepseek-v4-pro"]);
});

test("excludeModels matches a case-insensitive substring of the normalized id", () => {
	const snapshot = buildPoolSnapshot({ providers: providers(), excludeModels: ["FLASH"] });
	assert.deepEqual(snapshot.models.map((model) => model.id), ["deepseek-v4-pro", "gpt-5"]);
});

test("excludeModels drops a pool only when every route is excluded", () => {
	const snapshot = buildPoolSnapshot({ providers: providers(), excludeModels: ["deepseek-v4-pro", "gpt-5"] });
	assert.deepEqual(snapshot.models.map((model) => model.id), ["deepseek-v4-flash"]);
});

test("the pool never contains the pool provider itself", () => {
	const snapshot = buildPoolSnapshot({
		providers: [
			{ id: "model-pool", models: [{ id: "self", name: "Self" }] },
			{ id: "real", models: [{ id: "real-model", name: "Real" }] },
		],
		providerId: "model-pool",
	});
	assert.deepEqual(snapshot.models.map((model) => model.id), ["real-model"]);
});

test("reasoning union keeps the first occurrence and ranks the result", () => {
	const snapshot = buildPoolSnapshot({
		providers: [
			{ id: "a", models: [{ id: "m", name: "M", reasoning: { efforts: [{ id: "max", name: "Max A" }, { id: "low", name: "Low A" }] } }] },
			{ id: "b", models: [{ id: "m", name: "M", reasoning: { efforts: [{ id: "low", name: "Low B" }, { id: "medium", name: "Medium B" }] } }] },
		],
	});
	assert.deepEqual(snapshot.models[0].reasoning.efforts.map((effort) => effort.id), ["low", "medium", "max"]);
	assert.equal(snapshot.models[0].reasoning.efforts[0].name, "Low A");
});

test("defaultEffort is the shared default, ties broken by highest rank", () => {
	const snapshot = buildPoolSnapshot({
		providers: [
			{ id: "a", models: [{ id: "m", name: "M", reasoning: { efforts: [{ id: "low" }, { id: "high" }], defaultEffort: "low" } }] },
			{ id: "b", models: [{ id: "m", name: "M", reasoning: { efforts: [{ id: "low" }, { id: "high" }], defaultEffort: "high" } }] },
			{ id: "c", models: [{ id: "m", name: "M", reasoning: { efforts: [{ id: "low" }, { id: "high" }], defaultEffort: "high" } }] },
		],
	});
	assert.equal(snapshot.models[0].reasoning.defaultEffort, "high");
});

test("defaultEffort is omitted when no candidate declares one", () => {
	const snapshot = buildPoolSnapshot({
		providers: [
			{ id: "a", models: [{ id: "m", name: "M", reasoning: { efforts: [{ id: "low" }] } }] },
			{ id: "b", models: [{ id: "m", name: "M", reasoning: { efforts: [{ id: "high" }] } }] },
		],
	});
	assert.equal(snapshot.models[0].reasoning.defaultEffort, undefined);
	assert.deepEqual(snapshot.models[0].reasoning.efforts.map((effort) => effort.id), ["low", "high"]);
});

test("contextWindow follows the preferred candidate, not the minimum", () => {
	const snapshot = buildPoolSnapshot({
		providers: [
			{ id: "a", models: [{ id: "m", name: "M", contextWindow: 200_000 }] },
			{ id: "b", models: [{ id: "m", name: "M", contextWindow: 32_000 }] },
			{ id: "c", models: [{ id: "m", name: "M" }] },
		],
	});
	// Priority order puts "a" first, so the pool advertises its real 200K window.
	// The old minimum made a 1M-token route compact at a 200K sibling's threshold.
	assert.equal(snapshot.models[0].contextWindow, 200_000);
});

test("contextWindow follows providerOrder", () => {
	const snapshot = buildPoolSnapshot({
		providers: [
			{ id: "a", models: [{ id: "m", name: "M", contextWindow: 200_000 }] },
			{ id: "b", models: [{ id: "m", name: "M", contextWindow: 1_000_000 }] },
		],
		providerOrder: ["b"],
	});
	assert.equal(snapshot.models[0].contextWindow, 1_000_000);
});

test("contextWindow skips a preferred candidate that declares none", () => {
	const snapshot = buildPoolSnapshot({
		providers: [
			{ id: "a", models: [{ id: "m", name: "M" }] },
			{ id: "b", models: [{ id: "m", name: "M", contextWindow: 128_000 }] },
		],
	});
	assert.equal(snapshot.models[0].contextWindow, 128_000);
});

test("defaultMaxTokens follows the preferred candidate and stays per route", () => {
	const snapshot = buildPoolSnapshot({
		providers: [
			{ id: "a", models: [{ id: "m", name: "M", defaultMaxTokens: 128_000 }] },
			{ id: "b", models: [{ id: "m", name: "M", defaultMaxTokens: 256_000 }] },
		],
	});
	const pool = snapshot.models[0];
	// The Host reserves the pool's one value; the router caps each attempt at the
	// concrete route's own value.
	assert.equal(pool.defaultMaxTokens, 128_000);
	assert.deepEqual(pool.routes.map((route) => route.defaultMaxTokens), [128_000, 256_000]);
});

test("defaultMaxTokens skips a preferred candidate that declares none", () => {
	const snapshot = buildPoolSnapshot({
		providers: [
			{ id: "a", models: [{ id: "m", name: "M" }] },
			{ id: "b", models: [{ id: "m", name: "M", defaultMaxTokens: 256_000 }] },
		],
	});
	assert.equal(snapshot.models[0].defaultMaxTokens, 256_000);
	assert.equal(snapshot.models[0].routes[0].defaultMaxTokens, undefined);
});

test("manual groups collect routes by concrete or normalized id", () => {
	const snapshot = buildPoolSnapshot({
		providers: providers(),
		modelGroups: [{ name: "Fast & Pro", models: ["deepseek-v4-flash", "deepseek-v4-pro"] }],
	});
	const group = snapshot.models.find((model) => model.id === "Fast & Pro");
	assert.ok(group);
	assert.equal(group.name, "Fast & Pro");
	// Three routes, but the description counts distinct providers.
	assert.equal(group.description, "2 providers");
	assert.deepEqual(group.routes.map((route) => route.provider), ["deepseek-account", "deepseek-account", "workbuddy"]);
});

test("manual group ids are not normalized and may repeat natural pools", () => {
	// merge: false keeps the natural pools, which is the only way a group id may
	// legitimately coexist with a natural pool of the same id.
	const snapshot = buildPoolSnapshot({
		providers: providers(),
		modelGroups: [{ id: "My_Group", name: "My_Group", models: ["deepseek-v4-pro"], merge: false }],
	});
	const ids = snapshot.models.map((model) => model.id);
	assert.ok(ids.includes("My_Group"));
	assert.ok(ids.includes("deepseek-v4-pro"));
	assert.equal(snapshot.models.filter((model) => model.id === "My_Group").length, 1);
});

test("a merged group replaces the natural pool with the same id", () => {
	const snapshot = buildPoolSnapshot({
		providers: providers(),
		modelGroups: [{ id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", models: ["deepseek-v4-pro"], merge: true }],
	});
	const matches = snapshot.models.filter((model) => model.id === "deepseek-v4-pro");
	assert.equal(matches.length, 1, "one row, not two");
	assert.equal(matches[0].name, "DeepSeek V4 Pro", "the group's display name wins");
	assert.ok(!snapshot.models.some((model) => model.id === "deepseek-v4-pro-2"), "no suffixed sibling");
});

test("manual group routes inherit provider priority", () => {
	const snapshot = buildPoolSnapshot({
		providers: providers(),
		providerOrder: ["workbuddy"],
		modelGroups: [{ name: "Pro", models: ["deepseek-v4-pro"] }],
	});
	const group = snapshot.models.find((model) => model.id === "Pro");
	assert.deepEqual(group.routes.map((route) => route.provider), ["workbuddy", "deepseek-account"]);
	assert.deepEqual(group.routes.map((route) => route.priority), [0, 1000]);
});

test("empty and unmatched manual groups are skipped", () => {
	const snapshot = buildPoolSnapshot({
		providers: providers(),
		modelGroups: [
			{ name: "Empty", models: [] },
			{ name: "Missing", models: ["does-not-exist"] },
			{ name: "", models: ["gpt-5"] },
		],
	});
	assert.deepEqual(snapshot.models.map((model) => model.id), ["deepseek-v4-flash", "deepseek-v4-pro", "gpt-5"]);
});

test("a manual group overrides a natural pool with the same id", () => {
	const snapshot = buildPoolSnapshot({
		providers: providers(),
		modelGroups: [{ name: "gpt-5", models: ["deepseek-v4-flash"] }],
	});
	const gpt = snapshot.models.filter((model) => model.id === "gpt-5");
	assert.equal(gpt.length, 1);
	assert.equal(gpt[0].description, "1 provider");
});

test("failures are passed through", () => {
	const failures = [{ provider: "broken", name: "Broken", message: "catalog read failed" }];
	assert.deepEqual(buildPoolSnapshot({ providers: [], failures }).failures, failures);
	assert.deepEqual(buildPoolSnapshot({ providers: [] }, failures).failures, failures);
	assert.deepEqual(buildPoolSnapshot({ providers: [] }, undefined, failures).failures, failures);
	assert.deepEqual(buildPoolSnapshot({ providers: [] }).failures, []);
});

test("empty and malformed input produce an empty snapshot", () => {
	assert.deepEqual(buildPoolSnapshot().models, []);
	assert.deepEqual(buildPoolSnapshot({}).models, []);
	assert.deepEqual(buildPoolSnapshot({ providers: null }).models, []);
	assert.deepEqual(
		buildPoolSnapshot({ providers: [null, 3, { id: "p" }, { id: "q", models: [null, { name: "no id" }] }] }).models,
		[],
	);
});

test("routes carry weight, name and optional description", () => {
	const snapshot = buildPoolSnapshot({
		providers: [{ id: "p", models: [{ id: "m", name: "Model", weight: 5, description: "fast" }] }],
	});
	const [route] = snapshot.models[0].routes;
	assert.equal(route.weight, 5);
	assert.equal(route.name, "Model");
	assert.equal(route.description, "fast");
	assert.equal(route.registrationIndex, undefined);
});

test("route weight defaults to 1 and clamps invalid values", () => {
	const snapshot = buildPoolSnapshot({
		providers: [{ id: "p", models: [{ id: "a", name: "A" }, { id: "b", name: "B", weight: 0 }] }],
	});
	assert.deepEqual(snapshot.models.map((model) => model.routes[0].weight), [1, 1]);
});

test("models without a name fall back to their id", () => {
	const snapshot = buildPoolSnapshot({ providers: [{ id: "p", models: [{ id: "bare" }] }] });
	assert.equal(snapshot.models[0].name, "bare");
	assert.equal(snapshot.models[0].routes[0].name, "bare");
});

test("the snapshot never mutates the registry input", () => {
	const input = { providers: providers() };
	const copy = JSON.parse(JSON.stringify(input));
	buildPoolSnapshot(input);
	assert.deepEqual(input, copy);
});

// ── manual groups: merging distinct provider ids of the same model ──────────

test("a merged group collapses different provider ids into one pool row", () => {
	const input = {
		providers: [
			{ id: "a", name: "A", models: [{ id: "model-x", name: "Model X" }] },
			{ id: "b", name: "B", models: [{ id: "model-x-flash", name: "Model X Flash" }] },
			{ id: "c", name: "C", models: [{ id: "vendor/model-x-free", name: "Model X Free" }] },
		],
		modelGroups: [{ id: "model-x", name: "Model X", models: ["model-x*"], merge: true }],
	};
	const { models } = buildPoolSnapshot(input);
	assert.equal(models.length, 1, "the three concrete ids become one pool");
	assert.equal(models[0].id, "model-x");
	assert.equal(models[0].name, "Model X");
	assert.deepEqual(
		models[0].routes.map((route) => `${route.provider}/${route.model}`),
		["a/model-x", "b/model-x-flash", "c/vendor/model-x-free"],
	);
});

test("a merged group removes the natural single-id pools it claims", () => {
	const input = {
		providers: [
			{ id: "a", name: "A", models: [{ id: "one", name: "One" }, { id: "two", name: "Two" }] },
			{ id: "b", name: "B", models: [{ id: "two-plus", name: "Two Plus" }] },
		],
		modelGroups: [{ id: "two", name: "Two", models: ["two*"], merge: true }],
	};
	const ids = buildPoolSnapshot(input).models.map((model) => model.id).sort();
	assert.deepEqual(ids, ["one", "two"], "only the merged row remains for the claimed ids");
});

test("an additive group leaves the natural pools in place", () => {
	const input = {
		providers: [
			{ id: "a", name: "A", models: [{ id: "one", name: "One" }] },
			{ id: "b", name: "B", models: [{ id: "two", name: "Two" }] },
		],
		modelGroups: [{ id: "both", name: "Both", models: ["one", "two"], merge: false }],
	};
	const ids = buildPoolSnapshot(input).models.map((model) => model.id).sort();
	assert.deepEqual(ids, ["both", "one", "two"]);
});

test("an additive group whose id collides with a natural pool gets a suffix", () => {
	const input = {
		providers: [{ id: "a", name: "A", models: [{ id: "one", name: "One" }] }],
		modelGroups: [{ id: "one", name: "Curated One", models: ["one"], merge: false }],
	};
	const ids = buildPoolSnapshot(input).models.map((model) => model.id).sort();
	assert.deepEqual(ids, ["one", "one-2"], "the natural pool keeps the bare id");
});

test("group selectors match the concrete id, the provider/model pair, and the normalized id", () => {
	const providers = [{ id: "prov", name: "P", models: [{ id: "vendor/Model_X-1.5", name: "MX" }] }];
	const byConcrete = buildPoolSnapshot({ providers, modelGroups: [{ name: "G1", models: ["vendor/Model_X-1.5"] }] });
	assert.equal(byConcrete.models.length, 1);
	assert.equal(byConcrete.models[0].id, "G1");

	const byPair = buildPoolSnapshot({ providers, modelGroups: [{ name: "G2", models: ["prov/vendor/Model_X-1.5"] }] });
	assert.equal(byPair.models.length, 1);

	const byNormalized = buildPoolSnapshot({ providers, modelGroups: [{ name: "G3", models: ["model-x-1.5"] }] });
	assert.equal(byNormalized.models.length, 1);
});

test("group selectors honour * and ? wildcards", () => {
	const providers = [
		{ id: "a", name: "A", models: [{ id: "alpha-1", name: "A1" }, { id: "alpha-2", name: "A2" }, { id: "beta-1", name: "B1" }] },
	];
	const { models } = buildPoolSnapshot({
		providers,
		modelGroups: [{ id: "alphas", name: "Alphas", models: ["alpha-?"] }],
	});
	assert.equal(models.length, 2, "both alpha rows merge, beta stays separate");
	const alpha = models.find((model) => model.id === "alphas");
	assert.equal(alpha.routes.length, 2);
});

test("a route is claimed by the first matching merged group only", () => {
	const providers = [{ id: "a", name: "A", models: [{ id: "shared", name: "Shared" }] }];
	const { models } = buildPoolSnapshot({
		providers,
		modelGroups: [
			{ id: "first", name: "First", models: ["shared"], merge: true },
			{ id: "second", name: "Second", models: ["shared"], merge: true },
		],
	});
	assert.deepEqual(models.map((model) => model.id), ["first"], "the later group has nothing left to claim");
});

test("a group with no matching routes is dropped", () => {
	const providers = [{ id: "a", name: "A", models: [{ id: "one", name: "One" }] }];
	const { models } = buildPoolSnapshot({
		providers,
		modelGroups: [{ id: "ghost", name: "Ghost", models: ["nope"] }],
	});
	assert.deepEqual(models.map((model) => model.id), ["one"]);
});

test("a merged group inherits the union of thinking depths and the preferred context", () => {
	const providers = [
		{ id: "a", name: "A", models: [{ id: "m-one", name: "M1", reasoning: { efforts: [{ id: "low", name: "Low" }] }, contextWindow: 128000 }] },
		{ id: "b", name: "B", models: [{ id: "m-two", name: "M2", reasoning: { efforts: [{ id: "high", name: "High" }], defaultEffort: "high" }, contextWindow: 64000 }] },
	];
	const { models } = buildPoolSnapshot({
		providers,
		modelGroups: [{ id: "m", name: "M", models: ["m-*"], merge: true }],
	});
	assert.equal(models.length, 1);
	assert.deepEqual(models[0].reasoning.efforts.map((effort) => effort.id), ["low", "high"]);
	// The group's first (priority-ordered) route declares 128K; it is the one the
	// router would start on, so it is the window the group advertises.
	assert.equal(models[0].contextWindow, 128000);
});

// ── providerOrder: manual priority ──────────────────────────────────────────

test("providerOrder sets the manual priority ranking", () => {
	const providers = [
		{ id: "a", name: "A", models: [{ id: "m", name: "M" }] },
		{ id: "b", name: "B", models: [{ id: "m", name: "M" }] },
		{ id: "c", name: "C", models: [{ id: "m", name: "M" }] },
	];
	const routes = buildPoolSnapshot({ providers, providerOrder: ["c", "a", "b"] }).models[0].routes;
	assert.deepEqual(routes.map((route) => route.provider), ["c", "a", "b"]);
	assert.deepEqual(routes.map((route) => route.priority), [0, 1, 2]);
});

test("providers missing from providerOrder follow it in registration order", () => {
	const providers = [
		{ id: "a", name: "A", models: [{ id: "m", name: "M" }] },
		{ id: "b", name: "B", models: [{ id: "m", name: "M" }] },
		{ id: "c", name: "C", models: [{ id: "m", name: "M" }] },
	];
	const routes = buildPoolSnapshot({ providers, providerOrder: ["b"] }).models[0].routes;
	assert.deepEqual(routes.map((route) => route.provider), ["b", "a", "c"]);
	assert.deepEqual(routes.map((route) => route.priority), [0, 1000, 1002]);
});

test("an empty providerOrder keeps registration order", () => {
	const providers = [
		{ id: "a", name: "A", models: [{ id: "m", name: "M" }] },
		{ id: "b", name: "B", models: [{ id: "m", name: "M" }] },
	];
	const routes = buildPoolSnapshot({ providers, providerOrder: [] }).models[0].routes;
	assert.deepEqual(routes.map((route) => route.provider), ["a", "b"]);
});

test("an unknown id in providerOrder is ignored without breaking the ranking", () => {
	const providers = [{ id: "a", name: "A", models: [{ id: "m", name: "M" }] }];
	const routes = buildPoolSnapshot({ providers, providerOrder: ["ghost", "a"] }).models[0].routes;
	assert.deepEqual(routes.map((route) => route.provider), ["a"]);
	assert.equal(routes[0].priority, 1, "the listed index is honoured even with a gap");
});

// ── provider display names ──────────────────────────────────────────────────

test("a route carries its provider's display name", () => {
	const providers = [{ id: "prov-a", name: "Provider A", models: [{ id: "m", name: "M" }] }];
	const route = buildPoolSnapshot({ providers }).models[0].routes[0];
	assert.equal(route.provider, "prov-a");
	assert.equal(route.providerName, "Provider A");
});

test("a provider without a name omits the field instead of inventing one", () => {
	const providers = [{ id: "prov-a", models: [{ id: "m", name: "M" }] }];
	const route = buildPoolSnapshot({ providers }).models[0].routes[0];
	assert.equal(route.providerName, undefined);
});

test("merging keeps a display name on every claimed route", () => {
	const providers = [
		{ id: "a", name: "Alpha", models: [{ id: "m-one", name: "M1" }] },
		{ id: "b", name: "Beta", models: [{ id: "m-two", name: "M2" }] },
	];
	const { models } = buildPoolSnapshot({ providers, modelGroups: [{ id: "m", name: "M", models: ["m-*"], merge: true }] });
	assert.deepEqual(models[0].routes.map((route) => route.providerName), ["Alpha", "Beta"]);
});
