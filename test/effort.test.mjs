import assert from "node:assert/strict";
import test from "node:test";
import { EFFORT_RANK, canonicalEffortId, isSupported, pickEffort, rankEfforts, rankOf, unionEfforts } from "../lib/effort.js";

test("EFFORT_RANK is the canonical ascending order", () => {
	assert.deepEqual(EFFORT_RANK, ["off", "minimal", "low", "medium", "high", "max", "xhigh"]);
});

test("rankOf returns ascending indexes and -1 for unknown", () => {
	assert.equal(rankOf("off"), 0);
	assert.equal(rankOf("medium"), 3);
	assert.equal(rankOf("xhigh"), 6);
	assert.equal(rankOf("HIGH"), 4);
	assert.equal(rankOf(" high "), 4);
	assert.equal(rankOf("turbo"), -1);
	assert.equal(rankOf(undefined), -1);
	assert.equal(rankOf(42), -1);
});

test("rankEfforts sorts by rank and keeps unknown ids last in first-seen order", () => {
	const input = [
		{ id: "high", name: "High" },
		{ id: "turbo", name: "Turbo" },
		{ id: "off", name: "Off" },
		{ id: "omega", name: "Omega" },
		{ id: "medium", name: "Medium" },
	];
	assert.deepEqual(
		rankEfforts(input).map((effort) => effort.id),
		["off", "medium", "high", "turbo", "omega"],
	);
	assert.deepEqual(input.map((effort) => effort.id), ["high", "turbo", "off", "omega", "medium"]);
});

test("rankEfforts tolerates malformed input", () => {
	assert.deepEqual(rankEfforts(undefined), []);
	assert.deepEqual(rankEfforts([null, 3, { name: "no id" }, { id: "low", name: "Low" }]).map((e) => e.id), ["low"]);
});

test("unionEfforts dedupes by id, first occurrence wins, and ranks", () => {
	const union = unionEfforts([
		[{ id: "high", name: "High A", description: "a" }],
		[
			{ id: "low", name: "Low" },
			{ id: "high", name: "High B", description: "b" },
			{ id: "max", name: "Max" },
		],
	]);
	assert.deepEqual(union.map((effort) => effort.id), ["low", "high", "max"]);
	assert.equal(union.find((effort) => effort.id === "high").name, "High A");
	assert.equal(union.find((effort) => effort.id === "high").description, "a");
});

test("unionEfforts keeps unknown ids after known ones", () => {
	const union = unionEfforts([[{ id: "custom" }], [{ id: "high" }]]);
	assert.deepEqual(union.map((effort) => effort.id), ["high", "custom"]);
});

test("unionEfforts handles empty and malformed lists", () => {
	assert.deepEqual(unionEfforts([]), []);
	assert.deepEqual(unionEfforts(undefined), []);
	assert.deepEqual(unionEfforts([null, undefined, [{ id: "low" }]]).map((e) => e.id), ["low"]);
});

test("pickEffort returns undefined without a request or without target efforts", () => {
	assert.equal(pickEffort([{ id: "high" }], undefined), undefined);
	assert.equal(pickEffort([{ id: "high" }], ""), undefined);
	assert.equal(pickEffort([], "high"), undefined);
	assert.equal(pickEffort(undefined, "high"), undefined);
});

test("pickEffort prefers an exact match", () => {
	const target = [{ id: "low" }, { id: "medium" }, { id: "high" }];
	assert.equal(pickEffort(target, "medium"), "medium");
});

test("pickEffort maps high to max when max is the only higher tier", () => {
	const target = [{ id: "low" }, { id: "medium" }, { id: "max" }];
	assert.equal(pickEffort(target, "high"), "max");
});

test("pickEffort maps high down to medium when no higher tier exists", () => {
	const target = [{ id: "low" }, { id: "medium" }];
	assert.equal(pickEffort(target, "high"), "medium");
});

test("pickEffort breaks rank-distance ties toward the higher tier", () => {
	// medium sits between low and high; equal distance 1, so the higher tier wins.
	assert.equal(pickEffort([{ id: "low" }, { id: "high" }], "medium"), "high");
	// xhigh is distance 2 from high and 2 from medium only when both exist at distance 2.
	assert.equal(pickEffort([{ id: "off" }, { id: "medium" }], "low"), "medium");
});

test("pickEffort maps unknown requested tiers to undefined", () => {
	assert.equal(pickEffort([{ id: "high" }], "turbo"), undefined);
});

test("pickEffort ignores target tiers it cannot rank", () => {
	const target = [{ id: "turbo" }, { id: "high" }, { id: "low" }];
	assert.equal(pickEffort(target, "medium"), "high");
	assert.equal(pickEffort(target, "turbo"), "turbo");
});

test("pickEffort handles a single-tier target", () => {
	assert.equal(pickEffort([{ id: "max" }], "off"), "max");
	assert.equal(pickEffort([{ id: "max" }], "xhigh"), "max");
});

test("isSupported matches ids case-insensitively", () => {
	const efforts = [{ id: "low" }, { id: "high" }];
	assert.equal(isSupported(efforts, "high"), true);
	assert.equal(isSupported(efforts, "HIGH"), true);
	assert.equal(isSupported(efforts, "max"), false);
	assert.equal(isSupported(efforts, undefined), false);
	assert.equal(isSupported(undefined, "high"), false);
});

// ── alias folding: the same tier under two provider spellings ────────────────

test("disabled folds onto the off tier", () => {
	assert.equal(canonicalEffortId("disabled"), "off");
	assert.equal(canonicalEffortId("DISABLED"), "off");
	assert.equal(rankOf("disabled"), rankOf("off"));
});

test("an unknown id is not invented into a tier", () => {
	// Only observed aliases are folded; a provider-specific spelling must not be
	// silently mapped onto a tier it may not mean.
	assert.equal(canonicalEffortId("balanced"), "balanced");
	assert.equal(rankOf("balanced"), -1);
});

test("union collapses two spellings of one tier", () => {
	const union = unionEfforts([
		[{ id: "off", name: "Off" }, { id: "low", name: "Low" }],
		[{ id: "low", name: "Low" }, { id: "high", name: "High" }, { id: "disabled", name: "Off" }],
	]);
	assert.deepEqual(union.map((effort) => effort.id), ["off", "low", "high"], "no duplicate Off entry");
});

test("a request for off matches a route that spells it disabled", () => {
	assert.equal(pickEffort([{ id: "low" }, { id: "disabled", name: "Off" }], "off"), "disabled");
	assert.equal(pickEffort([{ id: "off", name: "Off" }, { id: "low" }], "disabled"), "off");
});

test("off falls back to the route's cheapest tier, never a pricier one", () => {
	// `off` means "do not reason"; rounding it up to medium would spend more than
	// asked, so an off-less route must be served at its lowest tier.
	assert.equal(pickEffort([{ id: "low" }, { id: "high" }, { id: "max" }], "off"), "low");
	assert.equal(pickEffort([{ id: "medium" }, { id: "high" }], "off"), "medium");
});
