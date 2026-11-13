import assert from "node:assert/strict";
import test from "node:test";
import { createRefresher } from "../lib/refresh.js";

/**
 * A promise the test settles by hand, standing in for one catalog read.
 * @returns {{ promise: Promise<void>, resolve: () => void, reject: (error: Error) => void }}
 */
function deferred() {
	let resolve;
	let reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/**
 * A fake `run` with one hand-controlled promise per call.
 *
 * The recorded `events` list is the assertion surface: it shows when each pass
 * started and ended relative to the requests, which is exactly the ordering the
 * queue exists to guarantee. `calls` exposes each pass's gate so a test can hold
 * a read "in flight" while it issues more requests.
 *
 * @returns {object} the run function plus its per-call controls.
 */
function controlledRun() {
	/** @type {{ resolve: () => void, reject: (error: Error) => void }[]} */
	const calls = [];
	const events = [];
	const run = async () => {
		const index = calls.length + 1;
		const gate = deferred();
		calls.push(gate);
		events.push(`start ${index}`);
		await gate.promise;
		events.push(`end ${index}`);
	};
	return { run, calls, events };
}

/**
 * Yield microtasks until `predicate` holds.
 *
 * The queue advances entirely through promise continuations, so this waits for
 * the exact state the test needs without a timer: no wall clock, no flaky sleep.
 *
 * @param {() => boolean} predicate - state to wait for.
 * @returns {Promise<void>} resolves once the predicate is true.
 */
async function until(predicate) {
	for (let tick = 0; tick < 50; tick += 1) {
		if (predicate()) return;
		await Promise.resolve();
	}
	assert.fail("queue did not reach the expected state within 50 microtask ticks");
}

test("a lone request runs exactly once", async () => {
	const { run, calls } = controlledRun();
	const refresher = createRefresher(run);
	assert.equal(refresher.busy, false, "an untouched queue is idle");

	const done = refresher.request();
	assert.equal(calls.length, 1, "the first request starts a pass");
	assert.equal(refresher.busy, true, "the pass is observable while it runs");

	calls[0].resolve();
	await done;
	assert.equal(calls.length, 1, "a lone request must not buy a rerun");
	assert.equal(refresher.busy, false, "the queue is idle again afterwards");
});

test("a request during a pass buys exactly one rerun, and both callers wait for it", async () => {
	const { run, calls, events } = controlledRun();
	const refresher = createRefresher(run);
	const settled = [];
	const first = refresher.request().then(() => settled.push("first"));
	assert.equal(calls.length, 1);

	// The second request arrives while pass 1 is awaiting its catalog read. It
	// must not be merged away, and it must not start a parallel pass either.
	const second = refresher.request().then(() => settled.push("second"));
	assert.equal(calls.length, 1, "a request during a pass does not start another immediately");
	assert.deepEqual(events, ["start 1"]);

	calls[0].resolve();
	await until(() => calls.length === 2);
	assert.deepEqual(events, ["start 1", "end 1", "start 2"]);
	assert.deepEqual(settled, [], "neither caller settles before the covering pass ends");

	calls[1].resolve();
	await Promise.all([first, second]);
	assert.deepEqual(settled, ["first", "second"], "waiters settle in arrival order");
	assert.deepEqual(events, ["start 1", "end 1", "start 2", "end 2"]);
	assert.equal(calls.length, 2, "one rerun serves the whole burst");
});

test("two requests during a pass still collapse into one rerun", async () => {
	const { run, calls } = controlledRun();
	const refresher = createRefresher(run);
	const settled = [];
	const first = refresher.request().then(() => settled.push("first"));
	const second = refresher.request().then(() => settled.push("second"));
	const third = refresher.request().then(() => settled.push("third"));
	assert.equal(calls.length, 1);

	calls[0].resolve();
	await until(() => calls.length === 2);
	assert.deepEqual(settled, [], "the whole burst waits for the rerun");
	calls[1].resolve();
	await Promise.all([first, second, third]);
	assert.equal(calls.length, 2, "three in-flight requests share the single rerun");
	assert.deepEqual(settled, ["first", "second", "third"]);
});

test("a request on an idle queue starts a fresh pass", async () => {
	const { run, calls } = controlledRun();
	const refresher = createRefresher(run);

	const first = refresher.request();
	calls[0].resolve();
	await first;
	assert.equal(calls.length, 1);

	const second = refresher.request();
	assert.equal(calls.length, 2, "an idle queue starts the requested pass immediately");
	calls[1].resolve();
	await second;
	assert.equal(calls.length, 2);
});

test("a failing pass rejects its callers and leaves the queue usable", async () => {
	const { run, calls } = controlledRun();
	const refresher = createRefresher(run);
	const failure = new Error("registry offline");

	const first = refresher.request();
	// A request that arrived during the pass is covered by the same rejection:
	// there is no snapshot to wait for, and silently rerunning would retry an
	// error the caller has not been told about.
	const second = refresher.request();
	calls[0].reject(failure);
	await assert.rejects(first, (error) => error === failure);
	await assert.rejects(second, (error) => error === failure);
	assert.equal(refresher.busy, false, "the failure cleared the running state");

	// The bug this guards against is a stuck queue: a rejected pass must not
	// leave "refreshing" set forever, or every later request would hang.
	const retried = refresher.request();
	assert.equal(calls.length, 2, "a request after the failure starts a clean pass");
	calls[1].resolve();
	await retried;
	assert.equal(refresher.busy, false);
});
