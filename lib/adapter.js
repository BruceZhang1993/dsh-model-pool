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
   */
  constructor(snapshotOf, providerId, providerName) {
    this.snapshotOf = snapshotOf;
    this.providerId = providerId;
    this.providerName = providerName;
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
   * The pool advertises the union of its candidates' thinking depths, the union
   * of their input modalities, and the minimum context window: a depth some
   * candidate cannot serve stays selectable and the router maps it down to the
   * nearest tier that candidate supports, the minimum window keeps the request
   * inside every candidate's limit so failover cannot hit
   * `CONTEXT_WINDOW_EXCEEDED`, and the modality union lets the resident pick a
   * screenshot here instead of being told the model is text-only because one
   * candidate happens to be. `lib/router.js` then honours the modality promise
   * per request by skipping routes that cannot read the image.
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
    return {
      provider,
      id: model,
      name: entry.name,
      ...entry.description === undefined ? {} : { description: entry.description },
      ...entry.contextWindow === undefined ? {} : { context: { contextWindow: entry.contextWindow } },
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
