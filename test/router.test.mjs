import test from 'node:test';
import assert from 'node:assert/strict';
import { Router } from '../lib/router.js';

const SNAPSHOT = {
	models: [
		{
			id: 'pool-model',
			name: 'Pool Model',
			routes: [
				{ provider: 'A', model: 'm-a', name: 'M via A', priority: 0, weight: 1 },
				{ provider: 'B', model: 'm-b', name: 'M via B', priority: 1, weight: 1 },
			],
		},
	],
};

function makeRouter({ config = {}, stream, health, snapshot } = {}) {
	const cfg = {
		providerId: 'model-pool',
		strategy: 'priority',
		fallback: true,
		skipUnavailable: true,
		cooldownMs: 60000,
		maxAttempts: 3,
		weights: {},
		costs: {},
		...config,
	};
	const registry = health ?? {
		isAvailable: () => true,
		recordSuccess: () => {},
		recordFailure: () => {},
		statusOf: () => 'ok',
		snapshot: () => ({ entries: [] }),
		entries: () => [],
		entryOf: () => undefined,
	};
	return new Router({
		config: () => cfg,
		snapshot: () => snapshot ?? SNAPSHOT,
		health: registry,
		llm: { stream: stream ?? (async function* () { yield { type: 'finish', reason: { kind: 'stop' } }; }) },
	});
}

async function drain(router, options) {
	for await (const _ of router.route(options)) {
		// consume
	}
}

test('a routed call records the concrete provider for its session', async () => {
	const router = makeRouter();
	await drain(router, { provider: 'model-pool', model: 'pool-model', messages: [], sessionId: 's1' });
	const entry = router.sessionOf('s1');
	assert.equal(entry.provider, 'A');
	assert.equal(entry.providerModel, 'm-a');
	assert.equal(entry.model, 'pool-model');
	assert.equal(entry.modelName, 'Pool Model');
});

test('a later turn overwrites the session with the newest route', async () => {
	let call = 0;
	const router = makeRouter({
		config: { strategy: 'round-robin' },
		stream: async function* () {
			call += 1;
			yield { type: 'finish', reason: { kind: 'stop' } };
		},
	});
	await drain(router, { provider: 'model-pool', model: 'pool-model', messages: [], sessionId: 's1' });
	const first = router.sessionOf('s1').provider;
	await drain(router, { provider: 'model-pool', model: 'pool-model', messages: [], sessionId: 's1' });
	const second = router.sessionOf('s1').provider;
	assert.notEqual(first, second, 'round-robin moved to another provider');
	assert.equal(router.sessionEntries().length, 1, 'still one session entry');
});

test('the recorded provider is the one that actually served after a failover', async () => {
	const router = makeRouter({
		stream: async function* (options) {
			if (options.provider === 'A') {
				yield { type: 'finish', reason: { kind: 'error', failure: { message: 'down', code: 'ECONNREFUSED' } } };
				return;
			}
			yield { type: 'finish', reason: { kind: 'stop' } };
		},
	});
	await drain(router, { provider: 'model-pool', model: 'pool-model', messages: [], sessionId: 's1' });
	assert.equal(router.sessionOf('s1').provider, 'B', 'the surviving provider is recorded, not the failed attempt');
});

test('the effort actually sent is recorded', async () => {
	// A route that declares the requested tier forwards it unchanged, so the
	// recorded effort equals the request and no adjustment is flagged.
	const router = makeRouter({
		snapshot: {
			models: [
				{
					id: 'pool-model',
					name: 'Pool Model',
					routes: [
						{ provider: 'A', model: 'm-a', name: 'M via A', priority: 0, weight: 1, reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] } },
					],
				},
			],
		},
	});
	await drain(router, { provider: 'model-pool', model: 'pool-model', messages: [], sessionId: 's1', reasoningEffort: 'max' });
	assert.equal(router.sessionOf('s1').effort, 'max');
	assert.equal(router.sessionOf('s1').requestedEffort, undefined, 'no adjustment when the tier is supported');
});

test('an adjusted effort records the tier that actually ran', async () => {
	// `off` is not offered by this route, so the router serves `low` instead.
	// The badge must show `low` and flag that `off` was requested.
	const router = makeRouter({
		snapshot: {
			models: [
				{
					id: 'pool-model',
					name: 'Pool Model',
					routes: [
						{ provider: 'A', model: 'm-a', name: 'M via A', priority: 0, weight: 1, reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } },
					],
				},
			],
		},
	});
	await drain(router, { provider: 'model-pool', model: 'pool-model', messages: [], sessionId: 's1', reasoningEffort: 'off' });
	const entry = router.sessionOf('s1');
	assert.equal(entry.effort, 'low', 'the tier that ran is recorded');
	assert.equal(entry.requestedEffort, 'off', 'the request that could not be honoured is kept');
});

test('the effort sent to the provider is the adjusted one', async () => {
	const sent = [];
	const router = makeRouter({
		snapshot: {
			models: [
				{
					id: 'pool-model',
					name: 'Pool Model',
					routes: [
						{ provider: 'A', model: 'm-a', name: 'M via A', priority: 0, weight: 1, reasoning: { efforts: [{ id: 'low' }, { id: 'max' }] } },
					],
				},
			],
		},
		stream: async function* (options) {
			sent.push(options.reasoningEffort);
			yield { type: 'finish', reason: { kind: 'stop' } };
		},
	});
	await drain(router, { provider: 'model-pool', model: 'pool-model', messages: [], sessionId: 's1', reasoningEffort: 'xhigh' });
	assert.equal(sent[0], 'max', 'xhigh collapses to the nearest supported tier');
	assert.equal(router.sessionOf('s1').effort, 'max');
	assert.equal(router.sessionOf('s1').requestedEffort, 'xhigh');
});

test('a call without a session id records nothing', async () => {
	const router = makeRouter();
	await drain(router, { provider: 'model-pool', model: 'pool-model', messages: [] });
	assert.deepEqual(router.sessionEntries(), []);
	assert.equal(router.sessionOf(undefined), undefined);
	assert.equal(router.sessionOf(''), undefined);
});

