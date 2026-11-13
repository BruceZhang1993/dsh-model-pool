/**
 * The virtual provider adapter for `dsh-model-pool`.
 *
 * The adapter exists for one reason: `listProviders()` / `listModels()` /
 * `resolveModelInfo()` are the only surfaces the composer picker and Settings
 * read (`dsh-api-session-controller/lib/index.js:563-611`), and a route appears
 * in them only when an `LlmAdapter` claims it. Actual dispatch never reaches
 * this adapter — the `llm/stream` listener in `index.js` intercepts the request
 * first and forwards it to a concrete provider.
 *
 * ## Why this does not extend `LlmAdapter`
 *
 * A profile bundle's `@deepseek-ai/dsh-llm` can resolve to a different physical
 * copy (this profile links 0.1.7-rc.2 while the runtime is 0.2.1-rc.3), and the
 * registry is duck-typed: `prepareRoutes` only calls `providerInfo()` and
 * `providerRetryPolicy()`, and dispatch only calls `listModels()`,
 * `resolveModel()`, `prepareCall()` and `stream()`. Implementing the surface
 * directly removes a whole class of module-identity failure without weakening
 * the contract.
 *
 * `stream()` is therefore a programming error, not a fallback: reaching it
 * means the interceptor was not installed or named a different provider id.
 *
 * @module dsh-model-pool/lib/adapter
 */

/**
 * Build a plain `Error` carrying the provider-neutral failure facts the runtime
 * reads at its adapter boundary (`dsh-llm/lib/index.js:426-473`): an own
 * `failure` snapshot whose `code` equals the own `code`.
 * @param {string} message - human-readable summary.
 * @param {string} code - stable machine-routable failure class.
 * @returns {Error} the error to throw.
 */
function llmError(message, code) {
  const error = new Error(message);
  error.code = code;
  error.failure = { message, code };
  return error;
}

/**
 * Adapter serving one virtual pool route.
 */
export class PoolAdapter {
  /**
   * @param {() => object} snapshotOf - live pool snapshot reader.
   * @param {string} providerId - the virtual route this adapter owns.
   * @param {string} providerName - display name for that route.
   * @param {(model: object) => number|undefined} [contextOf] - live context-window
   *   resolver for one pool entry. The router supplies it so the advertised window
   *   follows the provider the next call would start on (cooldown gate, peak
   *   ranking, strategy); the snapshot value is the fallback.
   * @param {{
   *   maxTokensOf?: (model: object) => number|undefined,
   *   imagePricingOf?: (model: object) => object|undefined,
   *   imageTargetOf?: (model: object, image: object) => object|undefined,
   * }} [resolvers] - live per-route answers the runtime asks this adapter for.
   *   The registry calls `imageRequestPricing`/`imageRequestTarget` without an
   *   optional guard (`dsh-llm/lib/index.js:2053-2054`, `:2063-2064`), so the pool
   *   must implement the methods and delegate them to the route it would start
   *   on; `maxTokensOf` is the routed adapter's output-token default, which the
   *   Host reserves before compaction lets a request through.
   */
  constructor(snapshotOf, providerId, providerName, contextOf = undefined, resolvers = {}) {
    this.snapshotOf = snapshotOf;
    this.providerId = providerId;
    this.providerName = providerName;
    this.contextOf = contextOf;
    this.resolvers = resolvers;
  }

  /**
   * Describe the virtual route.
   * @param {string} provider - the route passed to `registerAdapter()`.
   * @returns {{ id: string, name: string }} display metadata.
   */
  providerInfo(provider) {
    return { id: provider, name: this.providerName };
  }

  /**
   * Use the runtime's normal retry policy.
   * @returns {undefined} always, meaning "no route-specific policy".
   */
  providerRetryPolicy() {
    return undefined;
  }

  /**
   * Report the routed adapter's image request pricing.
   *
   * `dsh-token-meter` asks the registry for this on every measurement
   * (`dsh-token-meter/lib/index.js:849`, `:891-894`) and the registry calls
   * `adapter.imageRequestPricing(...)` directly, so omitting the method does not
   * mean "no pricing" — it throws a `TypeError` and disables compaction for every
   * pooled call. The pool declares no pricing of its own: it answers with the
   * concrete route's declaration so retained images are priced the way the
   * provider will charge them.
   *
   * @param {string} provider - the virtual route.
   * @param {string} model - pool model id.
   * @returns {object|undefined} the routed adapter's pricing, or undefined.
   */
  imageRequestPricing(provider, model) {
    return this.resolvers.imagePricingOf?.(model);
  }

