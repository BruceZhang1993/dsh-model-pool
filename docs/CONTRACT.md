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
| `resolveModel` is also the pool's live context-window surface: the Host reads `context.contextWindow` for compaction and the context meter, so the adapter resolves it against the current routing state on every metadata read | `dsh-compaction-basic/lib/index.js:949-961`; `dsh-agent-loop/lib/index.js:1067-1076`; `dsh-token-meter/lib/index.js:457-466` |
| `resolveModel.defaultMaxTokens` is the other half of that budget: compaction reserves it before pricing pressure, so a pool route must answer with the routed adapter's default | `dsh-compaction-basic/lib/index.js:751-759`, `:953-959`; `dsh-llm/lib/types/index.js:644-656` |
| `imageRequestPricing(provider, model)` / `imageRequestTarget(provider, model, image)` are part of `LlmAdapter`, and the runtime calls them **without an optional guard** — an adapter that omits them breaks the token meter, not just image pricing | `dsh-llm/lib/index.js:2053-2065`; `dsh-token-meter/lib/index.js:846-894` |
| `reasoning = { efforts: [{id,name,description?}], defaultEffort? }`, efforts must be non-empty and unique | `:2142-2162` |
| `prepareCall(config, signal, configure?)` validates `reasoningEffort` against the route's own model info → `UNSUPPORTED_REASONING_EFFORT` | `:2177-2261` |
| `streamWithRegistration` = `ctx.waterfall(this, 'llm/stream', options, () => adapterStream(...))` — **a listener may return its own stream and the adapter never runs** | `:2396-2398` |
| The waterfall runs *before* `adapterStream`, so a listener sees the request **before** file/image/tool projection | `:2396-2398` vs `:2309-2349` |
| `forAdapter()` strips `replayState` from assistant messages whose historical provider is owned by another adapter. A proxy route therefore has to forward history under the concrete producer identity, or every pooled message loses its adapter-native thinking/continuation metadata | `:2268-2289` |
| A stream always ends with exactly one terminal `finish` chunk: `{kind:'stop'|'max-tokens'|'error'|'aborted', failure?}` | `dsh-llm/README.md` §Failures |
| `llm/adapters-updated` is a payload-free `emit` — consumers re-read `listProviders()`/`listModels()` | `cordis_inspect_query Event` |
| `registerAdapter()` and its disposer commit routes **synchronously** and publish `llm/adapters-updated` inline from `emitAdaptersUpdated()`; a listener attached after that call misses the event (thrown or rejected listeners are logged, not rethrown) | `dsh-llm/lib/index.js:1819-1828`, `:1842-1861`, `:1895-1903` |
| `llm/models-updated` carries the changed provider and is emitted when a catalog adapter's advertised listing or display metadata changes, independently of registration | `dsh-llm/lib/typert.host.js:718-724`; `dsh-llm-deepseek/lib/index.js:2686-2688` |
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

### Replay ownership on forwarded history

The agent loop stamps each assembled assistant message with the provider/model named by
the outer request. A reply made through the pool is therefore stored with the virtual
route id (`model-pool`), while its adapter-native replay envelope still names the
concrete route that produced it. `forAdapter()` keeps replay state only when the
historical provider and target provider resolve to the same adapter instance, so a
concrete provider that receives the rewritten request would otherwise lose the thinking
signatures with which pi-ai and the DeepSeek Messages adapter continue tool rounds.

`lib/replay.js` re-stamps the request-local copy of pooled assistant messages: a pi-ai
envelope's producer (`response.provider` / `response.model`), or a DeepSeek Messages
envelope's model when the target route matches it, becomes the source identity. Other
envelope kinds are left on the virtual identity.
Messages from another producer keep that producer's identity, so the runtime still strips
their replay state when a failover crosses adapters. Only request copies change; the
durable session history keeps its `model-pool` provenance, and a request whose history
has no attributable replay state reuses its original message array.

## 2. Modules and ownership