test('a failed route records no session entry', async () => {
	const router = makeRouter({
		config: { fallback: false },
		stream: async function* () {
			yield { type: 'finish', reason: { kind: 'error', failure: { message: 'no', code: 'X' } } };
		},
	});
	await drain(router, { provider: 'model-pool', model: 'pool-model', messages: [], sessionId: 's1' });
	assert.equal(router.sessionOf('s1'), undefined);
});

test('the session map is bounded', async () => {
	const router = makeRouter();
	for (let i = 0; i < 60; i += 1) {
		await drain(router, { provider: 'model-pool', model: 'pool-model', messages: [], sessionId: `s${i}` });
	}
	assert.equal(router.sessionEntries().length, 50, 'oldest sessions are evicted');
	assert.equal(router.sessionOf('s0'), undefined, 'the first session is gone');
	assert.notEqual(router.sessionOf('s59'), undefined, 'the newest session survives');
});

test('the effort display name is recorded alongside the id', async () => {
	const router = makeRouter({
		snapshot: {
			models: [
				{
					id: 'pool-model',
					name: 'Pool Model',
					routes: [
						{
							provider: 'A',
							providerName: 'Alpha',
							model: 'm-a',
							name: 'Model A',
							priority: 0,
							weight: 1,
							reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
						},
					],
				},
			],
		},
	});
	await drain(router, { provider: 'model-pool', model: 'pool-model', messages: [], sessionId: 's1', reasoningEffort: 'high' });
	const entry = router.sessionOf('s1');
	assert.equal(entry.effort, 'high');
	assert.equal(entry.effortName, 'High');
	assert.equal(entry.providerName, 'Alpha', 'the provider display name is recorded');
	assert.equal(entry.providerModelName, 'Model A', 'the model display name is recorded');
});

test('an adjusted effort carries both display names', async () => {
	const router = makeRouter({
		snapshot: {
			models: [
				{
					id: 'pool-model',
					name: 'Pool Model',
					routes: [
						{
							provider: 'A',
							providerName: 'Alpha',
							model: 'm-a',
							name: 'Model A',
							priority: 0,
							weight: 1,
							reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'max', name: 'Max' }] },
						},
					],
				},
			],
		},
	});
	await drain(router, { provider: 'model-pool', model: 'pool-model', messages: [], sessionId: 's1', reasoningEffort: 'off' });
	const entry = router.sessionOf('s1');
	assert.equal(entry.effort, 'low');
	assert.equal(entry.effortName, 'Low');
	assert.equal(entry.requestedEffort, 'off');
	assert.equal(entry.requestedEffortName, 'off', 'falls back to the raw id when the route does not advertise it');
});

// ── sticky routing: one session keeps one route ─────────────────────────────

const ROUND_ROBIN_ROUTES = [
	{ provider: 'A', model: 'm-a', name: 'M via A', priority: 0, weight: 1 },
	{ provider: 'B', model: 'm-b', name: 'M via B', priority: 1, weight: 1 },
	{ provider: 'C', model: 'm-c', name: 'M via C', priority: 2, weight: 1 },
];

/** A router over three equivalent routes, recording which provider served. */
function stickyRouter({ sticky, strategy = 'round-robin', routes = ROUND_ROBIN_ROUTES, stream, isAvailable } = {}) {
	const sent = [];
	const router = makeRouter({
		config: { sticky, strategy },
		snapshot: { models: [{ id: 'pool-model', name: 'Pool Model', routes }] },
		health: {
			isAvailable: isAvailable ?? (() => true),
			recordSuccess: () => {},
			recordFailure: () => {},
			statusOf: () => 'ok',
			snapshot: () => ({ entries: [] }),
			entries: () => [],
			entryOf: () => undefined,
		},
		stream: stream ?? (async function* (options) {
			sent.push(options.provider);
			yield { type: 'finish', reason: { kind: 'stop' } };
		}),
	});
	return {
		router,
		sent,
		turn: async (sessionId, model = 'pool-model') => {
			await drain(router, { provider: 'model-pool', model, messages: [], ...(sessionId === undefined ? {} : { sessionId }) });
		},
	};
}

test('sticky keeps one session on the route it first used', async () => {
	const page = stickyRouter({ sticky: true });
	for (let i = 0; i < 4; i += 1) await page.turn('s1');
	assert.deepEqual(page.sent, ['A', 'A', 'A', 'A'], 'round-robin does not move within a session');
});

test('a different session picks its own route', async () => {
	const page = stickyRouter({ sticky: true });
	await page.turn('s1');
	await page.turn('s1');
	const firstSession = [...page.sent];
	page.sent.length = 0;
	await page.turn('s2');
	await page.turn('s2');
	assert.notEqual(firstSession[0], page.sent[0], 'the second session is routed independently');
	assert.equal(new Set(page.sent).size, 1, 'and it too stays put');
});

test('with sticky off the strategy decides every turn', async () => {
	const page = stickyRouter({ sticky: false });
	for (let i = 0; i < 4; i += 1) await page.turn('s1');
	assert.deepEqual(page.sent, ['A', 'B', 'C', 'A'], 'round-robin rotates as before');
});

test('a failover moves the session to the survivor and sticks there', async () => {
	const page = stickyRouter({
		sticky: true,
		strategy: 'priority',
		stream: async function* (options) {
			page.sent.push(options.provider);
			if (options.provider === 'A') {
				yield { type: 'finish', reason: { kind: 'error', failure: { message: 'down', code: 'ECONNREFUSED' } } };
				return;
			}
			yield { type: 'finish', reason: { kind: 'stop' } };
		},
	});
	await page.turn('s1');
	assert.deepEqual(page.sent, ['A', 'B'], 'the first turn failed over');
	page.sent.length = 0;
	await page.turn('s1');
	assert.deepEqual(page.sent, ['B'], 'the next turn starts on the route that worked');
});

test('a bound route that is unavailable is skipped', async () => {
	let down = false;
	const page = stickyRouter({ sticky: true, strategy: 'priority', isAvailable: (provider) => !(down && provider === 'A') });
	await page.turn('s1');
	assert.deepEqual(page.sent, ['A']);
	down = true;
	page.sent.length = 0;
	await page.turn('s1');
	assert.deepEqual(page.sent, ['B'], 'the dead route is left behind');
});

