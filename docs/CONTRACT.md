# dsh-model-pool — internal contract

Authoritative design for the plugin. Every module in this repo codes to this file.
Verified against the live Host (`@deepseek-ai/dsh-desktop-runtime` 0.2.1-rc.3) and the
installed bundles under `app.asar/dsh/node_modules/@deepseek-ai/`.

## 0. What the plugin does

The Host's `llm` service exposes **provider routes** (`deepseek-account`, `workbuddy`,
`workbuddy-global`, …), each advertising a **model catalog**. The same logical model is
often served by several providers (`deepseek-v4-pro` exists on both `deepseek-account`
and `workbuddy`).

`dsh-model-pool` registers **one extra virtual provider route** (`providerId`, default
`model-pool`) whose models are the **union of every registered provider's models, grouped
by normalized model name**. Selecting `model-pool / <name>` in the ordinary composer
picker therefore selects *the pool*, and the pool decides which concrete
`provider + model` serves the call according to a configured strategy.

```
user picks  model-pool / deepseek-v4-pro  (thinking depth: high)
                 │
   llm/stream waterfall listener  ──►  PoolRouter.pick()
                 │                       ├─ strategy: priority | round-robin | weighted-random
                 │                       │            | least-used | fastest | cheapest
                 │                       ├─ health gate (skip cooled-down routes)
                 │                       └─ effort mapping (high → target's nearest tier)
                 ▼
   ctx.llm.stream({ provider: 'workbuddy', model: 'deepseek-v4-pro', reasoningEffort: 'high' })
                 │
                 └─ failover: if the attempt fails before any content chunk, try the next candidate
```

## 1. Mechanism (verified)

| Fact | Evidence |
|---|---|
| `ctx.llm.registerAdapter(providers, adapter)` registers routes; `LlmAdapter` is the base class | `dsh-llm/lib/index.js:1842`, `:1670` |
| `listModels(provider)` → `LlmModelInfo[] = {provider,id,name,description?,inputModalities?}`; validated strictly | `:2086-2101` |
| `resolveModel(provider,model,signal)` → `{provider,id,name,description?,context?,defaultMaxTokens?,inputModalities?,systemPromptUpdate?,toolUpdate?,reasoning?}` | `:2111-2163` |
| `reasoning = { efforts: [{id,name,description?}], defaultEffort? }`, efforts must be non-empty and unique | `:2142-2162` |
| `prepareCall(config, signal, configure?)` validates `reasoningEffort` against the route's own model info → `UNSUPPORTED_REASONING_EFFORT` | `:2177-2261` |
| `streamWithRegistration` = `ctx.waterfall(this, 'llm/stream', options, () => adapterStream(...))` — **a listener may return its own stream and the adapter never runs** | `:2396-2398` |
| The waterfall runs *before* `adapterStream`, so a listener sees the request **before** file/image/tool projection | `:2396-2398` vs `:2309-2349` |
| `forAdapter()` strips `replayState` from assistant messages whose historical provider is owned by another adapter — correct for a proxy route | `:2268-2289` |
| A stream always ends with exactly one terminal `finish` chunk: `{kind:'stop'|'max-tokens'|'error'|'aborted', failure?}` | `dsh-llm/README.md` §Failures |
| `llm/adapters-updated` is a payload-free `emit` — consumers re-read `listProviders()`/`listModels()` | `cordis_inspect_query Event` |
| `session/modelCatalog` is what the composer picker and Settings read; it is built from `ctx.llm.listProviders()` + `listModels` + `resolveModelInfo` | `dsh-api-session-controller/lib/index.js:563-611` |
| **Image admission is gated on the advertised `inputModalities`**: `session.prompt` refuses a prompt carrying an image with `MODEL_DOES_NOT_SUPPORT_IMAGES` when the resolved set exists and omits `image` | `dsh-api-session-controller/lib/index.js:764` (and the identical `lib/types/commands.js:311`) |
| `adapterStream` projects images to placeholders *only* when the route's `inputModalities` exists and omits `image` | `dsh-llm/lib/index.js:2311` |
| Volatile Config fields arrive in `apply()` as refs with `.get()`; `.set()` does **not** exist on the ref | `cosmokit/lib/index.js:102-113` |
| Settings writes reach live refs through the Loader without a remount | `cordis-plugin-loader/lib/index.js:391-425` |
| Same-origin plugin HTTP routes: `ctx.inject(['webServer'], …)` then `webServer.register({kind,path,handler})` | `dsh-host-webserver` service contract; `dsh-better-sidebar/lib/index.js:9336` |
| Browser half must fetch its own routes against the **page** base (`document.baseURI`), not the injected transport origin | `dsh-better-sidebar/lib/client.js:1180-1220` |

