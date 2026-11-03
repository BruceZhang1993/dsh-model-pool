import assert from "node:assert/strict";
import test from "node:test";
import { STRATEGIES, STRATEGY_LABELS, order } from "../lib/strategies.js";
import { HealthRegistry } from "../lib/health.js";

/** Three candidates already in priority order. */
function candidates() {
	return [
		{ provider: "alpha", model: "m", name: "Alpha", priority: 0, weight: 1 },
		{ provider: "beta", model: "m", name: "Beta", priority: 1, weight: 1 },
		{ provider: "gamma", model: "m", name: "Gamma", priority: 2, weight: 1 },
	];
}

/** Deterministic pseudo-random generator for sampling assertions. */
function seededRandom(values) {
	let index = 0;
	return () => values[index++ % values.length];
}

test("STRATEGIES lists the six strategies in picker order", () => {
	assert.deepEqual(STRATEGIES, [
		"priority",
		"round-robin",
		"weighted-random",
		"least-used",
		"fastest",
		"cheapest",
	]);
});

test("STRATEGY_LABELS documents every strategy", () => {
	assert.deepEqual(Object.keys(STRATEGY_LABELS), STRATEGIES);
	for (const id of STRATEGIES) {
		assert.equal(STRATEGY_LABELS[id].id, id);
		assert.equal(typeof STRATEGY_LABELS[id].label, "string");
		assert.ok(STRATEGY_LABELS[id].label.length > 0);
		assert.equal(typeof STRATEGY_LABELS[id].description, "string");
		assert.ok(STRATEGY_LABELS[id].description.length > 0);
	}
});

test("priority keeps the given order", () => {
	const input = candidates();
	assert.deepEqual(order("priority", input, {}).map((route) => route.provider), ["alpha", "beta", "gamma"]);
	assert.deepEqual(order(undefined, input, {}).map((route) => route.provider), ["alpha", "beta", "gamma"]);
});

test("an unknown strategy falls back to priority order", () => {
	const input = candidates();
	assert.deepEqual(order("nonsense", input, {}).map((route) => route.provider), ["alpha", "beta", "gamma"]);
});

test("order never mutates or drops candidates", () => {
	const input = candidates();
	const copy = JSON.parse(JSON.stringify(input));
	for (const strategy of [...STRATEGIES, "unknown"]) {
		const result = order(strategy, input, {
			now: 1000,
			random: seededRandom([0.1, 0.5, 0.9]),
			roundRobin: { cursor: 0 },
		});
		assert.equal(result.length, input.length);
		assert.deepEqual([...result].sort((a, b) => a.provider.localeCompare(b.provider)), [...input].sort((a, b) => a.provider.localeCompare(b.provider)));
	}
	assert.deepEqual(input, copy);
});

test("order returns a new array even when nothing changes", () => {
	const input = candidates();
	const result = order("priority", input, {});
	assert.notEqual(result, input);
});

test("round-robin rotates from the cursor and advances it", () => {
	const state = { cursor: 0 };
	assert.deepEqual(order("round-robin", candidates(), { roundRobin: state }).map((r) => r.provider), ["alpha", "beta", "gamma"]);
	assert.equal(state.cursor, 1);
	assert.deepEqual(order("round-robin", candidates(), { roundRobin: state }).map((r) => r.provider), ["beta", "gamma", "alpha"]);
	assert.equal(state.cursor, 2);
	assert.deepEqual(order("round-robin", candidates(), { roundRobin: state }).map((r) => r.provider), ["gamma", "alpha", "beta"]);
	assert.equal(state.cursor, 3);
	assert.deepEqual(order("round-robin", candidates(), { roundRobin: state }).map((r) => r.provider), ["alpha", "beta", "gamma"]);
});

test("round-robin normalizes large and negative cursors", () => {
	assert.deepEqual(order("round-robin", candidates(), { roundRobin: { cursor: 7 } }).map((r) => r.provider), ["beta", "gamma", "alpha"]);
	assert.deepEqual(order("round-robin", candidates(), { roundRobin: { cursor: -1 } }).map((r) => r.provider), ["gamma", "alpha", "beta"]);
});

test("round-robin tolerates a missing cursor", () => {
	const state = {};
	assert.deepEqual(order("round-robin", candidates(), { roundRobin: state }).map((r) => r.provider), ["alpha", "beta", "gamma"]);
	assert.equal(state.cursor, 1);
});

test("weighted-random is deterministic under an injected random", () => {
	const input = candidates();
	const first = order("weighted-random", input, { random: () => 0 });
	const second = order("weighted-random", input, { random: () => 0 });
	assert.deepEqual(first.map((r) => r.provider), ["alpha", "beta", "gamma"]);
	assert.deepEqual(second.map((r) => r.provider), first.map((r) => r.provider));
});

test("weighted-random honours weights", () => {
	const input = [
		{ provider: "light", model: "m", priority: 0, weight: 1 },
		{ provider: "heavy", model: "m", priority: 1, weight: 9 },
	];
	// 0.5 * 10 = 5 falls inside the heavy route's [1, 10) slice.
	const result = order("weighted-random", input, { random: () => 0.5 });
	assert.deepEqual(result.map((r) => r.provider), ["heavy", "light"]);
	// 0.05 * 10 = 0.5 falls inside the light route's [0, 1) slice.
	const low = order("weighted-random", input, { random: () => 0.05 });
	assert.deepEqual(low.map((r) => r.provider), ["light", "heavy"]);
});