test('a different pooled model does not inherit the binding', async () => {
	const router = makeRouter({
		config: { sticky: true, strategy: 'priority' },
		snapshot: {
			models: [
				{ id: 'first', name: 'First', routes: [{ provider: 'A', model: 'm-a', name: 'A', priority: 0, weight: 1 }] },
				{ id: 'second', name: 'Second', routes: [{ provider: 'B', model: 'm-b', name: 'B', priority: 0, weight: 1 }] },
			],
		},
	});
	const sent = [];
	const stream = async function* (options) {
		sent.push(options.provider);
		yield { type: 'finish', reason: { kind: 'stop' } };
	};
	router.llm.stream = stream;
	await drain(router, { provider: 'model-pool', model: 'first', messages: [], sessionId: 's1' });
	await drain(router, { provider: 'model-pool', model: 'second', messages: [], sessionId: 's1' });
	assert.deepEqual(sent, ['A', 'B'], 'each model routes on its own merits');
});

test('a call without a session id records no binding', async () => {
	const page = stickyRouter({ sticky: true });
	await page.turn(undefined);
	await page.turn(undefined);
	assert.deepEqual(page.sent, ['A', 'B'], 'round-robin still rotates without a session');
	assert.deepEqual(page.router.sessionEntries(), []);
});

test('a consumer that stops at the terminal chunk still records the route', async () => {
	// An `llm/stream` wrapper above the pool (an answer rewriter) may stop at
	// `finish` and close the iterator instead of draining it. The session record
	// and the routing rail must already be settled by then.
	const router = makeRouter({
		snapshot: {
			models: [
				{
					id: 'pool-model',
					name: 'Pool Model',
					routes: [
						{ provider: 'A', model: 'm-a', name: 'M via A', priority: 0, weight: 1, reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } },
					],
				},
			],
		},
		stream: async function* () {
			yield { type: 'text-delta', index: 0, text: 'answer' };
			yield { type: 'finish', reason: { kind: 'stop' } };
		},
	});
	const iterator = router.route({ provider: 'model-pool', model: 'pool-model', messages: [], sessionId: 's1', reasoningEffort: 'high' });
	for (;;) {
		const next = await iterator.next();
		if (next.done === true) break;
		if (next.value.type === 'finish') {
			await iterator.return();
			break;
		}
	}
	const entry = router.sessionOf('s1');
	assert.notEqual(entry, undefined, 'the route is recorded before the terminal chunk is yielded');
	assert.equal(entry.provider, 'A');
	assert.equal(entry.effort, 'high', 'the effort actually sent is recorded');
	assert.equal(router.recent.at(-1).outcome, 'routed', 'the routing rail records the decision too');
});

test('an auxiliary call never defines the session route', async () => {
	// Session-title and compaction calls share the session's pooled route but run
	// with their own effort (usually `off`). They must not overwrite the route a
	// conversation ran on, or the composer dock reports the title call's tier.
	const router = makeRouter({
		snapshot: {
			models: [
				{
					id: 'pool-model',
					name: 'Pool Model',
					routes: [
						{ provider: 'A', model: 'm-a', name: 'M via A', priority: 0, weight: 1, reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } },
					],
				},
			],
		},
	});
	await drain(router, { provider: 'model-pool', model: 'pool-model', messages: [], sessionId: 's1', reasoningEffort: 'high' });
	const before = router.sessionOf('s1');
	assert.equal(before.effort, 'high');
	await drain(router, { provider: 'model-pool', model: 'pool-model', messages: [], sessionId: 's1', reasoningEffort: 'off', purpose: 'session-title' });
	const after = router.sessionOf('s1');
	assert.equal(after.effort, 'high', 'the conversation tier survives the auxiliary call');
	assert.equal(after.requestedEffort, undefined, 'no adjustment is reported for the conversation');
	assert.equal(router.recent.at(-1).purpose, 'session-title', 'the auxiliary decision is still visible in the rail');
});

test('an auxiliary call does not pin a session for sticky routing', async () => {
	const router = makeRouter({ config: { strategy: 'round-robin', sticky: true } });
	await drain(router, { provider: 'model-pool', model: 'pool-model', messages: [], sessionId: 's1', purpose: 'session-title' });
	assert.equal(router.sessionOf('s1'), undefined, 'no conversation route to pin');
	await drain(router, { provider: 'model-pool', model: 'pool-model', messages: [], sessionId: 's1' });
	const first = router.sessionOf('s1').provider;
	await drain(router, { provider: 'model-pool', model: 'pool-model', messages: [], sessionId: 's1' });
	assert.equal(router.sessionOf('s1').provider, first, 'the conversation route is pinned');
});

test('the requested tier is named from the pool list when the target lacks it', async () => {
	// The composer offered `Off` (the pool union); this route starts at `low`, so the
	// router served `low`. The badge must say the pool's `Off`, not a bare `off`.
	const router = makeRouter({
		snapshot: {
			models: [
				{
					id: 'pool-model',
					name: 'Pool Model',
					reasoning: { efforts: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
					routes: [
						{ provider: 'A', model: 'm-a', name: 'M via A', priority: 0, weight: 1, reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } },
					],
				},
			],
		},
	});
	await drain(router, { provider: 'model-pool', model: 'pool-model', messages: [], sessionId: 's1', reasoningEffort: 'off' });
	const entry = router.sessionOf('s1');
	assert.equal(entry.effort, 'low');
	assert.equal(entry.requestedEffort, 'off');
	assert.equal(entry.requestedEffortName, 'Off', 'the pool label is used');
});

// ── peak / idle ranking ─────────────────────────────────────────────────────
// Instants are built from an explicit offset so no test reads the wall clock:
// Thursday 2026-10-29 10:00 Beijing is inside the 09:00-12:00 peak window, and
// 13:00 the same day falls in the lunch gap between the two windows.

const PEAK_AT = Date.parse('2026-10-29T10:00:00+08:00');
const IDLE_AT = Date.parse('2026-10-29T13:00:00+08:00');