### Why a waterfall listener, not only the adapter

`adapterStream` projects files→text, images→placeholders and developer messages *before*
calling the adapter. Doing the routing inside the adapter would run that projection twice
and could drop tool-addition history. The listener intercepts the raw request, so the inner
`ctx.llm.stream()` performs exactly one correct projection for the real target route.

The adapter is still registered because it is the only way to make the pool appear in
`listProviders()` / `listModels()` / `resolveModelInfo()` — i.e. in the picker.

## 2. Modules and ownership

| File | Owner | Responsibility |
|---|---|---|
| `docs/CONTRACT.md` | Lead | this file |
| `package.json`, `cordis.patch.yml` | Lead | manifest + bundle patch |
| `index.js` | Lead | Config schema, adapter, router wiring, HTTP routes, lifecycle |
| `lib/catalog.js` | Lead | read the live registry into a pool snapshot |
| `lib/adapter.js` | Lead | `LlmAdapter` subclass for the virtual route |
| `lib/capabilities.js` | Lead | pure input-modality union, per-request route filter |
| `lib/strategies.js` | **pool-logic** | pure candidate ordering per strategy |
| `lib/health.js` | **pool-logic** | pure availability/cooldown registry |
| `lib/effort.js` | **pool-logic** | pure reasoning-effort union + rank mapping |
| `lib/grouping.js` | **pool-logic** | pure provider/model grouping into pools |
| `test/*.test.mjs` | **pool-logic** | `node --test` unit tests |
| `client.js` | **client-ui** | `settings.section` page |
| `locale/en.json`, `locale/zh.json`, `icon.svg` | **client-ui** | display metadata + row copy |
| `README.md` | Lead | user docs |

**Disjoint write scopes.** No teammate writes another's files.

## 3. Data shapes

### 3.1 Registry snapshot (`lib/catalog.js` → `PoolSnapshot`)

```ts
interface PoolModel {          // one logical model = one virtual model id
  id: string                   // normalized pool id, e.g. 'deepseek-v4-pro'
  name: string                 // display name, first candidate's name
  description?: string         // 'N providers' summary
  reasoning?: { efforts: Effort[]; defaultEffort?: string }   // UNION across candidates
  contextWindow?: number       // MIN across candidates (conservative)
  inputModalities?: string[]   // UNION across candidates ('text' first) — what the
                               // Host lets the user attach; see §3.2
  systemPromptUpdate?: 'in-history'  // only when EVERY candidate declares it
  routes: PoolRoute[]          // ordered candidates
}

interface PoolRoute {
  provider: string             // concrete registered route
  model: string                // concrete model id on that route
  name: string
  priority: number             // 0 = highest (config providerOrder, else registration order)
  weight: number               // >=1, for weighted-random
  reasoning?: { efforts: Effort[]; defaultEffort?: string }
  contextWindow?: number
  inputModalities?: string[]   // this route's OWN set; absent = not declared
  systemPromptUpdate?: 'in-history'  // this route's own declaration
  toolUpdate?: string
}

interface PoolSnapshot {
  providerId: string
  providerName: string
  models: PoolModel[]
  failures: { provider: string; name: string; message: string }[]  // provider catalog failures
  takenAt: number
}

interface Effort { id: string; name: string; description?: string }
```

### 3.2 Config (all fields `.volatile()`)

```ts
{
  providerId:    string   = 'model-pool'
  providerName:  string   = 'Model Pool'
  strategy:      'priority' | 'round-robin' | 'weighted-random' | 'least-used' | 'fastest' | 'cheapest'
                          = 'priority'
  fallback:      boolean  = true      // try the next candidate when an attempt fails before content
  skipUnavailable: boolean = true     // skip routes inside their cooldown window
  cooldownMs:    number   = 60_000    // how long a failed route stays cooled down
  maxAttempts:   number   = 3         // upper bound on candidates tried per call
  include:       string[] = []        // provider allowlist; empty = every provider
  exclude:       string[] = []        // provider denylist
  excludeModels: string[] = []        // model-id denylist (substring or exact)
  providerOrder: string[] = []        // provider ids, highest priority first
  modelGroups:   {
    id?: string                     // pool id; defaults to `name`
    name: string
    models: string[]                // selectors: concrete id, provider/model, normalized id
    merge?: boolean = true          // true = claim routes away from their single-id pools
    strategy?: string
  }[] = []
                                      // merged groups: one row per logical model even when
                                      // each provider uses a different id
}
```