| File | Owner | Responsibility |
|---|---|---|
| `docs/CONTRACT.md` | Lead | this file |
| `package.json`, `cordis.patch.yml` | Lead | manifest + bundle patch |
| `index.js` | Lead | Config schema, adapter, router wiring, HTTP routes, lifecycle |
| `lib/catalog.js` | Lead | read the live registry into a pool snapshot |
| `lib/adapter.js` | Lead | `LlmAdapter` subclass for the virtual route |
| `lib/capabilities.js` | Lead | pure input-modality union, per-request route filter |
| `lib/replay.js` | Lead | pure replay-owner attribution for forwarded pooled history |
| `lib/strategies.js` | **pool-logic** | pure candidate ordering per strategy |
| `lib/health.js` | **pool-logic** | pure availability/cooldown registry |
| `lib/effort.js` | **pool-logic** | pure reasoning-effort union + rank mapping |
| `lib/grouping.js` | **pool-logic** | pure provider/model grouping into pools |
| `lib/refresh.js` | **pool-logic** | pure coalescing refresh queue (no timers, no I/O) |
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
  contextWindow?: number       // window of the preferred route, see §3.1.1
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
  contextWindow?: number       // this route's OWN declared window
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

### 3.1.1 Context window

`PoolModel.contextWindow` is the window the Host prices the pool with: the real window of
the route the **next call would start on**, not the minimum across candidates.
`PoolRoute.contextWindow` remains each candidate's own declaration, and Settings keeps
showing it per route.

**Value rule.** `lib/grouping.js` sets the snapshot value from the first candidate in
priority order (`providerOrder`, else registration order) that declares a positive
`contextWindow`; when no candidate declares one, the field stays absent. `lib/router.js`
refines the value at read time:

- `preferredRoute(model, now)` resolves the route a new call would start on from the same
  session-independent inputs a real decision uses: the `skipUnavailable` cooldown gate
  (falling back to the unfiltered list when every candidate is cooling down), the peak/idle
  provider ranking and the configured strategy. It is side-effect free — the round-robin
  cursor is cloned and weighted-random draws from a fixed representative point — so a
  metadata read never consumes a routing turn or perturbs the next decision.
- `contextWindowOf(model, now)` returns that route's window. If the preferred route does
  not declare one, it returns the snapshot value above; that same value is the static
  fallback when live resolution cannot produce a route.

**Live chain.** `PoolAdapter.resolveModel()` (also reached through `prepareCall()`) resolves
the window on every metadata read, so a `providerOrder` edit, a peak/idle boundary or a
route entering its cooldown window is reflected without a restart. The Host reads this one
number on the compaction and context-meter path:

| Consumer | Use | Evidence |
|---|---|---|
| `dsh-compaction-basic` | `resolveCompactSpec` / `resolveModelInfo` derive the compaction threshold | `dsh-compaction-basic/lib/index.js:949-961` |
| `dsh-agent-loop` | records the window in the `request/context` event | `dsh-agent-loop/lib/index.js:1067-1076` |
| `dsh-token-meter` | projects the context meter against the latest `request/context` as denominator | `dsh-token-meter/lib/index.js:457-466` |

The old minimum was actively harmful: a pool holding a 1M-token route and a 200K sibling
compressed at 200K even when the next call would run on the 1M route, discarding most of the
capacity the user selected. The window of the route about to serve the call is the only
value that matches what will actually be sent.

**Limits.**

- **No per-session resolution.** The adapter API carries no session id
  (`dsh-llm/lib/index.js:2117-2122` `resolveModel`, `:2226-2230` `prepareCall`;
  `dsh-agent-loop/lib/index.js:1006` is the call site), so the pool must name one route even
  when `sticky` pins a conversation to another. A sticky session on a different route still
  reports the preferred route's window. The error is in the safe direction: compaction
  happens earlier than necessary, never later than the actual route's limit.