/** Two routes whose registration priority already ranks A ahead of B. */
const TWO_ROUTES = [
	{ provider: 'A', model: 'm-a', name: 'M via A', priority: 0, weight: 1 },
	{ provider: 'B', model: 'm-b', name: 'M via B', priority: 1, weight: 1 },
];

/** A router over `routes`, exposing the candidate order for one explicit instant. */
function peakRouter({ routes = TWO_ROUTES, config = {}, health } = {}) {
	const router = makeRouter({
		config,
		snapshot: { models: [{ id: 'pool-model', name: 'Pool Model', routes }] },
		...(health === undefined ? {} : { health }),
	});
	return {
		router,
		orderAt: (now) => router
			.candidatesFor(router.config(), router.snapshot().models[0], now, undefined)
			.map((route) => route.provider),
	};
}

test('the peak list reorders the priority strategy', () => {
	const page = peakRouter({ config: { peakProviderOrder: ['B'] } });
	assert.deepEqual(page.orderAt(PEAK_AT), ['B', 'A'], 'the peak ranking leads, providerOrder follows it');
});

test('the idle list applies outside the peak windows', () => {
	const page = peakRouter({ config: { offPeakProviderOrder: ['B'] } });
	assert.deepEqual(page.orderAt(IDLE_AT), ['B', 'A'], 'Thursday 13:00 Beijing is idle');
	assert.deepEqual(page.orderAt(PEAK_AT), ['A', 'B'], '10:00 the same day is peak, so nothing is re-ranked');
});

test('without a peak list the ordering is unchanged', () => {
	const page = peakRouter();
	assert.equal(page.router.lastPeriod, undefined, 'no decision has been made yet');
	assert.deepEqual(page.orderAt(PEAK_AT), ['A', 'B']);
	assert.deepEqual(page.orderAt(IDLE_AT), ['A', 'B']);
	assert.equal(page.router.lastPeriod.ranking, undefined, 'the overlay stays inert');
	assert.equal(page.router.lastPeriod.rankingSource, 'providerOrder');
});

test('a partial ranking leaves unlisted providers behind in priority order', () => {
	const routes = [
		...TWO_ROUTES,
		{ provider: 'C', model: 'm-c', name: 'M via C', priority: 2, weight: 1 },
	];
	const page = peakRouter({ routes, config: { peakProviderOrder: ['C'] } });
	assert.deepEqual(page.orderAt(PEAK_AT), ['C', 'A', 'B'], 'listed first, the rest keep their own order');
});

test('peakEnabled false ignores both lists', () => {
	const page = peakRouter({
		config: { peakEnabled: false, peakProviderOrder: ['B'], offPeakProviderOrder: ['B'] },
	});
	assert.deepEqual(page.orderAt(PEAK_AT), ['A', 'B']);
	assert.deepEqual(page.orderAt(IDLE_AT), ['A', 'B']);
	assert.deepEqual(
		page.router.periodOf(PEAK_AT),
		{ period: 'offPeak', ranking: undefined, rankingSource: 'none' },
		'a disabled policy reports no ranking rather than an empty one',
	);
});

test('a non-priority strategy keeps the period order as its tie-break', () => {
	// Both routes report the same latency, so `fastest` has no key to separate them
	// and must fall back to the order the period ranking produced.
	const tiedHealth = {
		isAvailable: () => true,
		recordSuccess: () => {},
		recordFailure: () => {},
		statusOf: () => 'ok',
		snapshot: () => ({ entries: [] }),
		entries: () => [],
		entryOf: () => ({ latencyMs: 120 }),
	};
	const page = peakRouter({ config: { strategy: 'fastest', peakProviderOrder: ['B'] }, health: tiedHealth });
	assert.deepEqual(page.orderAt(PEAK_AT), ['B', 'A'], 'the peak ranking breaks the tie');
});

test('maxAttempts still truncates the period-adjusted list', () => {
	const routes = [
		...TWO_ROUTES,
		{ provider: 'C', model: 'm-c', name: 'M via C', priority: 2, weight: 1 },
	];
	const page = peakRouter({ routes, config: { maxAttempts: 2, peakProviderOrder: ['C', 'B'] } });
	assert.deepEqual(page.orderAt(PEAK_AT), ['C', 'B'], 'the ranking applies before the attempt cap');
});

test('periodOf reports the period and the list that ranked it', () => {
	const page = peakRouter({ config: { peakProviderOrder: ['B'], offPeakProviderOrder: ['A'] } });
	assert.deepEqual(page.router.periodOf(PEAK_AT), {
		period: 'peak',
		ranking: ['B'],
		rankingSource: 'peakProviderOrder',
	});
	assert.deepEqual(page.router.periodOf(IDLE_AT), {
		period: 'offPeak',
		ranking: ['A'],
		rankingSource: 'offPeakProviderOrder',
	});
});

test('the routing record says which period and list ranked the candidates', async () => {
	// An always-peak policy keeps the record under test independent of the wall
	// clock; the calendar itself is covered by the pure `peak` tests.
	const router = makeRouter({
		config: {
			peakWindows: ['00:00-24:00'],
			peakWeekdays: [1, 2, 3, 4, 5, 6, 7],
			holidays: [],
			peakProviderOrder: ['B'],
		},
	});
	await drain(router, { provider: 'model-pool', model: 'pool-model', messages: [], sessionId: 's1' });
	assert.equal(router.sessionOf('s1').provider, 'B', 'the peak ranking chose the provider');
	const record = router.recent.at(-1);
	assert.equal(record.outcome, 'routed');
	assert.equal(record.period, 'peak');
	assert.equal(record.rankingSource, 'peakProviderOrder');
	assert.equal(router.lastPeriod.period, 'peak', 'the last resolved period is exposed for Settings');
});