**Group selector semantics.** Each `models` entry is matched against the concrete model
id, the `provider/model` pair, and the normalized pool id; `*` and `?` glob wildcards are
allowed on all three. A group with `merge: true` claims its routes, so those routes leave
their natural single-id pools and a pool left without routes disappears. `merge: false`
keeps the natural pools and adds an extra curated pool; if its id collides with a natural
pool the natural pool keeps the bare id and the group gets a `-2` suffix. Claims are
first-come: a route is taken by the first matching group, and a later group silently gets
nothing from it.

**Sticky routing.** `sticky` (default `true`) makes `candidatesFor` move the session's
remembered route to the front of the strategy's ordering. The binding is read from the same
`Router.sessions` map the composer dock uses (conversation calls only), keyed by
`options.sessionId`, and is matched
by `provider` **and** `providerModel` so a re-selected model cannot inherit it. It only
reorders candidates: failover, cooldown skipping and `maxAttempts` behave exactly as
before, so a dead pin is stepped over rather than forcing a failure.

**Per-session route record.** `Router.recordSession(sessionId, model, route, effort)` keeps
the last route that produced content for one session, keyed by `GenerateOptions.sessionId`
(a field of the real `GenerateOptions`, so no extra plumbing is needed). It is written only
after an attempt succeeds, so failover records the provider that actually answered. The map
is bounded at 50 entries, evicting by recency. `GET /api/model-pool/session?id=` serves one
entry (or `{ route: null }`), which is what the composer dock polls; `/state` also carries
the whole list.

Two rules keep that entry honest:

- **Settled before the terminal chunk.** The record is written inside `attempt()`, right
  before it yields the terminal `finish` chunk, not after `route()`'s `yield*` returns. An
  `llm/stream` wrapper above the pool (an answer-rewriting middleware, for instance) may stop
  at `finish` and close the iterator without draining it, which would skip everything after
  the last `yield`. Settling first makes the observation independent of the consumer.
- **Only conversation calls count.** Calls carrying `GenerateOptions.purpose`
  (`session-title`, `compaction`) share the session's pooled route but choose their own effort
  — typically `off`, which a route without an `off` tier maps to its cheapest tier. They are
  recorded in `/state`'s `recent` rail with their purpose, but they never overwrite the
  session's route, effort or sticky pin; otherwise a title call could report `Low` for a
  conversation the user ran at `High`.

**Provider directory.** `snapshot.providers` is `{ id, name, registrationIndex }[]` in
registry order, and every `PoolRoute` carries `providerName` when the registry reports one.
Settings uses this to offer providers by name instead of asking for ids. A registered
provider that advertises no models is still listed; only the pool rows depend on models.

**Input modalities: union, then filter.** `inputModalities` is the one capability the Host
reads *before* the call exists — `session.prompt` refuses an image upload outright when the
selected model's advertised set omits `image`
(`dsh-api-session-controller/lib/index.js:764`). The pool therefore advertises the **union**
of its candidates' modalities (`foldInputModalities`), because the intersection made a model
whose majority routes read images reject every screenshot whenever a single candidate was
text-only — a real case: `deepseek-v4.1-flash-sg` on `workbuddy-global` declares
`['text']` while the other four `deepseek-v4.1-flash` routes declare `['text','image']`.

The union is a promise, and `lib/router.js` keeps it: `route()` derives
`requiredModalities(options.messages)` and `candidatesFor(cfg, model, now, sessionId, required)`
narrows the candidate list with `filterByModalities` **before** the strategy, cooldown and
sticky layers run. A text-only call keeps every candidate. An image call can only land on an
image-capable route.

Three rules keep this honest:

- **Undeclared means text-only when an image is involved.** A route reporting no
  `inputModalities` is not evidence of support; routing a screenshot into it risks the
  provider rejecting the whole call, whereas the reverse is the bug being fixed.
