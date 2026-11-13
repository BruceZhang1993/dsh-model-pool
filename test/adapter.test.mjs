import test from 'node:test';
import assert from 'node:assert/strict';
import { PoolAdapter } from '../lib/adapter.js';

/** A minimal live-snapshot stand-in with one pool entry. */
function snapshot(overrides = {}) {
	return {
		models: [
			{
				id: 'pool-model',
				name: 'Pool Model',
				description: '2 providers',
				contextWindow: 200_000,
				inputModalities: ['text'],
				reasoning: { efforts: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' },
				...overrides,
			},
		],
	};
}

/** One adapter over the stand-in snapshot, with optional live resolvers. */
function makeAdapter({ live = snapshot(), contextOf = undefined, resolvers = undefined } = {}) {
	return new PoolAdapter(() => live, 'model-pool', 'Model Pool', contextOf, resolvers);
}

test('resolveModel advertises the live resolver window, not the snapshot window', async () => {
	const info = await makeAdapter({ contextOf: () => 1_000_000 }).resolveModel('model-pool', 'pool-model');
	assert.deepEqual(info.context, { contextWindow: 1_000_000 });
});

test('resolveModel falls back to the snapshot window when the resolver has none', async () => {
	const info = await makeAdapter({ contextOf: () => undefined }).resolveModel('model-pool', 'pool-model');
	assert.deepEqual(info.context, { contextWindow: 200_000 });
});

test('resolveModel without a resolver uses the snapshot window', async () => {
	const info = await makeAdapter().resolveModel('model-pool', 'pool-model');
	assert.deepEqual(info.context, { contextWindow: 200_000 });
});

test('resolveModel hands the resolved pool entry to the resolver', async () => {
	let seen;
	const adapter = makeAdapter({
		contextOf: (entry) => {
			seen = entry;
			return 500_000;
		},
	});
	await adapter.resolveModel('model-pool', 'pool-model');
	assert.equal(seen.id, 'pool-model');
});

test('resolveModel omits context when no window is known', async () => {
	const live = snapshot({ contextWindow: undefined });
	const info = await makeAdapter({ live }).resolveModel('model-pool', 'pool-model');
	assert.equal(info.context, undefined);
});

test('resolveModel rejects an unknown pool model', async () => {
	await assert.rejects(makeAdapter().resolveModel('model-pool', 'nope'), (error) => {
		assert.equal(error.code, 'INVALID_MODEL_INFO');
		return true;
	});
});

test('prepareCall binds the resolved model and rejects a dispatch', async () => {
	const call = await makeAdapter({ contextOf: () => 1_000_000 }).prepareCall('model-pool', 'pool-model');
	assert.equal(call.model.id, 'pool-model');
	assert.deepEqual(call.model.context, { contextWindow: 1_000_000 });
	await assert.rejects(async () => {
		for await (const _chunk of call.stream({})) {
			// The adapter must never produce a chunk: the routing listener owns dispatch.
		}
	}, (error) => {
		assert.equal(error.code, 'NO_ADAPTER');
		return true;
	});
});

test('the adapter implements every LlmAdapter method the runtime calls directly', () => {
	// The runtime duck-types this object: the registry calls these methods without
	// an optional guard, so a missing one is a TypeError at call time, not a
	// "declares nothing" answer. Keep the whole surface after any refactor.
	const adapter = makeAdapter();
	for (const name of [
		'providerInfo',
		'providerRetryPolicy',
		'imageRequestPricing',
		'imageRequestTarget',
		'listModels',
		'resolveModel',
		'prepareCall',
		'stream',
	]) {
		assert.equal(typeof adapter[name], 'function', name);
	}
});

test('resolveModel advertises the live output default, not the snapshot one', async () => {
	const live = snapshot({ defaultMaxTokens: 128_000 });
	const info = await makeAdapter({ live, resolvers: { maxTokensOf: () => 256_000 } })
		.resolveModel('model-pool', 'pool-model');
	assert.equal(info.defaultMaxTokens, 256_000);
});

test('resolveModel falls back to the snapshot output default', async () => {
	const live = snapshot({ defaultMaxTokens: 128_000 });
	const info = await makeAdapter({ live, resolvers: { maxTokensOf: () => undefined } })
		.resolveModel('model-pool', 'pool-model');
	assert.equal(info.defaultMaxTokens, 128_000);
});

test('resolveModel omits the output default when no route declares one', async () => {
	const info = await makeAdapter().resolveModel('model-pool', 'pool-model');
	assert.equal(info.defaultMaxTokens, undefined);
});

test('imageRequestPricing delegates to the live route resolver', () => {
	const pricing = { priceImages: () => [] };
	const adapter = makeAdapter({ resolvers: { imagePricingOf: () => pricing } });
	assert.equal(adapter.imageRequestPricing('model-pool', 'pool-model'), pricing);
});

test('imageRequestPricing answers undefined without a resolver instead of throwing', () => {
	// `dsh-token-meter` calls this through the registry without an optional guard,
	// so a method that exists but answers undefined is what keeps compaction alive.
	assert.equal(makeAdapter().imageRequestPricing('model-pool', 'pool-model'), undefined);
});

test('imageRequestTarget delegates to the live route resolver', () => {
	const image = { attachmentId: 'a', mediaType: 'image/png', bytes: 1, width: 1, height: 1 };
	const target = { width: 1, height: 1, maxBytes: 1024 };
	const adapter = makeAdapter({
		resolvers: { imageTargetOf: (_model, seen) => (seen === image ? target : undefined) },
	});
	assert.equal(adapter.imageRequestTarget('model-pool', 'pool-model', image), target);
});