test('a sticky binding still wins over the period order', async () => {
	// An always-peak policy keeps the assertion independent of the machine's clock:
	// without it this test only passed while the suite happened to run inside
	// 09:00-12:00 or 14:00-18:00 Beijing time, and silently flipped outside them.
	const router = makeRouter({
		config: {
			sticky: true,
			peakWindows: ['00:00-24:00'],
			peakWeekdays: [1, 2, 3, 4, 5, 6, 7],
			holidays: [],
		},
	});
	await drain(router, { provider: 'model-pool', model: 'pool-model', messages: [], sessionId: 's1' });
	assert.equal(router.sessionOf('s1').provider, 'A', 'A is pinned while no ranking applies');
	// Re-ranking the same pool mid-session must not move a pinned conversation:
	// the overlay reorders candidates, it does not override the binding.
	router.config().peakProviderOrder = ['B'];
	await drain(router, { provider: 'model-pool', model: 'pool-model', messages: [], sessionId: 's1' });
	assert.equal(router.sessionOf('s1').provider, 'A', 'the pin survives the peak ranking');
	assert.equal(router.lastPeriod.rankingSource, 'peakProviderOrder', 'the ranking was resolved even though the pin won');
});

// ── input modalities: the union is advertised, the call is filtered ─────────
// The pool advertises every modality at least one candidate accepts, so an
// image upload is admitted. The router then has to honour that promise by
// choosing a route that can actually see the image.

/** A route that reads text only. */
const TEXT_ONLY_ROUTE = { provider: 'A', model: 'm-a', name: 'M via A', priority: 0, weight: 1, inputModalities: ['text'] };

/** A route that reads text and images, ranked behind the text-only route. */
const VISION_ROUTE = { provider: 'B', model: 'm-b', name: 'M via B', priority: 1, weight: 1, inputModalities: ['text', 'image'] };

/** A route whose capability the provider never declared. */
const UNDECLARED_ROUTE = { provider: 'C', model: 'm-c', name: 'M via C', priority: 2, weight: 1 };

/** One user message carrying a screenshot. */
const IMAGE_MESSAGES = [{ role: 'user', content: [{ type: 'text', text: 'what is this?' }, { type: 'image', image: 'data:image/png;base64,AA' }] }];

/** One user message carrying a screenshot inside a tool result. */
const TOOL_IMAGE_MESSAGES = [{ role: 'user', content: [{ type: 'tool-result', toolCallId: 't1', content: [{ type: 'image', image: 'data:image/png;base64,AA' }] }] }];

/** One text-only user message. */
const TEXT_MESSAGES = [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }];

/** A healthy registry stand-in that reports `down` providers as unavailable. */
function healthRegistry(down = []) {
	return {
		isAvailable: (provider) => !down.includes(provider),
		recordSuccess: () => {},
		recordFailure: () => {},
		statusOf: () => 'ok',
		snapshot: () => ({ entries: [] }),
		entries: () => [],
		entryOf: () => undefined,
	};
}

/** A router over `routes` that records which provider actually served. */
function modalityRouter({ routes = [TEXT_ONLY_ROUTE, VISION_ROUTE], config = {}, stream, health } = {}) {
	const sent = [];
	const router = makeRouter({
		config,
		...(health === undefined ? {} : { health }),
		snapshot: { models: [{ id: 'pool-model', name: 'Pool Model', routes }] },
		stream: stream ?? (async function* (options) {
			sent.push(options.provider);
			yield { type: 'finish', reason: { kind: 'stop' } };
		}),
	});
	return { router, sent };
}

test('an image call skips a text-only candidate that priority ranks first', async () => {
	const page = modalityRouter();
	await drain(page.router, { provider: 'model-pool', model: 'pool-model', messages: IMAGE_MESSAGES, sessionId: 's1' });
	assert.deepEqual(page.sent, ['B'], 'the image never reaches the text-only provider');
	assert.equal(page.router.sessionOf('s1').provider, 'B', 'the session records the route that actually saw it');
});

test('a text-only call may still use the text-only candidate', async () => {
	// The filter is a preference for the request at hand, not a removal of the
	// route: a pool that advertises images must not lose its cheap text route.
	const page = modalityRouter();
	await drain(page.router, { provider: 'model-pool', model: 'pool-model', messages: TEXT_MESSAGES, sessionId: 's1' });
	assert.deepEqual(page.sent, ['A'], 'priority still wins when no image is carried');
});

test('an image inside a tool result counts as an image call', async () => {
	// A screenshot returned by a tool is the request a shallow scan would send to
	// a text-only provider, which would then see a placeholder instead of the image.
	const page = modalityRouter();
	await drain(page.router, { provider: 'model-pool', model: 'pool-model', messages: TOOL_IMAGE_MESSAGES, sessionId: 's1' });
	assert.deepEqual(page.sent, ['B']);
});

test('an undeclared route is skipped for an image and used for text', async () => {
	const page = modalityRouter({ routes: [UNDECLARED_ROUTE, VISION_ROUTE] });
	await drain(page.router, { provider: 'model-pool', model: 'pool-model', messages: IMAGE_MESSAGES, sessionId: 's1' });
	assert.deepEqual(page.sent, ['B'], 'unknown capability is not evidence of image support');
	page.sent.length = 0;
	await drain(page.router, { provider: 'model-pool', model: 'pool-model', messages: TEXT_MESSAGES, sessionId: 's2' });
	assert.deepEqual(page.sent, ['C'], 'an undeclared route still serves text normally');
});

test('the modality filter runs before the attempt cap', async () => {
	// With one attempt the text-only route would otherwise consume the only slot
	// and the call would fail rather than reach the route that can see the image.
	const page = modalityRouter({ config: { maxAttempts: 1 } });
	await drain(page.router, { provider: 'model-pool', model: 'pool-model', messages: IMAGE_MESSAGES, sessionId: 's1' });
	assert.deepEqual(page.sent, ['B']);
});

test('the modality filter runs before a sticky binding', async () => {
	// A session pinned on the text route sends a screenshot: the pin must yield,
	// because the bound route cannot see the image at all.
	const page = modalityRouter({ config: { sticky: true } });
	await drain(page.router, { provider: 'model-pool', model: 'pool-model', messages: TEXT_MESSAGES, sessionId: 's1' });
	assert.deepEqual(page.sent, ['A'], 'text pins the text route');
	page.sent.length = 0;
	await drain(page.router, { provider: 'model-pool', model: 'pool-model', messages: IMAGE_MESSAGES, sessionId: 's1' });
	assert.deepEqual(page.sent, ['B'], 'the image is not sent to the pinned text route');
});

