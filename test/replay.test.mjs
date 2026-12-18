/**
 * Regression tests for pooled replay ownership.
 *
 * DSH only forwards adapter-private replay state when the adapter owning the
 * historical provider also serves the target provider. Pooled replies were
 * stamped with the virtual route, so forwarding to a concrete adapter dropped
 * replay state and, with it, pi-ai thinking blocks.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { retargetReplaySources } from '../lib/replay.js';

const POOL = 'model-pool';
const ROUTE_OPENCODE = { provider: 'opencode-go', model: 'deepseek-v4.1-flash' };
const ROUTE_WORKBUDDY = { provider: 'workbuddy', model: 'deepseek-v4.1-flash' };
const ROUTE_DEEPSEEK = { provider: 'deepseek-account', model: 'deepseek-flash' };

const PI_AI_REPLAY = {
	response: {
		kind: 'pi-ai',
		version: 2,
		api: 'openai-completions',
		provider: 'opencode-go',
		model: 'deepseek-v4.1-flash',
		stopReason: 'toolUse',
	},
	blocks: [{ type: 'reasoning', thinkingSignature: 'reasoning_content' }, { type: 'tool-call' }],
};

const DEEPSEEK_REPLAY = {
	response: { kind: 'deepseek-messages', version: 1, model: 'deepseek-flash' },
	blocks: [{ type: 'reasoning', signature: 'sig-1' }, { type: 'tool-call' }],
};

function assistant({ provider = POOL, model = 'deepseek-v4.1-flash', replayState } = {}) {
	return {
		role: 'assistant',
		content: [{ type: 'reasoning', text: 'why' }, { type: 'tool-call', id: 'call_1', name: 'bash', arguments: '{}' }],
		source: {
			kind: 'model',
			provider,
			model,
			...(replayState === undefined ? {} : { replayState }),
		},
	};
}

test('pooled pi-ai history is re-stamped with the concrete replay provider and model', () => {
	const message = assistant({ replayState: PI_AI_REPLAY });
	const messages = [message];
	const result = retargetReplaySources(messages, ROUTE_OPENCODE, POOL);
	assert.notEqual(result, messages, 'a changed request gets its own array');
	assert.equal(result[0].source.provider, 'opencode-go');
	assert.equal(result[0].source.model, 'deepseek-v4.1-flash');
	assert.equal(result[0].source.replayState, PI_AI_REPLAY, 'replay payload is preserved');
	assert.equal(result[0].role, 'assistant');
	assert.equal(message.source.provider, POOL, 'the durable message is not mutated');
});

test('the replay owner wins over the current target so cross-provider replay still degrades', () => {
	// The message was produced by workbuddy; failover now targets opencode-go.
	const workbuddyReplay = { ...PI_AI_REPLAY, response: { ...PI_AI_REPLAY.response, provider: 'workbuddy' } };
	const message = assistant({ replayState: workbuddyReplay });
	const result = retargetReplaySources([message], ROUTE_OPENCODE, POOL);
	assert.equal(result[0].source.provider, 'workbuddy', 'the actual producer stays authoritative');
	assert.notEqual(result[0].source.provider, ROUTE_OPENCODE.provider);
});

test('an explicit response model replaces the logical pool model in the replay identity', () => {
	const replay = { ...PI_AI_REPLAY, response: { ...PI_AI_REPLAY.response, responseModel: 'deepseek-v4.1-flash-1214' } };
	const message = assistant({ replayState: { ...replay, response: { ...replay.response, model: 'deepseek-v4.1-flash-1214' } } });
	const result = retargetReplaySources([message], ROUTE_OPENCODE, POOL);
	assert.equal(result[0].source.model, 'deepseek-v4.1-flash-1214');
});

test('a DeepSeek Messages replay is attributed to the matching route despite lacking a provider field', () => {
	const message = assistant({ replayState: DEEPSEEK_REPLAY });
	const result = retargetReplaySources([message], ROUTE_DEEPSEEK, POOL);
	assert.equal(result[0].source.provider, 'deepseek-account');
	assert.equal(result[0].source.model, 'deepseek-flash');
	assert.equal(result[0].source.replayState, DEEPSEEK_REPLAY);
});

test('a DeepSeek Messages replay is not attributed to a route whose model differs', () => {
	const message = assistant({ replayState: DEEPSEEK_REPLAY });
	const messages = [message];
	const result = retargetReplaySources(messages, ROUTE_OPENCODE, POOL);
	assert.equal(result, messages, 'ambiguous cross-provider ownership is left alone');
	assert.equal(result[0].source.provider, POOL);
});

test('messages already carrying a concrete producer are left untouched', () => {
	const message = assistant({ provider: 'workbuddy', model: 'deepseek-v4.1-flash', replayState: PI_AI_REPLAY });
	const messages = [message];
	const result = retargetReplaySources(messages, ROUTE_WORKBUDDY, POOL);
	assert.equal(result, messages);
	assert.equal(result[0], message);
});

test('non-assistant and malformed messages pass through untouched', () => {
	const messages = [
		{ role: 'user', content: [{ type: 'text', text: 'hi' }] },
		{ role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: 'ok' }] },
		assistant({ replayState: null }),
		assistant({ replayState: { response: null } }),
		assistant({ replayState: { response: { provider: POOL, model: 'deepseek-v4.1-flash' } } }),
	];
	const result = retargetReplaySources(messages, ROUTE_OPENCODE, POOL);
	assert.equal(result, messages);
	assert.deepEqual(result, messages);
});

test('frozen request messages can be re-targeted without mutation', () => {
	const source = Object.freeze({ kind: 'model', provider: POOL, model: 'deepseek-v4.1-flash', replayState: PI_AI_REPLAY });
	const message = Object.freeze({ role: 'assistant', content: Object.freeze([]), source });
	const messages = Object.freeze([message]);
	const result = retargetReplaySources(messages, ROUTE_OPENCODE, POOL);
	assert.notEqual(result, messages);
	assert.equal(result[0].source.provider, 'opencode-go');
	assert.equal(messages[0].source.provider, POOL);
	assert.equal(result[0].source.replayState, PI_AI_REPLAY);
});

test('the pool id itself is never written back as a replay owner', () => {
	const replay = { ...PI_AI_REPLAY, response: { ...PI_AI_REPLAY.response, provider: POOL } };
	const message = assistant({ replayState: replay });
	const messages = [message];
	const result = retargetReplaySources(messages, ROUTE_OPENCODE, POOL);
	assert.equal(result, messages);
});

test('an unknown replay envelope kind stays on the virtual identity', () => {
	const message = assistant({ replayState: { response: { kind: 'future-adapter', provider: 'A', model: 'm-a' } } });
	const messages = [message];
	const result = retargetReplaySources(messages, ROUTE_OPENCODE, POOL);
	assert.equal(result, messages);
});
