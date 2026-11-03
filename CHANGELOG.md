# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this
project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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

[Unreleased]: https://github.com/BruceZhang1993/dsh-model-pool/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/BruceZhang1993/dsh-model-pool/releases/tag/v0.1.0
