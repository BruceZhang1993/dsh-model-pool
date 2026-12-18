/**
 * Replay-owner attribution for pooled assistant history.
 *
 * The agent loop records an assistant message's source with the provider and
 * model named by the outer request. Every reply produced through the pool is
 * therefore stored with `source.provider = <pool provider id>` and the pool
 * model id, while its adapter-private replay envelope still names the concrete
 * route that produced it (pi-ai records both provider and model; DeepSeek
 * Messages records only the concrete model).
 *
 * DSH exposes replay state only to an adapter that currently owns the
 * historical `source.provider` and the target provider. The pool route's own
 * adapter owns the outer identity, not the concrete adapters that receive the
 * forwarded call, so `forAdapter()` strips every pooled message's replay
 * state. pi-ai then treats that history as foreign and drops its thinking
 * blocks; DeepSeek's thinking mode can reject the resulting request with
 * `content[].thinking ... must be passed back`.
 *
 * Re-stamping a request-local copy with the replay owner restores the identity
 * both `forAdapter()` and the concrete adapter expect. Nothing durable is
 * mutated: the next call derives the same copy again. Cross-provider history
 * keeps its original owner on purpose, so the runtime still strips replay
 * state when the target adapter did not produce it.
 *
 * Pure: no I/O, no service access.
 *
 * @module dsh-model-pool/lib/replay
 */

/**
 * Coerce a possibly missing string to a non-empty string.
 * @param {unknown} value - raw field value.
 * @returns {string|undefined} the value when it is a non-empty string.
 */
function nonEmptyString(value) {
	return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * Resolve the concrete provider/model that owns one pooled assistant message's
 * replay state.
 *
 * An explicit `response.provider` identifies the owning provider for pi-ai
 * envelopes (including wrappers that reuse pi-ai replay state). DeepSeek
 * Messages envelopes carry no provider, so the current route is accepted as
 * the owner only when the envelope's concrete model matches that route's
 * model — a cross-provider failover must not pretend to own the state.
 *
 * @param {object} message - one request message.
 * @param {object} route - concrete candidate the attempt targets.
 * @param {string} poolProviderId - virtual route id that wrote the durable source.
 * @returns {{ provider: string, model: string }|undefined} replay owner, when attributable.
 */
function replayOwner(message, route, poolProviderId) {
	if (message === null || typeof message !== 'object' || message.role !== 'assistant') return undefined;
	const source = message.source;
	if (source === null || typeof source !== 'object' || source.kind !== 'model') return undefined;
	if (source.provider !== poolProviderId) return undefined;
	const replay = source.replayState;
	if (replay === null || typeof replay !== 'object' || Array.isArray(replay)) return undefined;
	const response = replay.response;
	if (response === null || typeof response !== 'object' || Array.isArray(response)) return undefined;
	const kind = response.kind;
	const provider = nonEmptyString(response.provider);
	const responseModel = nonEmptyString(response.model);
	// Only the envelopes whose format this plugin knows are interpreted; any
	// other adapter's private state is left on the virtual identity and reaches
	// its adapter through the runtime's normal cross-adapter filter.
	if (kind === 'pi-ai') {
		if (provider === undefined || provider === poolProviderId) return undefined;
		const model = responseModel ?? nonEmptyString(source.model);
		return model === undefined ? undefined : { provider, model };
	}
	if (kind === 'deepseek-messages'
		&& responseModel !== undefined
		&& responseModel === route?.model
		&& nonEmptyString(route?.provider) !== undefined) {
		return { provider: route.provider, model: responseModel };
	}
	return undefined;
}

/**
 * Re-stamp pooled assistant messages in one request with their replay owner.
 *
 * A message is only eligible when the durable source still names the virtual
 * pool provider, so direct-provider history is not rewritten. Unchanged
 * messages are reused and the original array is returned when nothing moved;
 * the caller's messages and frozen objects are never mutated.
 *
 * @param {readonly object[]} messages - request messages from the pooled call.
 * @param {object} route - concrete candidate about to receive the call.
 * @param {string} poolProviderId - virtual route id from the live config.
 * @returns {readonly object[]} messages with replay ownership restored request-locally.
 */
export function retargetReplaySources(messages, route, poolProviderId) {
	if (!Array.isArray(messages) || nonEmptyString(poolProviderId) === undefined) return messages;
	let changed = false;
	const next = messages.map((message) => {
		const owner = replayOwner(message, route, poolProviderId);
		if (owner === undefined) return message;
		const source = message.source;
		if (source.provider === owner.provider && source.model === owner.model) return message;
		changed = true;
		return { ...message, source: { ...source, provider: owner.provider, model: owner.model } };
	});
	return changed ? next : messages;
}
