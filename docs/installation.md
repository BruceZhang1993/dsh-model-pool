# Installing dsh-model-pool

`dsh-model-pool` is a DeepSeek Harness bundle: one npm package that ships a Host half
(`dsh.bundle.patch` → `index.js` + `lib/`) and a browser half (`dsh.client` →
`client.js`). There is nothing to build and nothing to copy by hand — pick the install path
that matches how you run DSH, restart, and the plugin is live.

- Package: [`dsh-model-pool`](https://www.npmjs.com/package/dsh-model-pool) on
  registry.npmjs.org (current version `0.1.0`, MIT).
- Source: [github.com/BruceZhang1993/dsh-model-pool](https://github.com/BruceZhang1993/dsh-model-pool).
- DeepSeek Harness: [github.com/deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness).

## Requirements

| Requirement | Detail |
|---|---|
| DSH | DeepSeek Harness Desktop or the DSH CLI. The plugin is verified against the `0.2.x` Host generation (`@deepseek-ai/dsh-desktop-runtime` 0.2.1-rc.3). |
| Node.js | **>= 20** (`engines` in `package.json`). |
| Peer dependencies | `@deepseek-ai/dsh-llm` and `@deepseek-ai/schemastery` are provided by the Host; you do not install them yourself. |
| Build tooling | None. No bundler, no runtime dependencies — the browser half is a hand-written `window.__ModuleLoader__` module that only `require('react')`s. |

## DSH Desktop

1. Open the **plugin manager** in Settings.
2. Search the registry for `dsh-model-pool`.
3. Install it, then **restart DSH Desktop**.

The plugin manager resolves the package from npm, so there is no path or tarball to select.
Installing a specific version is a matter of picking `0.1.0` in the same dialog when the
manager offers versions.

## CLI profiles

`dsh plugin` installs into one profile. `web` is the usual profile name; substitute your own
if you use a different one.

```sh
# latest release
dsh plugin --profile web add dsh-model-pool

# pin the current release
dsh plugin --profile web add dsh-model-pool@0.1.0
```

What happens underneath: `dsh plugin` delegates to pnpm inside the profile directory, so the
package lands in that profile's `node_modules`, and it adds the package to
`dsh.profile.bundles` in the profile's `package.json` — that list is what makes DSH load the
bundle at startup. **Restart the profile afterwards**; a running profile does not pick up a
new bundle.

## Local checkout

For development, install the directory instead of the registry package:

```sh
dsh plugin --profile web add /absolute/path/to/dsh-model-pool
```

pnpm links the directory rather than copying it, so edits are picked up on the next restart
— no republish, no `npm pack`. Use the absolute path; a relative one is resolved against the
current shell directory and will not survive later restarts.

If you want the same checkout installed under both halves of DSH (Desktop and CLI), install it
in each target separately.

## Verify the install

1. **Settings → Model Pool** exists. It lists every pooled model with its provider count,
   thinking depths, per-route state badges, the strategy selector, and the peak/idle card.
2. The composer model picker contains a **Model Pool** provider; its models are the pooled
   ones, each with a thinking-depth menu.
3. Pick a pooled model and send a prompt. The composer dock shows the live route, for example
   `实际路由  workbuddy  deepseek-v4.1-flash  max  DeepSeek V4.1 Flash`.
4. Optional: a frozen or empty pool usually means no provider currently advertises models.
   Check the provider rows in Settings → Model Pool, and remember that `include` /
   `exclude` / `excludeModels` in `cordis.patch.yml` narrow what reaches the pool.

If the bundle is installed but the page does not show it, restart the profile or Desktop
first — the Host builds its plugin and route list at startup.

## Troubleshooting

**The bundle is not visible after `dsh plugin add`.**
Restart the profile. Then check the profile's `package.json`: `dsh-model-pool` must appear in
`dependencies`, and `dsh.profile.bundles` must list it. A package that is installed but not
listed in `dsh.profile.bundles` is a normal npm dependency, not a loaded bundle. Re-running
the `add` command repairs both in one step.

**The plugin is installed but there is no Settings → Model Pool entry and no picker row.**
Restart DSH, then open **Settings → Model Pool** directly to confirm whether the section is
there. If it is still missing, the Host did not load the bundle: verify the entry in
`dsh.profile.bundles`, confirm the Node.js version is 20 or newer, and check that the Host is
the `0.2.x` generation the plugin targets.

**The section renders but the pool has no models.**
Pool models come from the providers DSH has registered. Confirm your providers advertise
models, then review the `include`, `exclude` and `excludeModels` settings — an allowlist that
names one provider excludes every other one.

**The composer picker has no Model Pool row.**
The virtual route is registered at startup. Restart the profile; if a second plugin replaced
the model catalog, remove it and compare. Pooled models only appear when at least one
concrete provider contributes a model.

**Calls fail with a provider error.**
That is the pool forwarding the last attempt's failure: every candidate failed. Settings →
Model Pool shows each route's failure state and reason; **Reset health** clears the markers
after you fix the provider. A route inside its cooldown is skipped while others are
available, so a single failing provider does not break the pool.

**The holiday calendar shows "failed" or stays stale.**
Fetching is best-effort: routing keeps using the cached calendar, or the plain weekday rule
before the first successful sync. Check network access to jsDelivr (and the
`raw.githubusercontent.com` fallback) and press **Sync now** in the peak/idle card. Nothing
about the pool breaks while the calendar is unavailable.