- **Failover can land on a smaller window.** That attempt returns
  `CONTEXT_WINDOW_EXCEEDED` and failover moves to the next candidate.
  `recordAttemptFailure()` deliberately does **not** health-record that code — "too large
  for this request" is not "provider unavailable", and cooling the route down would hide it
  from later calls that fit.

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
  reason?: string        // short code of the CURRENT outage; cleared on success
  message?: string       // full provider text of the LAST failure; kept after recovery
  failures: number       // consecutive failures
  successes: number      // total successes
  lastErrorAt?: number   // when the LAST failure happened; kept after recovery
  lastOkAt?: number
  cooldownUntil?: number
  latencyMs?: number     // EWMA of time-to-first-chunk
  uses: number           // times routed
}
```

`HealthRegistry` is a plain class, no I/O:
`recordSuccess(provider, model, latencyMs)`,
`recordFailure(provider, model, reason, now?, cooldownMs?, message?)`,
`statusOf(provider, model, now, cooldownMs)`, `isAvailable(...)`, `entries()`.

The two failure fields describe different things. `reason` is the short code of the *current*
outage and `recordSuccess()` deletes it — that is what makes a route look recovered. `message`
and `lastErrorAt` are the last failure's full provider text and timestamp, and both survive a
later success: a recovered route is exactly where "what went wrong last time" is worth reading.
`Router.recordAttemptFailure(route, code, message)` fills `message` from a terminal `finish`
failure's `reason.failure.message`, a thrown stream (`STREAM_FAILED`), or a stream ending
without a terminal chunk (`NO_FINISH`) — `lib/router.js:425-428`, `:486-552`. `/state`'s
`health.entries` returns record copies carrying `message` (`index.js:713`); the Settings
tooltip in §5 is its only consumer.

`CONTEXT_WINDOW_EXCEEDED` is the one failure code never recorded: it says this request was
too large for the route, not that the provider is unavailable (§3.1.1).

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

## 3.7 Refresh queue (`lib/refresh.js`)

`createRefresher(run)` turns a burst of catalog-refresh requests into the minimum number of
`run()` passes and returns `{ request(): Promise<void>, readonly busy }`
(`lib/refresh.js:41-112`):

- **At most one run at a time.** Concurrent readers would race for the same registry and the
  last writer would win by accident.
- **A mid-read request buys exactly one rerun.** Any number of requests during a pass collapse
  into one more pass, so a startup storm cannot build an unbounded backlog.
- **Waiters settle at the end of the burst.** A request is evidence the catalog may have moved,
  so the snapshot callers receive must be the one taken after the burst, not the one that was
  in flight when they asked.
- **A failed pass settles every waiter with the same rejection and clears the queue.** The next
  request starts from scratch instead of inheriting a stuck `refreshing` flag.

Pure logic: no timers, no I/O, no module-level state. The caller owns the run body, the error
policy and teardown. `index.js` owns the bounded retry that sits on top of this queue
(§6): a pass that leaves `snapshot.failures` non-empty, or throws, schedules the next attempt
at 500 / 1500 / 4000 ms.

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
   advertised capability. The reason line and the state badge both carry a native `title`
   tooltip built from the health record: `Last error <local time>`, then `Reason: <code>`
   when the route is currently unhealthy, then the provider's full message, one per line.
   After recovery the reason line disappears but the badge still shows the last failure
   (`client.js:735-744`, `:1119-1124`, `:1180-1183`).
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
- **A failed catalog read does not stick.** Refresh requests are never dropped: `refresh()`
  goes through `createRefresher()` (§3.7), which runs one read at a time and turns any
  number of mid-read requests into exactly one rerun, so a provider that registers while the
  startup read is in flight still lands in the snapshot. The listeners are installed **before**
  `registerAdapter()` — registration emits `llm/adapters-updated` synchronously (§1), so
  subscribing afterwards would miss the first startup burst — and every pass re-reads
  `currentConfig()` (`index.js:580-595`, `:640-667`). Returning the in-flight promise
  instead — the previous merge — silently dropped those requests, and the provider stayed
  missing until a manual refresh. A pass that leaves `snapshot.failures` non-empty, or
  throws, is retried at 500 / 1500 / 4000 ms, at most three times; a clean pass or an explicit
  refresh resets the budget and a retry never does, so a durably broken provider stays visible
  in `/state` for a manual refresh instead of being retried forever (`index.js:47`,
  `:527-563`, `:580-615`, `:640-667`).

## 7. Verification plan

1. `node --test test/*.test.mjs` green.
2. `npm run check`.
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