- **The filter never empties a non-empty list.** If a stale snapshot leaves nothing capable,
  `filterByModalities` returns the unfiltered list so the runtime's own
  `projectImagesForTextModel` degrades the image to a placeholder instead of failing the call.
- **A cooling image route outranks a healthy text-only one.** The filter runs before the
  cooldown layer, so an image call whose only capable route is cooling down still attempts
  it. A route that may have recovered beats a route that provably cannot see the screenshot;
  the alternative silently answers from a placeholder the user never agreed to.
- **The decision is visible.** `/state`'s `lastInbound.requiredModalities` reports what the
  most recent pooled request actually carried, so an exclusion is explainable rather than
  looking arbitrary.

**Provider priority.** `providerOrder` ranks providers by listed index. Providers absent
from the list keep registration order behind the listed ones (`1000 + registrationIndex`),
so a partial list is valid. An unregistered id is simply never matched.

`providerId` and `providerName` changes require a remount; the router tolerates a stale
registration by comparing against the live value on every read.

### 3.3 Health record (`lib/health.js`)

```ts
type HealthState = 'ok' | 'degraded' | 'unknown' | 'unavailable'

interface HealthEntry {
  provider: string
  model: string
  state: HealthState
  reason?: string        // failure code or message
  failures: number       // consecutive failures
  successes: number      // total successes
  lastErrorAt?: number
  lastOkAt?: number
  cooldownUntil?: number
  latencyMs?: number     // EWMA of time-to-first-chunk
  uses: number           // times routed
}
```

`HealthRegistry` is a plain class, no I/O:
`recordSuccess(provider, model, latencyMs)`, `recordFailure(provider, model, reason, now)`,
`statusOf(provider, model, now, cooldownMs)`, `isAvailable(...)`, `entries()`.

### 3.4 Strategy contract (`lib/strategies.js`)

```ts
order(strategy, candidates, ctx) -> PoolRoute[]
// ctx = { now, health, roundRobinState, stats, weights }
```

Pure: no I/O, no mutation of `candidates`. Must be **stable** for equal keys and must
never drop a candidate (ordering only; the health gate lives in the router).

### 3.5 Peak / idle periods (`lib/peak.js`)

The `priority` strategy can rank providers differently depending on whether the
current moment is a **peak** or an **idle** period. This is an *overlay* on
`providerOrder`, never a seventh strategy: the six strategy ids are unchanged, and a
config that sets no peak ranking behaves exactly as before.

#### Default policy

| Aspect | Default |
|---|---|
| Time zone | `Asia/Shanghai` (北京时间) |
| Peak days | Monday–Friday (ISO 1–5) |
| Peak windows | `09:00-12:00`, `14:00-18:00` local |
| Peak exclusions | Chinese statutory holidays (全体公民放假的节日) |
| Everything else | **idle** — weekends all day, holidays all day, weekdays outside the windows |

A Beijing Friday 19:00, any Saturday, and any statutory holiday are all idle.

#### Module contract

```ts
periodAt(now, config)        -> 'peak' | 'offPeak'
describePeriod(now, config)  -> {
  period, at, timeZone, date, weekday, minuteOfDay,
  enabled, peakDay, holiday, makeupWorkday,
  windows: { start, end, label }[],
  weekdays: number[],
  nextChangeAt: number | null,        // next moment the period actually flips
  nextPeriod: 'peak' | 'offPeak' | null
}
priorityRanking(period, config) -> string[] | undefined
rankOf(ranking, provider, priority) -> number
parsePeakWindow(text)        -> { start, end, label } | undefined
parsePeakWindows(raw)        -> { start, end, label }[]   // sorted + merged
parsePeakWeekdays(raw)       -> number[]                  // 1..7, sorted
parseDateSet(raw, fallback)  -> Set<string>               // 'YYYY-MM-DD'
normalizePeakConfig(config)  -> normalized bag
resolveTimeZone(raw)         -> usable IANA zone
wallClock(now, timeZone)     -> { date, weekday, minuteOfDay, secondOfMinute, timeZone }
isDateString(value)          -> boolean
PEAK / OFF_PEAK / DEFAULT_PEAK_TIME_ZONE / DEFAULT_PEAK_WINDOWS /
DEFAULT_PEAK_WEEKDAYS / CHINA_STATUTORY_HOLIDAYS / CHINA_MAKEUP_WORKDAYS
```