test('an image call never falls back onto a text-only route', async () => {
	// Failover must stay inside the capable set: retrying on a text-only route
	// would answer with a placeholder, silently dropping what the user attached.
	let attempts = 0;
	const page = modalityRouter({
		stream: async function* () {
			attempts += 1;
			yield { type: 'finish', reason: { kind: 'error', failure: { message: 'down', code: 'ECONNREFUSED' } } };
		},
	});
	await drain(page.router, { provider: 'model-pool', model: 'pool-model', messages: IMAGE_MESSAGES, sessionId: 's1' });
	assert.equal(attempts, 1, 'only the image-capable route was tried');
	assert.equal(page.router.recent.at(-1).outcome, 'failed');
});

test('a text-only call still fails over onto the image route', async () => {
	const page = modalityRouter({
		stream: async function* (options) {
			page.sent.push(options.provider);
			if (options.provider === 'A') {
				yield { type: 'finish', reason: { kind: 'error', failure: { message: 'down', code: 'ECONNREFUSED' } } };
				return;
			}
			yield { type: 'finish', reason: { kind: 'stop' } };
		},
	});
	await drain(page.router, { provider: 'model-pool', model: 'pool-model', messages: TEXT_MESSAGES, sessionId: 's1' });
	assert.deepEqual(page.sent, ['A', 'B'], 'the capable second candidate takes over');
});

test('an image call still goes out when no candidate can see it', async () => {
	// The pool has already admitted the upload. Sending it to the best available
	// route lets the runtime project the image to a placeholder, which beats
	// failing a call the user was told would work.
	const page = modalityRouter({ routes: [TEXT_ONLY_ROUTE, UNDECLARED_ROUTE] });
	await drain(page.router, { provider: 'model-pool', model: 'pool-model', messages: IMAGE_MESSAGES, sessionId: 's1' });
	assert.deepEqual(page.sent, ['A'], 'the unfiltered list is used rather than none');
});

test('the routing record reports the modalities the request carried', async () => {
	const page = modalityRouter();
	await drain(page.router, { provider: 'model-pool', model: 'pool-model', messages: IMAGE_MESSAGES, sessionId: 's1' });
	assert.deepEqual(page.router.lastInbound.requiredModalities, ['text', 'image'], 'an image call is visible in /state');
	await drain(page.router, { provider: 'model-pool', model: 'pool-model', messages: TEXT_MESSAGES, sessionId: 's1' });
	assert.deepEqual(page.router.lastInbound.requiredModalities, ['text'], 'a text call needs only text');
});

test('candidatesFor filters on the required modalities it is handed', () => {
	// A fixed instant, so the assertion never depends on the machine's clock and
	// the empty peak policy leaves the candidate order untouched.
	const at = Date.parse('2026-10-29T10:00:00+08:00');
	const page = modalityRouter({ routes: [TEXT_ONLY_ROUTE, VISION_ROUTE, UNDECLARED_ROUTE] });
	const model = page.router.snapshot().models[0];
	const providers = (required) => page.router
		.candidatesFor(page.router.config(), model, at, undefined, required)
		.map((route) => route.provider);
	assert.deepEqual(providers(undefined), ['A', 'B', 'C'], 'no requirement means no narrowing');
	assert.deepEqual(providers(['text']), ['A', 'B', 'C'], 'every route accepts text');
	assert.deepEqual(providers(['text', 'image']), ['B'], 'only the declared image route survives');
});

test('the modality filter outranks the cooldown of the only image route', async () => {
	// The filter runs before the health layer, so a cooling image route is still
	// attempted ahead of a healthy text-only route: trying the route that may
	// recover beats sending the image where it provably cannot be read.
	const page = modalityRouter({ health: healthRegistry(['B']) });
	await drain(page.router, { provider: 'model-pool', model: 'pool-model', messages: IMAGE_MESSAGES, sessionId: 's1' });
	assert.deepEqual(page.sent, ['B'], 'the image route is attempted rather than the text-only one');
});

// ── context window: the pool reports the next call's provider ───────────────
// The Host derives compaction pressure and the context meter from ONE window per
// pool model, so that window has to belong to the provider the next call starts
// on. Taking the minimum across candidates made a 1M-token route compact at a
// 200K sibling's threshold.

/** Two routes with very different real windows; A ranks first by priority. */
const WINDOW_ROUTES = [
	{ provider: 'A', model: 'm-a', name: 'M via A', priority: 0, weight: 1, contextWindow: 200_000 },
	{ provider: 'B', model: 'm-b', name: 'M via B', priority: 1, weight: 1, contextWindow: 1_000_000 },
];

/** A router over `routes` whose snapshot also carries the static fallback window. */
function windowRouter({ routes = WINDOW_ROUTES, config = {}, health } = {}) {
	const router = makeRouter({
		config,
		...(health === undefined ? {} : { health }),
		snapshot: {
			models: [{ id: 'pool-model', name: 'Pool Model', contextWindow: 200_000, routes }],
		},
	});
	return { router, model: router.snapshot().models[0] };
}

test('the context window follows the provider the next call starts on', () => {
	const page = windowRouter();
	assert.equal(page.router.contextWindowOf(page.model, PEAK_AT), 200_000);
});

test('the context window follows the peak ranking', () => {
	const page = windowRouter({ config: { peakProviderOrder: ['B'] } });
	assert.equal(page.router.contextWindowOf(page.model, PEAK_AT), 1_000_000, 'peak leads with the 1M route');
	assert.equal(page.router.contextWindowOf(page.model, IDLE_AT), 200_000, 'idle falls back to priority order');
});

test('a cooling provider stops naming the context window', () => {
	const page = windowRouter({ health: healthRegistry(['A']) });
	assert.equal(page.router.contextWindowOf(page.model, PEAK_AT), 1_000_000);
});

test('an all-cooling pool still names a route', () => {
	// The routing layer has the same fallback: a pool whose every candidate is
	// cooling down is still tried head-first instead of being refused.
	const page = windowRouter({ health: healthRegistry(['A', 'B']) });
	assert.equal(page.router.contextWindowOf(page.model, PEAK_AT), 200_000);
});

