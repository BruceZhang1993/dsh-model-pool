import assert from "node:assert/strict";
import test from "node:test";
import { HealthRegistry } from "../lib/health.js";

test("unknown routes report 'unknown' and stay available", () => {
	const registry = new HealthRegistry();
	assert.equal(registry.statusOf("a", "m", 1000, 60_000), "unknown");
	assert.equal(registry.isAvailable("a", "m", 1000, 60_000), true);
	assert.deepEqual(registry.entries(), []);
	assert.equal(registry.entryOf("a", "m"), undefined);
});

test("recordSuccess moves a route to 'ok' and clears failures", () => {
	const registry = new HealthRegistry();
	registry.recordFailure("a", "m", "boom", 1000, 60_000);
	registry.recordSuccess("a", "m", 120, 2000);
	assert.equal(registry.statusOf("a", "m", 2000, 60_000), "ok");
	const entry = registry.entryOf("a", "m");
	assert.equal(entry.failures, 0);
	assert.equal(entry.successes, 1);
	assert.equal(entry.uses, 2);
	assert.equal(entry.lastOkAt, 2000);
	assert.equal(entry.latencyMs, 120);
	assert.equal(entry.reason, undefined);
	assert.equal(entry.cooldownUntil, undefined);
});

test("a failure opens a cooldown window and expires into 'degraded'", () => {
	const registry = new HealthRegistry();
	registry.recordFailure("a", "m", "ECONNRESET", 1000, 500);
	assert.equal(registry.statusOf("a", "m", 1000, 500), "unavailable");
	assert.equal(registry.statusOf("a", "m", 1499, 500), "unavailable");
	assert.equal(registry.statusOf("a", "m", 1500, 500), "degraded");
	assert.equal(registry.statusOf("a", "m", 99_999, 500), "degraded");
	assert.equal(registry.isAvailable("a", "m", 1000, 500), false);
	assert.equal(registry.isAvailable("a", "m", 1500, 500), true);
});

test("cooldownUntil is lastErrorAt plus the requested cooldown", () => {
	const registry = new HealthRegistry();
	registry.recordFailure("a", "m", "boom", 1000, 60_000);
	assert.equal(registry.entryOf("a", "m").cooldownUntil, 61_000);
	// A longer configured cooldown re-derives the stored window.
	registry.statusOf("a", "m", 2000, 120_000);
	assert.equal(registry.entryOf("a", "m").cooldownUntil, 121_000);
});

test("consecutive failures accumulate and reset on success", () => {
	const registry = new HealthRegistry();
	registry.recordFailure("a", "m", "one", 100, 1000);
	registry.recordFailure("a", "m", "two", 200, 1000);
	let entry = registry.entryOf("a", "m");
	assert.equal(entry.failures, 2);
	assert.equal(entry.reason, "two");
	assert.equal(entry.uses, 2);
	assert.equal(entry.cooldownUntil, 1200);
	registry.recordSuccess("a", "m", 50, 300);
	entry = registry.entryOf("a", "m");
	assert.equal(entry.failures, 0);
	assert.equal(entry.uses, 3);
});

test("latency uses a 0.7/0.3 EWMA after the first sample", () => {
	const registry = new HealthRegistry();
	registry.recordSuccess("a", "m", 100, 1);
	assert.equal(registry.entryOf("a", "m").latencyMs, 100);
	registry.recordSuccess("a", "m", 200, 2);
	assert.equal(registry.entryOf("a", "m").latencyMs, 0.7 * 100 + 0.3 * 200);
	registry.recordSuccess("a", "m", 0, 3);
	assert.ok(Math.abs(registry.entryOf("a", "m").latencyMs - 0.7 * 130) < 1e-9);
});

test("a non-finite latency sample leaves the EWMA untouched", () => {
	const registry = new HealthRegistry();
	registry.recordSuccess("a", "m", 100, 1);
	registry.recordSuccess("a", "m", undefined, 2);
	assert.equal(registry.entryOf("a", "m").latencyMs, 100);
	assert.equal(registry.entryOf("a", "m").successes, 2);
});

test("routes are keyed by provider and model independently", () => {
	const registry = new HealthRegistry();
	registry.recordFailure("a", "m", "boom", 1000, 5000);
	assert.equal(registry.isAvailable("a", "m", 1000, 5000), false);
	assert.equal(registry.isAvailable("a", "other", 1000, 5000), true);
	assert.equal(registry.isAvailable("b", "m", 1000, 5000), true);
	assert.equal(registry.entries().length, 1);
});

test("entries and snapshot expose copies, not live records", () => {
	const registry = new HealthRegistry();
	registry.recordSuccess("a", "m", 100, 1);
	const [entry] = registry.entries();
	entry.uses = 99;
	assert.equal(registry.entryOf("a", "m").uses, 1);
	const snapshot = registry.snapshot();
	assert.equal(snapshot["a/m"].uses, 1);
	snapshot["a/m"].uses = 42;
	assert.equal(registry.entryOf("a", "m").uses, 1);
});

test("reset clears every record", () => {
	const registry = new HealthRegistry();
	registry.recordFailure("a", "m", "boom", 1, 1000);
	registry.recordSuccess("b", "n", 10, 1);
	assert.equal(registry.entries().length, 2);
	registry.reset();
	assert.deepEqual(registry.entries(), []);
	assert.equal(registry.statusOf("a", "m", 1, 1000), "unknown");
});

test("entries preserve first-seen order", () => {
	const registry = new HealthRegistry();
	registry.recordSuccess("b", "m", 10, 1);
	registry.recordSuccess("a", "m", 10, 1);
	assert.deepEqual(registry.entries().map((entry) => entry.provider), ["b", "a"]);
});

test("the full failure message is kept for troubleshooting", () => {
	const registry = new HealthRegistry();
	registry.recordFailure("a", "m", "QUOTA", 1000, 60_000, "402: insufficient balance");
	const entry = registry.entryOf("a", "m");
	assert.equal(entry.reason, "QUOTA");
	assert.equal(entry.message, "402: insufficient balance");
	assert.equal(entry.lastErrorAt, 1000);
	// A newer failure replaces both the code and the text.
	registry.recordFailure("a", "m", "ECONNRESET", 2000, 60_000, "socket hang up");
	assert.equal(registry.entryOf("a", "m").reason, "ECONNRESET");
	assert.equal(registry.entryOf("a", "m").message, "socket hang up");
});

test("a recovered route keeps the last failure text", () => {
	const registry = new HealthRegistry();
	registry.recordFailure("a", "m", "QUOTA", 1000, 60_000, "402: insufficient balance");
	registry.recordSuccess("a", "m", 10, 2000);
	const entry = registry.entryOf("a", "m");
	assert.equal(entry.reason, undefined, "the current outage is over");
	assert.equal(entry.message, "402: insufficient balance", "the last failure stays readable");
	assert.equal(entry.lastErrorAt, 1000, "its timestamp is kept too");
});

test("an empty failure message is not stored", () => {
	const registry = new HealthRegistry();
	registry.recordFailure("a", "m", "boom", 1000, 60_000, "");
	assert.equal(registry.entryOf("a", "m").message, undefined);
});