Rules the module must hold:

- **Pure.** No timers, no I/O, no host services; `now` is always an argument. An absent
  or unparsable time zone falls back to `Asia/Shanghai` instead of throwing.
- **Absent vs empty.** An absent (`undefined`/`null`) list means *the default*; an
  explicitly empty list means *empty* — no windows or no weekdays ⇒ never peak, an empty
  holiday list ⇒ no holidays. That is what makes "clear every holiday" expressible.
- **Idempotent parsing.** Windows are parsed, sorted and merged; unusable strings are
  dropped, never fatal. Weekdays are de-duplicated, filtered to 1..7 and sorted.
- **`nextChangeAt` flips the period.** Boundaries that leave the period unchanged are
  stepped over (Friday 19:00 → Monday 09:00, not Saturday 00:00). `null` when the
  feature is disabled or no flip is found within the lookahead, which is 16 days — sized
  for the longest idle run in the Chinese calendar (the 2026 Spring Festival closes
  2026-02-15..02-23, putting the next peak 11 days past the last working Friday).
- **Holiday precedence.** A statutory holiday beats everything; a make-up workday beats the
  weekday rule, so a working Saturday is peak. The two facts answer different questions —
  "the State Council closed" vs "the State Council opened a Saturday" — and a date cannot be
  both, so the closed reading wins. Make-up workdays arrive **from the calendar, not from a
  setting**: 2026-10-10 is a real working Saturday, so it is peak inside the normal windows
  while every other Saturday is idle. `peakMakeupWorkdays` only adds extra dates of your own.
- **Holidays are fetched, not typed.** `peakHolidays` is no longer a hand-maintained list. See
  §3.6: the Host pulls the official calendar from `holiday-cn` and caches it.

#### Config fields (all `.volatile()`)

```ts
{
  peakEnabled:          boolean  = true
  peakTimeZone:         string   = 'Asia/Shanghai'
  peakWindows:          string[] = ['09:00-12:00', '14:00-18:00']
  peakWeekdays:         number[] = [1,2,3,4,5]
  peakMakeupWorkdays:   string[] = []   // extra 调休上班日 on top of the fetched ones
  peakProviderOrder:    string[] = []   // ranking during peak; empty ⇒ inert
  offPeakProviderOrder: string[] = []   // ranking during idle; empty ⇒ inert
  // calendar sync, §3.6
  holidaySync:          boolean  = true
  holidaySource:        string   = 'holiday-cn'   // or a custom URL / 'off'
  holidayUrlTemplate:   string   = ''             // '{year}' placeholder; empty ⇒ source default
  holidayCacheDays:     number   = 30             // refetch when the cache is older
  holidayUpdateDays:    number   = 7              // background refresh cadence
  holidayOverride:      string[] = []             // manual dates, layered ON the fetched set
}
```

`peakHolidays` is **gone** from the config: the calendar is data, not a setting. An
operator who needs a one-off correction uses `holidayOverride`, which is merged on top of
whatever the fetch produced, so a manual date survives every background refresh.

#### How the router applies it

`Router.candidatesFor` resolves the period **once per call** from the single `now` it
already computes, then:

1. reads `priorityRanking(period, cfg)` — `undefined` means the feature is inert and
   nothing changes;
2. otherwise re-sorts the candidates by `rankOf(ranking, provider, priority)`, which
   puts listed providers first in ranking order and unlisted providers behind them in
   their existing `priority` order — so a partial ranking is valid, exactly like
   `providerOrder`;
3. **before** handing the list to `order(...)`, so each strategy keeps its own key and
   inherits the period order as its stable tie-break. Only `priority` is a plain
   passthrough.

`Router.periodOf(now)` returns the resolved period plus the ranking it used, and both
ride on the routing record (`/state.recent`, and the decision entry) so Settings can
show *why* a provider was chosen. `/state.period` carries the live `describePeriod`
payload, which is also what the Settings card renders.

## 3.6 Holiday calendar sync (`lib/holiday-calendar.js`)

The Chinese statutory calendar cannot be derived from a rule — the State Council shifts
workdays around every year. It is therefore **fetched** from a maintained dataset and cached
locally. No human types dates.

### Source