test('the snapshot window is the fallback when the preferred route declares none', () => {
	const page = windowRouter({
		routes: [
			{ provider: 'A', model: 'm-a', name: 'M via A', priority: 0, weight: 1 },
			{ provider: 'B', model: 'm-b', name: 'M via B', priority: 1, weight: 1, contextWindow: 1_000_000 },
		],
	});
	assert.equal(page.router.contextWindowOf(page.model, PEAK_AT), 200_000);
});

test('a pool with no window anywhere reports none', () => {
	const page = windowRouter({
		routes: [
			{ provider: 'A', model: 'm-a', name: 'M via A', priority: 0, weight: 1 },
		],
	});
	page.model.contextWindow = undefined;
	assert.equal(page.router.contextWindowOf(page.model, PEAK_AT), undefined);
});

test('reading the window consumes no routing state', () => {
	const page = windowRouter({ config: { strategy: 'round-robin' } });
	const cursor = page.router.roundRobin.cursor;
	const first = page.router.contextWindowOf(page.model, PEAK_AT);
	const second = page.router.contextWindowOf(page.model, PEAK_AT);
	assert.equal(first, second, 'metadata reads are deterministic');
	assert.equal(page.router.roundRobin.cursor, cursor, 'the round-robin cursor did not move');
	assert.equal(page.router.lastPeriod, undefined, 'no routing decision was recorded');
});

test('a context overflow fails over without cooling the route down', async () => {
	const failures = [];
	const health = {
		...healthRegistry(),
		recordFailure: (provider, model, code) => failures.push({ provider, code }),
	};
	const sent = [];
	const page = modalityRouter({
		routes: WINDOW_ROUTES,
		health,
		stream: async function* (options) {
			sent.push(options.provider);
			if (options.provider === 'A') {
				yield { type: 'finish', reason: { kind: 'error', failure: { message: 'prompt too large', code: 'CONTEXT_WINDOW_EXCEEDED' } } };
				return;
			}
			yield { type: 'finish', reason: { kind: 'stop' } };
		},
	});
	await drain(page.router, { provider: 'model-pool', model: 'pool-model', messages: TEXT_MESSAGES, sessionId: 's1' });
	assert.deepEqual(sent, ['A', 'B'], 'the next candidate serves the request');
	assert.deepEqual(failures, [], 'a request too large for one route is not provider unavailability');
	assert.equal(page.router.sessionOf('s1').provider, 'B');
});

test('the provider failure message reaches the health record', async () => {
	const recorded = [];
	const health = {
		...healthRegistry(),
		recordFailure: (provider, model, code, _now, _cooldownMs, message) => recorded.push({ provider, model, code, message }),
	};
	const page = modalityRouter({
		health,
		stream: async function* () {
			yield { type: 'finish', reason: { kind: 'error', failure: { message: 'quota exhausted: 402', code: 'QUOTA' } } };
		},
	});
	await drain(page.router, { provider: 'model-pool', model: 'pool-model', messages: TEXT_MESSAGES, sessionId: 's1' });
	assert.deepEqual(recorded.map((entry) => entry.code), ['QUOTA', 'QUOTA'], 'both attempts recorded');
	assert.equal(recorded[0].message, 'quota exhausted: 402', 'the full text is kept, not just the code');
});

// ── output default: the other half of the context budget ─────────────────────
// `dsh-compaction-basic` subtracts the routed request's output reservation from
// the window before it prices pressure. The pool route must answer with the
// routed adapter's `defaultMaxTokens`, and each attempt must be capped at its own
// candidate's value so a failover cannot send a larger budget than that route
// allows.

/** Two routes with different output defaults; A ranks first by priority. */
const OUTPUT_ROUTES = [
	{ provider: 'A', model: 'm-a', name: 'M via A', priority: 0, weight: 1, defaultMaxTokens: 128_000 },
	{ provider: 'B', model: 'm-b', name: 'M via B', priority: 1, weight: 1, defaultMaxTokens: 256_000 },
];

/** A router over `routes` whose snapshot also carries the static fallback default. */
function outputRouter({ routes = OUTPUT_ROUTES, config = {}, health } = {}) {
	const router = makeRouter({
		config,
		...(health === undefined ? {} : { health }),
		snapshot: {
			models: [{ id: 'pool-model', name: 'Pool Model', defaultMaxTokens: 64_000, routes }],
		},
	});
	return { router, model: router.snapshot().models[0] };
}

test('the output default follows the provider the next call starts on', () => {
	const page = outputRouter();
	assert.equal(page.router.defaultMaxTokensOf(page.model, PEAK_AT), 128_000);
});

test('the output default follows the peak ranking and cooldown', () => {
	const peak = outputRouter({ config: { peakProviderOrder: ['B'] } });
	assert.equal(peak.router.defaultMaxTokensOf(peak.model, PEAK_AT), 256_000);
	assert.equal(peak.router.defaultMaxTokensOf(peak.model, IDLE_AT), 128_000);
	const cooling = outputRouter({ health: healthRegistry(['A']) });
	assert.equal(cooling.router.defaultMaxTokensOf(cooling.model, PEAK_AT), 256_000);
});

test('the snapshot default is the fallback when the preferred route declares none', () => {
	const page = outputRouter({
		routes: [
			{ provider: 'A', model: 'm-a', name: 'M via A', priority: 0, weight: 1 },
			{ provider: 'B', model: 'm-b', name: 'M via B', priority: 1, weight: 1, defaultMaxTokens: 256_000 },
		],
	});
	assert.equal(page.router.defaultMaxTokensOf(page.model, PEAK_AT), 64_000);
});

test('a pool with no output default anywhere reports none', () => {
	const page = outputRouter({ routes: [{ provider: 'A', model: 'm-a', name: 'M via A', priority: 0, weight: 1 }] });
	page.model.defaultMaxTokens = undefined;
	assert.equal(page.router.defaultMaxTokensOf(page.model, PEAK_AT), undefined);
});