  /**
   * Resolve the routed adapter's image request target.
   *
   * Like {@link PoolAdapter#imageRequestPricing}, the registry calls this without
   * an optional guard; delegating keeps image projection correct when the pool
   * fronting an image-capable route is asked to size one.
   *
   * @param {string} provider - the virtual route.
   * @param {string} model - pool model id.
   * @param {object} image - the image attachment reference.
   * @returns {object|undefined} the routed adapter's target, or undefined.
   */
  imageRequestTarget(provider, model, image) {
    return this.resolvers.imageTargetOf?.(model, image);
  }

  /**
   * Advertise one pool entry per logical model.
   * @param {string} provider - the virtual route.
   * @returns {Promise<object[]>} pool models as `LlmModelInfo` values.
   */
  async listModels(provider) {
    const snapshot = this.snapshotOf();
    return snapshot.models.map((model) => ({
      provider,
      id: model.id,
      name: model.name,
      ...model.description === undefined ? {} : { description: model.description },
      ...model.inputModalities === undefined ? {} : { inputModalities: model.inputModalities },
    }));
  }

  /**
   * Resolve one pool entry to the union capability set.
   *
   * The pool advertises the union of its candidates' thinking depths and input
   * modalities, and the context window of the provider the next call would start
   * on. A depth some candidate cannot serve stays selectable and the router maps
   * it down to the nearest tier that candidate supports; the modality union lets
   * the resident pick a screenshot here instead of being told the model is
   * text-only because one candidate happens to be. `lib/router.js` then honours
   * each promise per request by skipping routes that cannot serve it.
   *
   * The context window is resolved live on every metadata read (`contextOf`):
   * the Host prices compaction pressure and renders the context meter from this
   * one number, so it must belong to the route the pool would actually pick, not
   * to its smallest sibling. A pool containing a 1M-token route must not compact
   * at a 200K route's threshold. The snapshot value remains the fallback when no
   * live route is available.
   *
   * `defaultMaxTokens` follows the same rule (`maxTokensOf`), because it is the
   * other half of the same budget: `dsh-compaction-basic` subtracts the output
   * reservation from the window before it prices pressure
   * (`dsh-compaction-basic/lib/index.js:757-758`, `:953-959`). A pool route that
   * omits it reserves zero completion tokens while the concrete adapter still
   * materializes its own default (256e3 for the DeepSeek providers,
   * `dsh-llm-deepseek/lib/index.js:450`), so the prompt is allowed to grow into
   * the space that completion needs and the provider answers 400.
   *
   * @param {string} provider - the virtual route.
   * @param {string} model - pool model id.
   * @returns {Promise<object>} resolved model info for the pool entry.
   */
  async resolveModel(provider, model) {
    const snapshot = this.snapshotOf();
    const entry = snapshot.models.find((candidate) => candidate.id === model);
    if (entry === undefined) {
      throw llmError(`model pool has no model "${model}"`, 'INVALID_MODEL_INFO');
    }
    // Live first, snapshot second: the router knows which provider is next, and
    // the snapshot only carries the static priority-order fallback.
    const contextWindow = this.contextOf === undefined
      ? entry.contextWindow
      : (this.contextOf(entry) ?? entry.contextWindow);
    const declaredMaxTokens = this.resolvers.maxTokensOf === undefined
      ? entry.defaultMaxTokens
      : (this.resolvers.maxTokensOf(entry) ?? entry.defaultMaxTokens);
    const defaultMaxTokens = Number.isSafeInteger(declaredMaxTokens) && declaredMaxTokens > 0
      ? declaredMaxTokens
      : undefined;
    return {
      provider,
      id: model,
      name: entry.name,
      ...entry.description === undefined ? {} : { description: entry.description },
      ...contextWindow === undefined ? {} : { context: { contextWindow } },
      ...defaultMaxTokens === undefined ? {} : { defaultMaxTokens },
      ...entry.reasoning === undefined ? {} : { reasoning: entry.reasoning },
      ...entry.inputModalities === undefined ? {} : { inputModalities: entry.inputModalities },
      ...entry.systemPromptUpdate === undefined ? {} : { systemPromptUpdate: entry.systemPromptUpdate },
    };
  }

  /**
   * Bind one generation of pool metadata to the eventual dispatch.
   * @param {string} provider - the virtual route.
   * @param {string} model - pool model id.
   * @param {AbortSignal} [signal] - cancellation for the metadata read.
   * @returns {Promise<{ model: object, stream: (options: object) => AsyncIterable<object> }>} the call handle.
   */
  async prepareCall(provider, model, signal) {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options),
    };
  }

  /**
   * Report that the interceptor did not run.
   * @returns {AsyncIterable<never>} never yields; the throw becomes a terminal
   *   `error` finish chunk at the runtime's adapter boundary.
   */
  async *stream() {
    throw llmError(
      `the model-pool route "${this.providerId}" was dispatched to its adapter; `
        + 'the routing listener is not active, so no concrete provider was selected',
      'NO_ADAPTER',
    );
  }
}