`holiday-cn` (NateScarlet, MIT) — one JSON document per year, generated from the State
Council notice and shipped with the URL of that notice (`papers`):

```
https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/{year}.json
https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/{year}.json   // fallback
```

```jsonc
{
  "year": 2026,
  "papers": ["https://www.gov.cn/zhengce/zhengceku/202511/content_7047091.htm"],
  "days": [
    { "name": "元旦", "date": "2026-01-01", "isOffDay": true },   // 法定节假日
    { "name": "元旦", "date": "2026-01-04", "isOffDay": false }  // 调休上班日
  ]
}
```

Verified: the fetched 2025 and 2026 tables reproduce the previously hard-coded list
date-for-date (2025: 28 off-days / 5 make-up days; 2026: 33 / 6).

**A year missing from the dataset is normal, not an error** — the State Council publishes
the next year's notice in November. Before that the dataset answers either 404 or `200` with an
empty `days` array (verified: 2027 returns the latter today). Both mean "not published": the
year is reported in `pendingYears`, is deliberately **not** recorded as loaded, and is re-asked
on every sync — so the November publication lands on the next cycle instead of waiting for the
cache to age out. The lookup falls back to "not a holiday", the correct conservative reading.

### Module contract (`lib/holiday-calendar.js`, pure except for one injectable fetcher)

```ts
DEFAULT_SOURCE_URLS = { 'holiday-cn': [...jsdelivr, ...raw.githubusercontent] }

parseSourceDocument(raw)         -> { year, papers, days: [{date, name, isOffDay}] }
                                   // throws on a shape it cannot trust
toCalendar(days)                 -> { holidays: string[], makeupWorkdays: string[] }
mergeCalendars(...cals)          -> { holidays, makeupWorkdays }   // union, sorted
buildUrl(template, year, source) -> string
mergeOverride(cal, override)     -> cal      // manual dates win, added on top
needsRefresh(meta, now, opts)    -> boolean  // stale by age, or a live year unfetched

class HolidayCalendar
  constructor({ dir, urls, logger, fetchImpl, now })
  status({ cacheDays, year })
                  -> { years, pendingYears, fetchedAt, source, stale, lastError,
                       holidayCount, makeupCount, papers,
                       currentYear, currentHolidayCount, currentMakeupCount }
  // `years`/`holidayCount`/`makeupCount` stay the WHOLE loaded set: routing uses all
  // of it (the 16-day lookahead crosses a New Year). `currentYear` and its two counts
  // describe one year only — the one `options.year` names, defaulting to the calendar
  // year of `now()`. Settings shows the current-year triple, because a reader wants to
  // know "is today's calendar right", not how much history is cached.
  ready()         -> boolean       // at least one year loaded from cache
  holidays()      -> Set<string>
  makeupWorkdays()-> Set<string>
  refresh({ force, years })  -> Promise<status>   // cached-first; network only when stale
```

Rules:

- **Cached first, network second.** `refresh()` reads `<dir>/calendar.json` before any
  request; a cache younger than `holidayCacheDays` is used as-is unless `force`. Routing
  must never block on the network, so the router only ever reads the in-memory snapshot.
- **Never throw into routing.** A failed fetch with a usable cache keeps the cache and
  records `lastError`; a failed fetch with no cache yields an empty calendar (every day
  non-holiday) rather than an exception.
- **Same-day revalidation is bounded.** `holidayUpdateDays` is the background cadence; a
  process that restarts more often than that still answers from cache.
- **Override is additive.** `holidayOverride` is layered on top of the fetched set in the
  router's config read, so it cannot be clobbered by a refresh.

## 4. HTTP API (Host → browser)

