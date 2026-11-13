/**
 * Live-registry reader for `dsh-model-pool`.
 *
 * Enumerates every registered provider route and its models from the Host's
 * `llm` service, then folds them into one pool snapshot through the pure
 * grouping module. Per-provider failure isolation mirrors the shipped
 * `buildModelCatalog` (`dsh-api-session-controller/lib/index.js:563-611`):
 * one provider whose catalog throws must not hide the others.
 *
 * The reader also attaches the route-level capabilities the router and the
 * virtual adapter need (`inputModalities`, `systemPromptUpdate`, `toolUpdate`)
 * and folds them into pool-level aggregates. The fold is deliberately not uniform:
 * a capability the Host gates on *before* the call exists (`inputModalities`) is
 * the union so the pool does not look weaker than its candidates, while a
 * protocol mode every route must agree on (`systemPromptUpdate`) stays
 * conservative. See `lib/capabilities.js` for why.
 *
 * @module dsh-model-pool/lib/catalog
 */

import { buildPoolSnapshot } from './grouping.js';
import { foldInputModalities } from './capabilities.js';

/**
 * Enumerate one provider's models and their resolved metadata.
 * @param {object} llm - the live `llm` service.
 * @param {{ id: string, name: string }} provider - one registered route.
 * @returns {Promise<{ provider: object, models: object[] }>} enumerated models.
 */
async function enumerateProvider(llm, provider) {
  const listed = await llm.listModels(provider.id);
  const models = await Promise.all(
    listed.map(async (model) => {
      // `resolveModelInfo` is advisory: a route may advertise a model whose
      // exact metadata query fails. Keep the model with the advertised facts
      // rather than dropping it from the pool.
      let resolved;
      try {
        resolved = await llm.resolveModelInfo(provider.id, model.id);
      } catch {
        resolved = undefined;
      }
      const reasoning = resolved?.reasoning;
      const inputModalities = resolved?.inputModalities ?? model.inputModalities;
      return {
        id: model.id,
        name: model.name,
        ...model.description === undefined ? {} : { description: model.description },
        ...reasoning === undefined ? {} : { reasoning },
        ...resolved?.context?.contextWindow === undefined ? {} : { contextWindow: resolved.context.contextWindow },
        // The routed adapter's own output default, so the Host can reserve it
        // against the window (compaction) and the pool can cap a failover attempt
        // at that candidate's contract. Advisory like the rest of the resolved
        // facts: a route that does not disclose it simply carries none.
        ...resolved?.defaultMaxTokens === undefined ? {} : { defaultMaxTokens: resolved.defaultMaxTokens },
        ...inputModalities === undefined ? {} : { inputModalities: [...inputModalities] },
        ...resolved?.systemPromptUpdate === undefined ? {} : { systemPromptUpdate: resolved.systemPromptUpdate },
        ...resolved?.toolUpdate === undefined ? {} : { toolUpdate: resolved.toolUpdate },
      };
    }),
  );
  return { provider, models };
}

/**
 * Fold a capability across every candidate route.
 *
 * - `inputModalities`: the **union**, so the pool offers every input at least one
 *   candidate accepts. This is the capability the user is judged by: the runtime
 *   refuses an image prompt outright when the advertised set omits `image`
 *   (`dsh-api-session-controller: MODEL_DOES_NOT_SUPPORT_IMAGES`), so advertising
 *   the intersection made a model whose majority routes read images reject every
 *   upload because one candidate was text-only. The promise is kept by
 *   `lib/router.js`, which routes an image call only to image-capable routes.
 * - `systemPromptUpdate`: `'in-history'` only when every candidate declares it;
 *   otherwise absent, which makes the loop emit a leading system message that
 *   every route accepts.
 *
 * @param {object[]} routes - pool routes with their per-route capabilities.
 * @returns {{ inputModalities?: string[], systemPromptUpdate?: string }} aggregates.
 */
function foldCapabilities(routes) {
  const inputModalities = foldInputModalities(routes);
  const inHistory = routes.length > 0 && routes.every((route) => route.systemPromptUpdate === 'in-history');
  return {
    ...inputModalities === undefined ? {} : { inputModalities },
    ...inHistory ? { systemPromptUpdate: 'in-history' } : {},
  };
}

/**
 * Read the whole live registry into one pool snapshot.
 *
 * The virtual pool route itself is excluded: it must never become a candidate
 * of another pool, which would let a pooled call route back into the pool.
 *
 * @param {object} llm - the live `llm` service.
 * @param {object} config - plain pool configuration (see `docs/CONTRACT.md` §3.2).
 * @param {string} selfProviderId - the virtual route this plugin owns.
 * @returns {Promise<{ snapshot: object, failures: object[] }>} the pool snapshot.
 */
export async function readPoolSnapshot(llm, config, selfProviderId) {
  const providers = llm
    .listProviders()
    .filter((provider) => provider.id !== selfProviderId);

  const enumerated = await Promise.all(
    providers.map(async (provider) => {
      try {
        return { kind: 'group', group: await enumerateProvider(llm, provider) };
      } catch (error) {
        return {
          kind: 'failure',
          failure: {
            provider: provider.id,
            name: provider.name,
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    }),
  );

  const groups = enumerated.flatMap((item) => (item.kind === 'group' ? [item.group] : []));
  const failures = enumerated.flatMap((item) => (item.kind === 'failure' ? [item.failure] : []));

  const built = buildPoolSnapshot(
    {
      // `grouping` takes the flat registry shape: `{ id, name, models }`.
      providers: groups.map((group) => ({ ...group.provider, models: group.models })),
      modelGroups: config.modelGroups,
      providerOrder: config.providerOrder,
      include: config.include,
      exclude: config.exclude,
      excludeModels: config.excludeModels,
    },
    failures,
  );

  // Route-level capability lookup, keyed by concrete provider + model.
  const capabilities = new Map();
  for (const group of groups) {
    for (const model of group.models) {
      capabilities.set(`${group.provider.id}\u0000${model.id}`, model);
    }
  }

  const models = built.models.map((model) => {
    const routes = model.routes.map((route) => {
      const source = capabilities.get(`${route.provider}\u0000${route.model}`);
      return {
        ...route,
        ...source?.inputModalities === undefined ? {} : { inputModalities: source.inputModalities },
        ...source?.systemPromptUpdate === undefined ? {} : { systemPromptUpdate: source.systemPromptUpdate },
        ...source?.toolUpdate === undefined ? {} : { toolUpdate: source.toolUpdate },
      };
    });
    return { ...model, routes, ...foldCapabilities(routes) };
  });

  // The registry's own provider directory, in registration order. Settings uses
  // it to offer every provider by name instead of asking for raw ids.
  const directory = providers.map((provider, index) => ({
    id: provider.id,
    name: typeof provider.name === "string" && provider.name !== "" ? provider.name : provider.id,
    registrationIndex: index,
  }));

  return {
    snapshot: {
      providerId: selfProviderId,
      providerName: config.providerName,
      providers: directory,
      models,
      failures: built.failures,
      takenAt: Date.now(),
    },
    failures: built.failures,
  };
}