test("weighted-random uses ctx.weights over route weights", () => {
	const input = candidates();
	const ctx = { weights: { alpha: 0, beta: 0, gamma: 1 }, random: seededRandom([0.1, 0.2, 0.3]) };
	const result = order("weighted-random", input, ctx);
	assert.equal(result.length, 3);
	assert.deepEqual(new Set(result.map((r) => r.provider)), new Set(["alpha", "beta", "gamma"]));
});

test("weighted-random always consumes every zero-weight route after the weighted ones", () => {
	const input = [
		{ provider: "zero-a", model: "m", priority: 0, weight: 0 },
		{ provider: "only", model: "m", priority: 1, weight: 1 },
		{ provider: "zero-b", model: "m", priority: 2, weight: 0 },
	];
	assert.deepEqual(order("weighted-random", input, { random: () => 0.5 }).map((r) => r.provider), ["only", "zero-a", "zero-b"]);
});

test("weighted-random defaults every route weight to 1", () => {
	const input = candidates().map(({ weight, ...route }) => route);
	assert.equal(order("weighted-random", input, { random: () => 0.999 }).length, 3);
});

test("weighted-random never drops or duplicates candidates across samples", () => {
	const values = [0.05, 0.4, 0.75, 0.99];
	for (let offset = 0; offset < values.length; offset += 1) {
		const random = seededRandom([...values.slice(offset), ...values.slice(0, offset)]);
		const result = order("weighted-random", candidates(), { random });
		assert.equal(result.length, 3);
		assert.deepEqual(new Set(result.map((r) => r.provider)), new Set(["alpha", "beta", "gamma"]));
	}
});

test("least-used orders by recorded uses and keeps priority order on ties", () => {
	const health = new HealthRegistry();
	health.recordSuccess("alpha", "m", 10, 1);
	health.recordSuccess("beta", "m", 10, 2);
	health.recordSuccess("gamma", "m", 10, 3);
	health.recordSuccess("gamma", "m", 10, 4);
	// alpha and beta tie at one use, so priority order decides; gamma has two.
	assert.deepEqual(order("least-used", candidates(), { now: 10, health }).map((r) => r.provider), ["alpha", "beta", "gamma"]);
	health.recordSuccess("alpha", "m", 10, 5);
	health.recordSuccess("alpha", "m", 10, 6);
	assert.deepEqual(order("least-used", candidates(), { now: 10, health }).map((r) => r.provider), ["beta", "gamma", "alpha"]);
});

test("least-used reads ctx.stats before health", () => {
	const stats = new Map([
		["gamma\u0000m", { uses: 1 }],
		["alpha\u0000m", { uses: 9 }],
		["beta\u0000m", { uses: 5 }],
	]);
	const result = order("least-used", candidates(), { stats });
	assert.deepEqual(result.map((r) => r.provider), ["gamma", "beta", "alpha"]);
});

test("fastest sorts by EWMA latency and puts unsampled routes last", () => {
	const health = new HealthRegistry();
	health.recordSuccess("gamma", "m", 300, 1);
	health.recordSuccess("alpha", "m", 100, 1);
	const result = order("fastest", candidates(), { now: 10, health });
	assert.deepEqual(result.map((r) => r.provider), ["alpha", "gamma", "beta"]);
});

test("fastest keeps priority order when no route has a sample", () => {
	const health = new HealthRegistry();
	assert.deepEqual(order("fastest", candidates(), { now: 10, health }).map((r) => r.provider), ["alpha", "beta", "gamma"]);
	assert.deepEqual(order("fastest", candidates(), {}).map((r) => r.provider), ["alpha", "beta", "gamma"]);
});

test("fastest is stable for equal latencies", () => {
	const health = new HealthRegistry();
	for (const provider of ["alpha", "beta", "gamma"]) health.recordSuccess(provider, "m", 50, 1);
	assert.deepEqual(order("fastest", candidates(), { health }).map((r) => r.provider), ["alpha", "beta", "gamma"]);
});

test("cheapest sorts by cost hint then priority", () => {
	const input = [
		{ provider: "alpha", model: "m", priority: 0, cost: 3 },
		{ provider: "beta", model: "m", priority: 1 },
		{ provider: "gamma", model: "m", priority: 2, cost: 1 },
	];
	assert.deepEqual(order("cheapest", input, {}).map((r) => r.provider), ["beta", "gamma", "alpha"]);
});

test("cheapest lets ctx.costs override route hints", () => {
	const costs = { alpha: 9, beta: 5, gamma: 0 };
	assert.deepEqual(order("cheapest", candidates(), { costs }).map((r) => r.provider), ["gamma", "beta", "alpha"]);
	// A route without a hint and without an override costs 0, so it ties first.
	assert.deepEqual(order("cheapest", candidates(), { costs: { alpha: 9 } }).map((r) => r.provider), ["beta", "gamma", "alpha"]);
});

test("every strategy handles empty and single-candidate lists", () => {
	for (const strategy of STRATEGIES) {
		assert.deepEqual(order(strategy, [], {}), []);
		assert.deepEqual(order(strategy, [{ provider: "only", model: "m" }], {}).map((r) => r.provider), ["only"]);
	}
});