Base path `/api/model-pool`, registered as one `kind: 'prefix'` route when `webServer`
exists. Every response is JSON.

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/api/model-pool/state` | – | `{ snapshot, health, config, period, calendar, recent, sessions, lastInbound, version }` |
| GET | `/api/model-pool/session?id=` | – | `{ sessionId, route }` for the composer dock |
| POST | `/api/model-pool/refresh` | – | state; re-reads the provider catalog |
| POST | `/api/model-pool/reset-health` | – | state; clears route health |
| POST | `/api/model-pool/refresh-calendar` | – | state; forces a holiday-calendar sync |

`/state.calendar` carries the status above. The Settings card renders **this year**
(`currentYear`, `currentHolidayCount`, `currentMakeupCount`); the whole-set fields stay in
the payload for diagnostics and for anything that needs the full picture.

`GET /state` never throws: a catalog read failure returns
`{ snapshot: null, error: { message } }` with HTTP 200 so the page can render a reason.

Writes go through the browser's `ctx.configForms` service (the sanctioned path), **not**
through HTTP.

## 5. Client UI

One `settings.section` entry, id `model-pool`, order `45`, label localized.

Sections, in page order:
1. **Strategy** — a `<select>` over the six strategies, with a one-line explanation.
2. **Behaviour** — checkboxes: fallback, skipUnavailable, sticky; number inputs: cooldownMs,
   maxAttempts.
3. **峰谷时段（peak / idle）** — the live reading from `/state.period` (badge, local date and
   time, windows, weekdays, when it next flips, holiday/make-up warnings), the policy editors
   (`peakEnabled`, `peakTimeZone`, `peakWindows`, `peakWeekdays`), the **read-only** holiday
   calendar block fed by `/state.calendar` (status, years, counts, last sync, source, notice
   URLs, **Sync now**), and the two period rankings.
4. **Provider priority** — the base `providerOrder` ranking.
5. **Merged groups** — one editor per `modelGroups` entry.
6. **Model pool** — one row per pool model: name, provider count, thinking-depth count,
   aggregate state badge, and an image-capability marker when the pool advertises `image`.
   Expanding shows each candidate route with a state dot, its reason when not `ok`, its
   effort list, and the modalities **that concrete route** accepts — a text-only candidate
   is called out because it is what makes failover behave differently from the pool's own
   advertised capability.
7. **Refresh / Reset health** buttons.

The holiday calendar block is **read-only by design**: the calendar is data, not a setting.
The one exception, `holidayOverride`, sits at the bottom of the card under an explicit
"advanced" label so the ordinary path never becomes "type dates".

Style rules: only `--dsw-alias-*` tokens, no literal colours except artwork; native form
controls; no `require()` of Harness client packages; localized copy via `ctx.locale`.

## 6. Failure policy (non-negotiable)

- A routing failure **never** swallows the request: if every candidate fails, the last
  attempt's terminal `finish` chunk is forwarded verbatim.
- Failover only happens when **no content chunk has been emitted yet**. Once a
  `text-delta` / `reasoning-delta` / `block-start` reached the consumer, the error is
  forwarded — partial output is never duplicated.
- `ctx.llm.stream()` is called with `{...options, provider, model, reasoningEffort?}`;
  `signal`, `messages`, `tools`, `toolHistory`, `sessionId` and sampling fields are
  preserved unchanged.
- The listener must call `next()` for every request whose `options.provider` is not
  `providerId`, and must never recurse into itself (the inner call names a concrete
  provider, so it falls through).
- A pool must never contain `providerId` itself.
- **An advertised capability is honoured or not advertised.** The pool advertises the union
  of its candidates' input modalities, so an image-carrying request must be routed only to a
  route that reads images. Advertising a modality the router may then dispatch elsewhere
  reproduces the original bug from the other side: the user is allowed to attach a
  screenshot, and a text-only provider silently receives a placeholder instead of it.

## 7. Verification plan

1. `node --test test/*.test.mjs` green.
2. `node --check index.js client.js lib/*.js`.
3. `plugin_manager install_bundle` → `application: applied`.
4. `cordis_inspect_query host Service.listService {"service":"llm"}` still answers;
   `listProviders()` includes `model-pool`.
5. `cordis_inspect_query host Config.listConfigs name=dsh-model-pool` → entry
   `include:model-pool` with `status: "schema"` and every field `x-cordis.volatile`.
6. Settings → Model Pool renders, shows pool models and route states.
7. Composer picker lists `model-pool` models with thinking-depth choices.
8. **Image upload through the pool.** Pick a pooled model whose candidates include both
   text-only and image-capable routes; attach an image and send. It must be admitted (the
   advertised set is the union) and `GET /api/model-pool/state` must show
   `lastInbound.requiredModalities` containing `image` while `sessions[].provider` names an
   image-capable route. The regression to watch for is
   `session/attachment-invalid` / `MODEL_DOES_NOT_SUPPORT_IMAGES`, which means the advertised
   set is still an intersection somewhere.
