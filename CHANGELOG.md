# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this
project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.1] - 2026-12-18

### Fixed

- Forwarded pool history now keeps its adapter-native replay identity. Assistant messages
  produced through the virtual route were stored with the pool's provider/model, so DSH's
  `forAdapter()` stripped every message's `replayState` when the router dispatched the
  concrete attempt. pi-ai then treated the transcript as foreign, dropped historical
  thinking blocks and sent only an empty `reasoning_content`, which DeepSeek thinking mode
  rejects with `The content[].thinking in the thinking mode must be passed back to the API.`
  Each attempt now re-stamps a request-local copy of pooled assistant messages to the
  producer recorded in the replay envelope (falling back to the matching route for
  provider-less DeepSeek Messages envelopes). Cross-provider history keeps its original
  producer so the runtime still withholds replay state across adapters; durable sessions
  and the caller's message array are never mutated.

## [0.2.0] - 2026-11-13

This release makes the pool's advertised context window follow the route the next call
would actually start on, hardens cold-start catalog refresh, completes the adapter surface
so compaction and the context meter keep working, and regroups the Settings page by function
with feature-gated sections.

### Added

- Route rows in Settings now keep the provider's full last-error text beside the short
  failure code. The reason line and the state badge expose it as a native tooltip — local
  timestamp, code and complete message — and the text and timestamp survive a recovery, when
  the code itself clears.

### Fixed

- Pooled models no longer derive their advertised context window from their smallest
  candidate. The advertised window is now the real window of the route the next call would
  start on, resolved from the live cooldown gate, peak/idle ranking and strategy. The Host
  prices compaction and the context meter from this one number, so the old minimum made a
  1M-token route compact at a 200K sibling's threshold even when the next call would run on
  the 1M route.
- A cold start could miss providers that registered after the first catalog read began:
  refresh requests arriving while a read was in flight were merged into it and dropped. A
  coalescing queue now reruns once after any mid-read request, and a pass with failed
  providers is retried after 500 ms / 1.5 s / 4 s (at most three times, reset by a clean pass
  or an explicit refresh), so a transient startup listing failure no longer hides a provider
  until a manual refresh.
- The pool route now implements the whole `LlmAdapter` surface. It was missing
  `imageRequestPricing` and `imageRequestTarget`, and the runtime calls both without an
  optional guard, so `dsh-token-meter.measure()` threw `TypeError` on every step. That
  silently disabled pressure compaction, made `/compact` fail with
  `...adapter.imageRequestPricing is not a function`, and prevented
  `CONTEXT_WINDOW_EXCEEDED` recovery — a long session grew until the provider rejected the
  request. Both methods now delegate to the route the next call would start on.
- The same route now advertises the routed adapter's `defaultMaxTokens`, and every failover
  attempt is capped at its own candidate's output default. Compaction reserves that budget
  against the context window again instead of reserving zero while the DeepSeek adapters
  still materialized their own 256e3 completion cap, which left the prompt free to grow past
  the real prompt ceiling.

### Changed

- The Settings page is now laid out as functional groups instead of a flat run of cards:
  routing (strategy and failover together), the peak/idle schedule, provider priority,
  pool composition (merged groups and the pool inventory) and runtime diagnostics. A
  switch that is off hides the settings that only describe it — turning the peak/idle
  schedule off removes the time zone, windows, weekdays, holiday calendar, make-up dates
  and period rankings from the page; turning automatic holiday sync off removes the
  fetched-calendar panel and leaves the manual date lists in place. Manual corrections stay
  folded behind a disclosure.
- That window is resolved on every metadata read, so a `providerOrder` edit, a peak/idle
  boundary or a route entering cooldown is reflected without a restart. A preferred route
  that declares no window falls back to the first priority-ordered candidate that does;
  per-route windows still appear in Settings.
- `CONTEXT_WINDOW_EXCEEDED` no longer counts as a health failure: a failover attempt that
  does not fit a smaller route is a request-size mismatch, not an unavailable provider, and
  the pool tries the next candidate.

## [0.1.1] - 2026-11-03

Release pipeline only — the plugin's behaviour is unchanged from 0.1.0.

### Changed

- Release publishing now uses npm **Trusted Publishing** (OIDC) instead of an `NPM_TOKEN`
  secret: the workflow declares `id-token: write`, upgrades npm to a Trusted-Publishing
  capable version, and authenticates the publish with a short-lived OIDC credential plus a
  provenance attestation.
- Documented the one-time trusted-publisher setup, the first-publish exception (npm requires
  the package to exist before a trusted publisher can be configured — `0.1.0` was
  bootstrapped with a one-off token) and how to publish an existing tag without moving it.