test('a failover candidate receives its own output cap, not the preferred budget', async () => {
	const sent = [];
	const router = makeRouter({
		snapshot: { models: [{ id: 'pool-model', name: 'Pool Model', routes: OUTPUT_ROUTES }] },
		stream: async function* (options) {
			sent.push({ provider: options.provider, maxTokens: options.maxTokens });
			if (options.provider === 'A') {
				yield { type: 'finish', reason: { kind: 'error', failure: { message: 'down', code: 'ECONNREFUSED' } } };
				return;
			}
			yield { type: 'finish', reason: { kind: 'stop' } };
		},
	});
	await drain(router, { provider: 'model-pool', model: 'pool-model', messages: [], maxTokens: 256_000 });
	assert.deepEqual(sent, [
		{ provider: 'A', maxTokens: 128_000 },
		{ provider: 'B', maxTokens: 256_000 },
	]);
});

test('an explicit smaller budget survives the candidate cap', async () => {
	const sent = [];
	const router = makeRouter({
		snapshot: { models: [{ id: 'pool-model', name: 'Pool Model', routes: OUTPUT_ROUTES }] },
		stream: async function* (options) {
			sent.push(options.maxTokens);
			yield { type: 'finish', reason: { kind: 'stop' } };
		},
	});
	await drain(router, { provider: 'model-pool', model: 'pool-model', messages: [], maxTokens: 32_000 });
	assert.deepEqual(sent, [32_000]);
});

test('a request without an output budget stays absent on the attempt', async () => {
	const sent = [];
	const router = makeRouter({
		snapshot: { models: [{ id: 'pool-model', name: 'Pool Model', routes: OUTPUT_ROUTES }] },
		stream: async function* (options) {
			sent.push(options.maxTokens);
			yield { type: 'finish', reason: { kind: 'stop' } };
		},
	});
	await drain(router, { provider: 'model-pool', model: 'pool-model', messages: [] });
	assert.deepEqual(sent, [undefined]);
});

test('an ordinary attempt failure is still recorded as a health failure', async () => {
	const failures = [];
	const health = {
		...healthRegistry(),
		recordFailure: (provider, model, code) => failures.push({ provider, code }),
	};
	const page = modalityRouter({
		routes: WINDOW_ROUTES,
		health,
		stream: async function* () {
			yield { type: 'finish', reason: { kind: 'error', failure: { message: 'down', code: 'ECONNREFUSED' } } };
		},
	});
	await drain(page.router, { provider: 'model-pool', model: 'pool-model', messages: TEXT_MESSAGES, sessionId: 's1' });
	assert.deepEqual(failures.map((entry) => entry.code), ['ECONNREFUSED', 'ECONNREFUSED']);
});

test('a pooled call forwards history re-stamped with the concrete replay owner', async () => {
	const sent = [];
	const router = makeRouter({
		stream: async function* (options) {
			sent.push(options);
			yield { type: 'finish', reason: { kind: 'stop' } };
		},
	});
	const replay = {
		response: {
			kind: 'pi-ai', version: 2, api: 'openai-completions', provider: 'A', model: 'm-a', stopReason: 'toolUse',
		},
		blocks: [{ type: 'reasoning', thinkingSignature: 'reasoning_content' }],
	};
	const history = [{
		role: 'assistant',
		content: [{ type: 'reasoning', text: 'thought' }],
		source: { kind: 'model', provider: 'model-pool', model: 'pool-model', replayState: replay },
	}];
	await drain(router, { provider: 'model-pool', model: 'pool-model', messages: history, sessionId: 's1' });
	assert.equal(sent[0].provider, 'A');
	assert.notEqual(sent[0].messages, history, 'the concrete request gets a rewritten copy');
	assert.equal(sent[0].messages[0].source.provider, 'A');
	assert.equal(sent[0].messages[0].source.model, 'm-a');
	assert.equal(sent[0].messages[0].source.replayState, replay);
	assert.equal(history[0].source.provider, 'model-pool', 'the caller messages stay untouched');
});

test('a failover attempt rewrites history for its own concrete route without mutating the original', async () => {
	const sent = [];
	const router = makeRouter({
		stream: async function* (options) {
			sent.push({ provider: options.provider, message: options.messages[0] });
			if (options.provider === 'A') {
				yield { type: 'finish', reason: { kind: 'error', failure: { message: 'down', code: 'ECONNREFUSED' } } };
				return;
			}
			yield { type: 'finish', reason: { kind: 'stop' } };
		},
	});
	const replay = {
		response: {
			kind: 'pi-ai', version: 2, api: 'openai-completions', provider: 'A', model: 'm-a', stopReason: 'toolUse',
		},
	};
	const history = [{
		role: 'assistant',
		content: [{ type: 'tool-call', id: 'call_1', name: 'bash', arguments: '{}' }],
		source: { kind: 'model', provider: 'model-pool', model: 'pool-model', replayState: replay },
	}];
	await drain(router, { provider: 'model-pool', model: 'pool-model', messages: history, sessionId: 's1' });
	assert.deepEqual(sent.map((entry) => entry.provider), ['A', 'B']);
	assert.equal(sent[0].message.source.provider, 'A');
	assert.equal(sent[1].message.source.provider, 'A', 'the original producer is not reassigned to the failover target');
	assert.equal(history[0].source.provider, 'model-pool');
});

test('a request without assistant replay history keeps the same messages array', async () => {
	const sent = [];
	const router = makeRouter({
		stream: async function* (options) {
			sent.push(options.messages);
			yield { type: 'finish', reason: { kind: 'stop' } };
		},
	});
	const history = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }];
	await drain(router, { provider: 'model-pool', model: 'pool-model', messages: history, sessionId: 's1' });
	assert.equal(sent[0], history);
});

test('a request without messages still forwards without adding an empty message list', async () => {
	const sent = [];
	const router = makeRouter({
		stream: async function* (options) {
			sent.push(options);
			yield { type: 'finish', reason: { kind: 'stop' } };
		},
	});
	await drain(router, { provider: 'model-pool', model: 'pool-model' });
	assert.equal(Object.hasOwn(sent[0], 'messages'), false);
});