## [0.1.0] - 2026-11-03

First public release. `dsh-model-pool` aggregates every registered provider's models into
one model pool: you pick a pooled model once and a configurable strategy routes each call to
a concrete provider, with failover, thinking-depth selection and unavailable-route markers.

### Added

- One virtual provider route (`model-pool`) built from the union of every registered
  provider's models, grouped by normalized model name, so pooled models appear in the
  ordinary composer picker with their thinking-depth menus.
- Six routing strategies: `priority`, `round-robin`, `weighted-random`, `least-used`,
  `fastest` (EWMA of time-to-first-chunk) and `cheapest`. All are stable, with the provider
  priority order as the common tie-break.
- Sticky sessions (on by default): a conversation keeps the route that served its first
  call, failover moves the pin to the route that actually answered, a different pooled model
  starts fresh, and conversations that never select the pool are untouched.
- Peak / idle provider ranking (`peakProviderOrder`, `offPeakProviderOrder`) as an overlay
  on `providerOrder`: the six strategy ids are unchanged, and a policy with no ranking
  configured is inert.
- A fetched Chinese statutory holiday calendar (`holiday-cn`), cached at
  `$DSH_HOME/model-pool/calendar.json` and refreshed in the background. No date is ever
  entered by hand, and the network can never break routing: a failed fetch keeps the cache,
  and before the first successful sync the plain weekday rule applies.
- Live period reporting in Settings and over `/api/model-pool/state`: the current peak/idle
  period, the local date and time, the configured windows, and when the period next flips.
- Thinking-depth union across a pool's candidates, mapped to the nearest tier the target
  route actually supports instead of failing with `UNSUPPORTED_REASONING_EFFORT`, plus the
  minimum context window across candidates.
- Input-modality union with per-call narrowing: an image-carrying call is filtered to
  image-capable routes before the strategy, cooldown and sticky layers run, so the pool's
  advertised image support is honoured rather than merely declared.
- Per-route health registry with `ok` / `degraded` / `unavailable` / `unknown` states,
  failure codes and a cooldown window. Failover happens only while no content has reached
  the consumer; `maxAttempts` bounds the candidates tried, and `fallback: false` turns the
  pool back into a single route.
- Settings → Model Pool page: strategy selector, behaviour switches, peak/idle card with the
  live period and calendar sync status, provider-priority editor, merged-group editor,
  per-model rows with aggregate and per-route states, refresh and reset-health buttons.
- Composer dock badge showing the live route of the current session — provider, concrete
  model id, thinking depth and pool model — settled before the terminal chunk and excluding
  session-title and compaction calls.
- `modelGroups`: merge the same logical model across provider-specific ids, with
  concrete-id, `provider/model` and glob selectors matched first-come. `merge: true` claims
  routes away from their single-id rows; `merge: false` adds a curated pool alongside them.
  Two groups ship by default (`DeepSeek V4.1 Flash`, `GLM 5.3 Flash`).
- Bilingual UI locale (`en` / `zh`) and plugin icon.
- HTTP state API under `/api/model-pool`: `state`, `session`, `refresh`,
  `reset-health` and `refresh-calendar`.
- A dependency-free `node --test` suite (316 tests) covering grouping, strategies, health,
  effort mapping, input capabilities, peak periods and the holiday calendar.

### Documented

- README with install paths, usage, strategy semantics, the full configuration reference and
  the mechanism behind the pool.
- [`docs/CONTRACT.md`](https://github.com/BruceZhang1993/dsh-model-pool/blob/master/docs/CONTRACT.md)
  — verified Host API evidence and the module contract the code is written against.
- [`docs/installation.md`](https://github.com/BruceZhang1993/dsh-model-pool/blob/master/docs/installation.md) — install, verify and troubleshooting
  guide.
- [`docs/releasing.md`](https://github.com/BruceZhang1993/dsh-model-pool/blob/master/docs/releasing.md)
  — tag-driven release process and the one-time `NPM_TOKEN` setup.
- Simplified Chinese translations of the README and both guides.

[Unreleased]: https://github.com/BruceZhang1993/dsh-model-pool/compare/v0.2.1...HEAD
[0.2.1]: https://github.com/BruceZhang1993/dsh-model-pool/releases/tag/v0.2.1
[0.2.0]: https://github.com/BruceZhang1993/dsh-model-pool/releases/tag/v0.2.0
[0.1.1]: https://github.com/BruceZhang1993/dsh-model-pool/releases/tag/v0.1.1
[0.1.0]: https://github.com/BruceZhang1993/dsh-model-pool/releases/tag/v0.1.0
