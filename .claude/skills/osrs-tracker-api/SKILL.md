---
name: osrs-tracker-api
description: >-
  Repo-specific rules for the osrs-tracker-api NestJS/MongoDB service: Cache-Control rules for the web app's SSR
  transfer cache, param validation pipes, Mongo pipeline-update pitfalls, the player pause/resume contract, the log
  contract with Loki, the @nestjs/resilience presets, tests (Vitest, unit and on a throwaway MongoDB), production
  testing, and the GitHub Actions → Flux deploy. Use when adding or changing endpoints, query or route params,
  Cache-Control headers, logging, outgoing requests or player/item writes, writing or running tests, testing against
  production data, or building, deploying, committing, pushing, releasing or shipping this repo.
---

# osrs-tracker-api

NestJS + MongoDB (native driver; a single-member replica set in the cluster's `mongodb` namespace), deployed as a Docker
image to Kubernetes. Main consumer: the Angular SSR app in `../osrs-tracker-web`. The `conventions-reviewer` agent
reviews diffs against this file and `CLAUDE.md` at runtime, so keep code rules here, not in the agent; repo-specific
review rules go in `## Review rules`.

## Setup gotchas

- `src/common/` providers are injected by string token, exported as constants from their provider file
  (`MONGODB_DATABASE`, `MONGO_CLIENT`, `AGENT`, `IMAGE_AGENT`, `XML_PARSER`): use the constant in `provide`, `@Inject`
  and `overrideProvider`, never the string.
- Outgoing requests use `fetch` from `undici` with `AGENT` (an `undici` `Agent`) as `dispatcher` and a timeout: an
  `AbortSignal.timeout` (news feed 10s, images 20s), or for hiscores the shared client's own (10s).
- News images use `IMAGE_AGENT` instead, whose `maxResponseSize` (`MAX_IMAGE_BYTES`) caps the body as read off the wire:
  request them with `accept-encoding: identity` so decompression can't exceed it, and don't set it on `AGENT` or count
  bytes by hand. undici rejects the body read with a `terminated` `TypeError` whose `cause` is a
  `ResponseExceededMaxSizeError`. It only counts bytes as they arrive, so an image whose `content-length` is already
  over the limit is refused before its body is read, rather than downloaded up to 10 MB in a conversion slot.
- Jagex data cached in memory (the news feed, images, the live player count) is an `lru-cache` with a `fetchMethod`,
  read with `forceFetch`: it shares the fetch in flight per key and doesn't cache a rejection, so don't add a pending
  map beside it; to keep a stale value on failure, return it from `fetchMethod` (setting `options.ttl` for the retry
  delay).
- `MongoModule` is global and closes the client on shutdown (bounded to 5s). The API's, `MongoModule.forApi()`, retries
  the initial connect (6 attempts of up to 30s, 10s apart, a standalone `RetryPolicy`, sized against the `startupProbe`
  in `osrs-tracker-api.yaml`: change both together). New indexes go in `mongo.provider.ts`, the only place the API
  creates indexes (never per request); the ingester's, `MongoModule.forIngester()`, doesn't connect at startup (see The
  ingester), and its poll loop creates the ingester's own indexes (`ScrapeResultsService.ensureIndexes`, the player
  count collections and `playerHistoryWeekly`) once Mongo answers. `/healthy` only answers once bootstrap, including the
  Mongo connect, is done (the metrics server starts listening then, which is what the `startupProbe` waits for); after
  that it stays liveness only and never checks Mongo.
- Collection names are constants in `common/mongo/collections.ts` (never a string literal); a service opens its
  collection once, in its constructor. The collections, their fields, writers and index owners are described in
  [`DATA-MODEL.md`](../../../DATA-MODEL.md): a new or changed index or stored field updates it in the same diff, and
  needs an issue in osrs-tracker-aws only when a Lambda has to follow (the scrape result messages, the subscriptions
  table).
- Env: `.env.example` lists the vars, `.env` holds local values (prod, through the user's port-forward: `CLAUDE.md`'s
  Dev server). In the cluster they come from the `aws-mongodb-credentials` secret (the `MONGODB_*` vars and
  `OSRS_API_BASE_URL`; its template is `cluster/osrs-tracker/secrets.example.yaml` in `../fremen-cluster`, and the user
  applies it, never this repo), with the `env:` block in `osrs-tracker-api.yaml` setting `CORS_ORIGIN` and overriding
  `OSRS_API_BASE_URL` (an API Gateway proxy to `https://secure.runescape.com` that passes Jagex's headers through).
  `validateEnv` (`src/config/env.ts`, `ConfigModule`'s `validate` in `AppModule`) checks and types them at startup; read
  them with `ConfigService<Env, true>` (`config.get('X', { infer: true })`), never `process.env`. A new var goes in
  `Env`, `validateEnv`, its spec and `.env.example`; a required one also in `app.e2e.spec.ts`'s `vi.stubEnv` calls
  (validation runs when `AppModule` is imported) and in the cluster: the `env:` block for a plain value, or, for a
  secret, an issue in fremen-cluster for the secret's template plus asking the user to apply it. The ingester's are
  `IngesterEnv` and `validateIngesterEnv`, in the same file and spec, from the same secret plus `osrs-tracker-ingester`
  (`.env.example`'s last section), which also sets the ingester's own database user over the API's
  `MONGODB_USERNAME`/`MONGODB_PASSWORD`.
- No Lambda writes to MongoDB: the ingester applies the scraping Lambdas' results and runs the jobs that were Lambdas
  (roadmap osrs-tracker/osrs-tracker-aws#162).
- `npm run build` (`nest build -b rspack`, configured by `rspack.config.js`) bundles `node_modules` into `dist/` (only
  `sharp` is external; the image ships just `dist/` plus `sharp`, which the `Dockerfile` installs at the exact version
  `package.json` pins: keep it exact, with no `^`). It compiles with SWC and type checks with
  `fork-ts-checker-webpack-plugin`, CI's only type check: Nest CLI skips it silently when it's missing, so
  `rspack.config.js` fails the build instead. The builder is set in the script, not `nest-cli.json`, so `nest start`
  keeps using `tsc`. Nest CLI 12 only peers `@rspack/core` and the plugins, so they're direct dev dependencies: a
  worktree finds the main checkout's `node_modules` too, so check a build-tool change in a clean checkout outside the
  repo, like CI: commit it, `git worktree add <scratchpad>/build-check HEAD`, run `npm ci && npm run build` there, then
  `git worktree remove` it. An optional package a dependency imports lazily and tolerates missing fails the build with
  "Can't resolve": add it to `lazyImports` in `rspack.config.js`, under the exact specifier (Nest 12's ESM imports end
  in `.js`; the CLI's own list doesn't, so don't drop ours).
- `@nestjs/resilience` presets, registered in `AppModule`: `jagex-hiscores` (bulkhead with a bounded queue, and a
  circuit breaker; `player.config.ts`) for every hiscore request, and `news-images` (a bulkhead only; `news.config.ts`,
  with the memory arithmetic) for every image fetch and conversion, run inside the image cache's `fetchMethod` so a
  shared conversion takes one slot and a cache hit none. Resilience errors are mapped explicitly: `AppModule` sets
  `mapErrors: false`, so its global interceptor never turns them into 503/504s; `PlayersService` turns a refusal
  (`BulkheadFullError`, `CircuitOpenError`) into a `failed` result and `NewsService` a full bulkhead into its image 503,
  without a warning per call: the listener below logs refusals, so an outage doesn't log a line per lookup. A failure
  the breaker should count has to throw inside `execute()`; a not-found player is a success. A call cancelled through
  `execute()`'s `signal` gives its slot or queue place back and isn't counted; abort without a reason, since the
  outgoing log writes any error but an `AbortError` as `error` (a cancelled request is a `warn` line, `aborted: true`).
  `common/resilience/resilience-events.ts` logs breaker changes and (throttled) rejections, and serves the
  `resilience_*` metrics on `/metrics`. Keep the package pinned exactly: we rely on run-time details its types don't
  show (`CircuitBreakerPolicy.state`, the half-open probe, cancelled calls not counted), so on every bump read the
  release notes and the source difference (`npm pack` both versions). Revisit the choice at 2.0, or after six months
  without a release (1.0.0 was 2026-12-04). Not used on purpose: no `@Retry`/`@Timeout`/`@CircuitBreaker` on controllers
  (GETs are cheap Mongo reads, `POST …/lookup` isn't idempotent and its Jagex calls are covered), no `retry` on Jagex
  (visitor latency; process-players retries), no `OutboundRateLimitPolicy` (the bulkhead caps Jagex load per pod),
  nothing on the news feed (one URL, cached and served stale on failure by `lru-cache`).
- TypeScript 6 only loads the `@types` packages listed in `tsconfig.json`'s `types` (`node`); add one there when its
  globals are needed. It resolves packages through `exports`, so a package that lists `types` after `require` gets its
  CJS typings (`@osrs-tracker/models` before 0.10.1).
- `@osrs-tracker/models` (the stored shapes) and `@osrs-tracker/hiscores` (the hiscore client, also used by
  process-players) are published from `../osrs-tracker-packages`, like `logger` and `express-metrics`: a change to any
  of them is an issue there. Right after a publish, bump with `--prefer-online` (dist-tags lag).
- Logs go to Loki unparsed, so their shape is a contract: one JSON object per line with a top-level string `level` of
  `info`, `warn` or `error` (Loki keeps a level it doesn't know, like Nest's `log` or a number, as its own
  `detected_level`), an ISO `time`, a `type`, and `route` on request lines (Grafana's Express dashboard filters on it).
  The format comes from `@osrs-tracker/logger` (pino, published from osrs-tracker-packages and shared with
  osrs-tracker-web: a format change is an issue there). `common/logger/logger.ts` creates the one logger (`logger`;
  specs build their own with `createApiLogger(destination)`, since pino doesn't write through `process.stdout.write`).
  `NestLogger` (`common/logger/nest-logger.ts`, set in `main.ts`) passes Nest's and the app's lines to it, with `log` as
  `info`, the class name as `context`, structured params (`logger.warn('…', { username })`) as fields, except the
  format's own (`level`, `time`, `type`, `message`, `requestId`), an error as one string under `error` (Node's
  `util.inspect`: the stack, the error's own fields such as `code`, and its cause as `[cause]: …`), and `type` from the
  context: `lifecycle` (Nest's startup classes and `MONGO_LOG_CONTEXT`, the Mongo connect and close;
  `LIFECYCLE_CONTEXTS`), `uncaught` (`ExceptionsHandler`), else `app` (`ApiLogType`). A new startup or shutdown logger
  gets its context from a constant in that list, never a copied string. It's a `ConsoleLogger` that overrides only
  `printMessages` and `printStackTrace` (which would write the stack again as plain lines on stderr), so Nest still
  parses the arguments and filters the levels: `debug` and `verbose` are off, `fatal` stays on (Loki knows it). Log
  through Nest's `Logger`, never `console`. A warning that can repeat per request (evictions, rejections) goes through
  `ThrottledWarning` (`common/logger/throttled-warning.ts`): at most one per key and minute, with the count since. The
  request log (the package's `requestLogger`, applied in `AppModule`) is `type: 'incoming'`: 5xx `error`, 4xx `warn`,
  else `info`; a client that disconnects before the response is `warn` with `aborted: true` and no `status`. `main.ts`
  calls `logOutgoingRequests` once (twice would log every request twice), so every `fetch` (hiscores, news feed, images)
  is logged as `type: 'outgoing'` with its status and duration, and the `requestId` read when the `fetch` starts.
- Request IDs: `nestjs-cls` (`common/logger/request-id.ts`) gives each request a context with a new UUID (never a
  client's `X-Request-Id`: nothing upstream sends one, and a client could reuse one), sent back as `X-Request-Id`. Every
  line logged while handling a request carries it as top-level `requestId` (the logger's `context`): the request line,
  app lines and its outgoing requests; lines outside a request (startup, shutdown) have none. Find a request's lines
  with `{app="osrs-tracker-api"} | json | requestId="<id>"`; never make it a Loki label (one stream per request). The
  request log reads the ID when the request starts, so the CLS middleware must run first: it does because `ClsModule` is
  global, and Nest applies global modules' middleware first.
- Metrics: `/metrics` on `METRICS_PORT` comes from `@osrs-tracker/express-metrics` (HTTP durations and `up`, shared with
  osrs-tracker-web, plus Node's `nodejs_*`/`process_*`). Import `Counter`, `Gauge` and `register` from it, never from
  `prom-client` or `@prometheus-io/client`, so there's one registry; it stopped re-exporting `Histogram` and `Summary`
  in 0.2.0, so a first one adds `@prometheus-io/client` as a dependency in the range express-metrics uses (one copy, one
  registry). `metricsMiddleware` clears that registry when called, so `main.ts` calls it before creating `AppModule`:
  register app metrics in a provider's `onModuleInit` (like `ResilienceEventsListener`), never at import time, and
  remove them on shutdown so the e2e spec can boot the app again. Keep labels low-cardinality: route patterns
  (`routeLabel`), never usernames or IDs.
- Traefik compresses JSON for browsers (the `osrs-tracker-api-compress` Middleware in `osrs-tracker-api.yaml`, last in
  the Ingress's chain), adding `Vary: Accept-Encoding`; the web's SSR calls the Service directly and gets it plain. Its
  `encodings` are `br, gzip`: browsers send `Accept-Encoding` unweighted, so Traefik picks by that list's order, and its
  default (`gzip, br, zstd`) gave every browser gzip; zstd is left out, Traefik's is no smaller than gzip. Don't add
  Nest's `compression`. The request log's `contentLength` is the uncompressed size.
- Traefik reuses idle connections to the pods for up to 90s, so `main.ts` sets the API server's `keepAliveTimeout` to
  95s (Node's 5s default would close connections Traefik is about to reuse: 502s). Keep it above Traefik's.

## Validating params

Validate query and route params in pipes, not with checks in the handler: `ParseUsernamePipe`,
`ParseScrapingOffsetPipe`, `ParseBrowseLetterPipe` (item browse's letter), `ParseNewsCursorPipe` and
`ParseNewsCategoryPipe` (`/news/archive`'s `before` and `category`), `ParsePlayerCountRangePipe` (`/player-counts`'
`range`: `24h`, `7d`, `30d`, `1y` or `all`; `24h` when absent), `ParseNewsImageUrlPipe` (`/news/image`'s `url`: only
plain `https://cdn.runescape.com/` URLs, by parsed origin, never a prefix check), `ParseItemSearchQueryPipe` (item
search, at most 64 characters), `ParseItemWorldPipe` (`world` on `GET /items`' lookups list and
`POST /items/:id/lookup`: `main`, the default, or `hardcore`), `ParseHiscoreResolutionPipe` (`resolution` on
`GET /players/:username/hiscores`: `daily`, the default, or `weekly`), `ParseItemListQueryPipe` and
`ParsePlayerListQueryPipe` (`GET /items`' and `GET /players`' whole query, into a union of modes, reusing the pipes
above), each next to its feature, `singleQueryValue` (a 400 for a repeated param) in a whole-query pipe, and from
`common/pipes/` `new ParseIntRangePipe({ min, max?, default?, optional?, message? })` for any other integer (its message
is named after the param: `Limit must be between 1 and 50.`). Don't add `DefaultValuePipe` + `ParseIntPipe` + a range
check, or an `isNaN` check after a parse pipe. Keep existing status codes and messages: the web may show them. A new
pipe gets a spec.

Stored usernames are Jagex's matching form: lowercase, `_` and `-` as spaces, trimmed (`PlayerUtils.normalizeUsername`,
which `ParseUsernamePipe` applies), so one player is one document. Anything that stores, looks up or compares a name
takes it through that function; never store a name as typed.

## Route doc comments

The API is read from the controllers. Each handler has a short JSDoc comment with what the code doesn't show: which
statuses it answers and when, each one's `Cache-Control` (named by its `CACHE_CONTROL` key, never a copied value) and
non-obvious param semantics. A change to a route's statuses or `Cache-Control` updates its comment in the same diff.

## Route conflicts

A route that duplicates or shadows another (`/items/recent` next to `/items/:id`, in any order) fails startup and the
e2e spec: `ROUTE_CONFLICT_POLICY` (`config/app-options.ts`, `error` for both kinds) is passed by `main.ts` and
`app.e2e.spec.ts`. Rename or restructure the route; don't relax the policy to `warn`, and leave
`routeResolutionStrategy` at its default (with conflicts rejected, declaration order doesn't matter).

So another view of a collection (a filter, a sort, a search) is a query param on that collection, parsed by its
whole-query pipe (`GET /items?search=`, `?letter=`, `?sort=added`; `GET /players?sort=gain`), never a new top-level
route or a value in the path. Each mode sets its own `Cache-Control` in the handler, over a `REVALIDATE` `@Header` that
also covers the pipe's 400s. A route kept only until the web app stops calling it says so in a `@deprecated` line, and
an issue removes it as soon as the web's deploy that stops calling it is live (its `CD` run done, and Loki showing the
web's new pods on the new form), without waiting days for stale browser tabs.

## Service failures

Two patterns, each where it fits: a service throws a Nest HTTP exception when the status is its own decision
(`NewsService`'s 404, 502 and 503, `PlayerCountsService`'s 502); it returns a result union when the controller combines
the result with other state, as `PlayersService.refreshPlayerInfo` returns `RefreshResult` for the lookup to weigh
against the stored player (failed with a stored player is a 200, without one a 503). Don't convert one into the other
(#173).

## Security

CodeQL default setup doesn't check these, nor does `/security-review` (it skips missing hardening), so review does:

- CORS stays the explicit origin list from `corsOptions` (`config/cors.ts`): never `enableCors()` without options, and
  never `origin: true` together with `credentials: true`.
- No token, `Authorization` header or full request body in a log line or an error message.
- No hard-coded secret as a fallback (`process.env.X || '…'`): config comes through the validated env (`config/env.ts`).
- A server-side fetch of a URL from input needs an allow-list, checked on the parsed origin, and must not follow
  redirects (`redirect: 'error'`), like `ParseNewsImageUrlPipe` and the image fetch in `NewsService`.

## Mongo pipeline updates

Wrap player data and user input in `$literal` (strings starting with `$` read as field paths). Merge offsets with
`$setUnion`, keep `upsert`/`hint`. The refresh update is built by `buildRefreshUpdate` in `players/player.policy.ts`, so
it can be tested without Mongo.

`hiscoreEntries` are stored compactly (`{ d, o, l, s, a }`, newest first; the format, layouts and bare values are in
models and roadmap osrs-tracker-aws#52): write one only with models' `encodeHiscoreEntry` and
`hiscoreEntriesWriteExpression` (prepends, and reduces unchanged values in the previous entry for that offset and layout
to their bare rank), after `HiscoreLayoutsService.ensure` stored its layout; read them only through
`HiscoreLayoutsService.decode` (loads and caches the `hiscoreLayouts` they use). Only the newest entry per offset is
stored in full, so a page of entries is read from the newest (`$slice: [0, skip + size]`) and cut after decoding. Read
skills by name (`SkillEnum`), never by position, and never loop over the enums.

Concurrent lookups of one name share one hiscore result and then each run the update, so: decide anything that depends
on the stored document inside the pipeline (like prepending the initial entry only when `$scrapingOffsets` lacks the
offset), never from a read made before the update, and treat `matchedCount` (or `upsertedCount`) as success, never
`modifiedCount`, which is 0 when the second update writes the same values.

## The ingester

`src/ingest.ts` (`node ingest`, the `osrs-tracker-ingester` Deployment) applies the scraping Lambdas' results
(`ScrapeResultMessage` from models, `v: 1`) from the SQS FIFO queue `osrs-tracker_scrape-results.fifo` to MongoDB, and
runs the scheduled jobs. Its writes are process-players', record-player-count's, refresh-items' and clean-hiscores',
ported; the hiscore and not-found writes, the slot guard and the player count upsert are pure builders in
`ingester/scrape-results.ts`, so they're tested without Mongo.

- One consumer: `replicas: 1` and `strategy: Recreate`. Never import `IngesterModule` or a `ScheduleModule` into
  `AppModule`: the API runs 2 replicas, and each would run the jobs.
- Order: apply a batch one message at a time, in receive order, delete each only after its write, and stop at the first
  failure (`applyInOrder`): never in parallel and never past a failed message, since a later entry stored first makes
  the guard drop the earlier one for good. After a failure the loop receives one message at a time until the queue is
  empty (`oneByOne`), so a message that keeps failing doesn't take the rest of its batch past the dead-letter limit. A
  message `parseScrapeResult` rejects (an unknown `v`) is never deleted: it ends in the dead-letter queue.
- Every hiscore prepend carries the slot guard (`hiscoreEntryUpdate`): it matches nothing when the player has an entry
  for the offset since the start of its scrape slot (`slotStart`), which counts as stale and is still acknowledged.
  Every write must be safe to repeat, since a message that failed halfway comes back whole: the guard covers entries,
  `$setOnInsert` the player counts.
- Dates in messages are ISO strings: `new Date()` them before encoding, storing or comparing. Use the scrape time
  (`scrapedAt`), never the time of applying, for entries, layouts' `since` and the not-found streak, so a drained
  backlog lands where it would have.
- Mongo is pinged (and connected, `client.connect()`) before every receive, and nothing is received while that fails:
  every receive counts towards the dead-letter limit. `/healthy` is the poll loop's progress (`HEARTBEAT_MAX_AGE_MS`),
  never Mongo or SQS.
- It doesn't call `logOutgoingRequests`: that logs every `fetch` URL in full, and the Discord webhook's
  (`DiscordAlerts`) has its token in the URL. Never log `WEBHOOK_URL`. Its other `fetch`, the Wiki's item list, logs its
  own result.
- Scheduled jobs are `@Cron(…, { timeZone: 'UTC', waitForCompletion: true })` handlers in `IngesterModule`'s providers
  (its `ScheduleModule`), never `@Interval` (a slow run would overlap), and run through `JobRunsService`: `run` joins a
  run in progress, connects Mongo, stores the success in `jobRuns` and sets the metric; each job also calls `catchUp`
  from `onApplicationBootstrap` (Nest doesn't replay missed runs). A task checks its `AbortSignal` between writes, so a
  shutdown stops it within the 60 s grace period.
- The subscriptions sync (`SubscriptionsSyncService`, every 15 minutes) is the only writer of the DynamoDB table
  `osrs-tracker_subscriptions`, which queue-players reads: whole items per player (`diffSubscriptions` in
  `subscriptions.ts`), `scrapingOffsets` as a `Set` (lib-dynamodb writes an array as a List, and a Number Set can't be
  empty, so no offsets means no item), never offset 12, never ADD/REMOVE deltas. Keep `deleteGuard`: an empty or wrong
  database must never empty the table. The IAM user allows Scan, PutItem and DeleteItem only (no BatchWriteItem).
- The items refresh (`ItemsRefreshService`, hourly) and the hiscores clean-up (`CleanHiscoresService`, 00:00 UTC) are
  refresh-items' and clean-hiscores' writes, ported. Keep their guards: the items refresh never deletes more than
  `MAX_REMOVED_ITEMS` items (a truncated Wiki response), and the clean-up's steps stay in order (drop offsets, copy one
  old entry per week to `playerHistoryWeekly`, pull old entries, delete unused layouts, then players without entries)
  with the layouts' 1-day guard. Its "No hiscores scraped" alert throws, so that run isn't stored as a success.
- Metrics (`IngesterMetrics`): `ingester_job_last_success_timestamp_seconds{job}` after each completed job (`ingest`: a
  poll cycle without a failure, empty or not; a scheduled job: a run, and at startup its stored last success),
  `ingester_messages_total{type,result}`.
- Both Deployments run the same image: CD's digest commit updates both `image:` lines and fails unless it changed two.

## Pausing and resuming players

The full contract with the ingester (which pauses players whose hiscores keep 404ing, from process-players' `notFound`
usernames) is in [`DATA-MODEL.md`](../../../DATA-MODEL.md). The API's side, in `refreshPlayerInfo`:

- Success: resume in the same update — merge `pausedScrapingOffsets` into `scrapingOffsets`, unset it,
  `hiscoreNotFoundSince` and `hiscoreNotFoundCount`.
- Not found (404/400 on the normal table) or failed (any other status, network error, timeout, or any of the five tables
  failing): write nothing and leave them alone. **Never** count 404s here; the ingester owns that bookkeeping.
- `POST /players/:username/lookup` answers 404 only for not found. Failed returns the stored player with
  `refreshFailed: true`, or 503 when the player isn't stored.
- Hiscore lookups go through `determinePlayerStatusAndType`, which asks the five tables at once, shares lookups in
  flight per name and sends every request through the `jagex-hiscores` preset (in flight and queued per pod, circuit
  breaker); a request the preset refuses is failed. The normal table alone settles not found and failed, and the other
  four are then cancelled (`AbortController`). While the circuit isn't closed the normal table goes first: the breaker
  lets one probe through and refuses the rest until it answers. Only previews read the not-found cache. Don't add a path
  to Jagex around it: the proxy is shared with process-players.
- GETs never write: `GET /players/:username` returns a stored player as stored (stale or not, never refreshed), and an
  unknown player as a live preview from `determinePlayerStatusAndType` that isn't stored (`scrapingOffsets: []`,
  `trackedSince: null`), 404 only for not found and 503 when the hiscores fail. `preview=false` skips the preview (404).

## Cache-Control (important)

Set it deliberately on every GET. The web app's SSR transfer cache **drops `no-store`, `no-cache` and `private`
responses**, making the UI flash back to skeletons on hydration — never use them. Values come from `CACHE_CONTROL` in
`src/common/http/cache-control.ts`; add new ones there, not as inline strings (only the stored player's dynamic
`max-age` is built in place). Enforced in CI: ESLint's `no-restricted-syntax` (`eslint.config.mjs`) rejects the three
banned words in any string in `src/`, and `src/app.e2e.spec.ts` requests every GET route and checks its exact
`Cache-Control` and that it doesn't write. Keep its `CASES` current: one case per outcome of a GET that sends its own
`Cache-Control` (stored or unknown, success or outage), so a GET change that adds, removes or changes such an outcome
changes `CASES` in the same diff. The spec fails on a new GET route without a case and on a new `CACHE_CONTROL` value no
case expects (values only POSTs send go in its `POST_ONLY`); a new branch reusing an existing value it can't see, so
that one is on the author and the `conventions-reviewer`.

- Read-only, slow-changing: `public, max-age=N` (`/player-counts/live` 60, `/news`, `/news/archive`, `/player-counts`
  and `/player-counts/latest` 300, `/items?search=`, `/items?sort=added`, `/players?sort=gain` and `/sitemap/players`
  3600, `/items?letter=` 86400, `/news/image` 604800).
- Routes that fetch Jagex live (`/news`, `/news/archive`, `/news/image`, `/player-counts/live`) set it with
  `res.setHeader` after the read succeeds, not with `@Header` (which also applies to errors), so caches don't keep a 503
  (`/player-counts/live` sets `REVALIDATE` first, for its 502).
- `/player-counts` and `/player-counts/latest` read only stored samples (no Jagex call), so they set `PLAYER_COUNT` with
  `@Header`, on every response.
- A 5xx never keeps the route's `max-age`: `ServerErrorFilter` (`common/http/server-error.filter.ts`, global in
  `AppModule`) replaces a `Cache-Control` already set with `REVALIDATE`, so "on every response" above excludes it.
- GETs never write; lookups are recorded by browser-only POSTs, since crawlers hit the GETs during SSR. The one
  exception: a news feed refresh (`/news`, the first page of `/news/archive`) upserts the feed's posts into `news`
  (keyed on `link`) and marks the ones they replaced (`replacedBy`), the same whoever asks; the e2e spec allows only
  that write (`FEED_STORE`).
- `/items/:id`, `/players/:username/hiscores`, and `/items` and `/players` without a query (the recent lists):
  `max-age=0, must-revalidate` so they're always fresh.
- `/players/:username`: stored players get a dynamic `max-age` (`playerMaxAgeSeconds`), clamped to `[0, 900]`
  (`PLAYER_MAX_AGE_SECONDS` in `cache-control.ts`, which `PLAYER_REFRESHED` uses too) and capped at the time until the
  refresh window; the preview of an unknown player and the 503 get `max-age=0, must-revalidate`.

## Tests

Vitest, only for complex or important logic, never for coverage. Break the protected code once to confirm the test
fails. `npm test` runs once (CI's `test` job), `npm run test:watch` watches. `vitest.config.mjs` has two projects:
`unit` (`*.spec.ts`, no database) and `int` (`*.int.spec.ts`, the queries on a real MongoDB).
`npm test -- --project unit` runs one.

- Specs sit next to the code as `src/**/*.spec.ts` and import from `vitest`. Unit specs don't need Nest, Express or
  Mongo: move a rule into a pure function first (like `player.policy.ts`), then test that. Two exceptions:
  `src/app.e2e.spec.ts` boots `AppModule` with the Mongo and agent providers overridden by a fake database that records
  every collection call, and `undici`'s `fetch` mocked as a fake Jagex (no network); code behind a `@nestjs/resilience`
  policy is tested in a `Test.createTestingModule` with a real `ResilienceModule` and the production preset, not mocks
  (`players.service.spec.ts`, `news.service.spec.ts`). Vite's transformer emits Nest's decorator metadata from
  `tsconfig.json`, so no SWC plugin is needed.
- What a spec protects is in its `describe` and `it` names (`rg -l describe src` lists the specs). Changing protected
  logic means changing the spec next to it, in the same diff.
- Setups those names don't show, to reuse rather than reinvent:
  - lru-cache caches (`news.service.spec.ts`, `player-counts.service.spec.ts`): mock `performance.now`, lru-cache's
    clock, then wait out its 1ms `ttlResolution`, which caches the time.
  - Bulkhead queue timeouts (`players.service.spec.ts`, `news.service.spec.ts`): fake only `setTimeout` and
    `clearTimeout`. Whole fake timers suit the Mongo connect retry (`mongo.provider.spec.ts`) and the throttled warnings
    (`throttled-warning.spec.ts`, `resilience-events.spec.ts`).
  - A local server with `undici`'s real `fetch`, where `undici` itself is the point: the outgoing log lines
    (`logger.spec.ts`) and the image size limit through `IMAGE_AGENT` (`news.service.spec.ts`).
  - Unit specs check a pipeline or update as built; running it is an int spec's job. Item search runs in memory
    (`ItemSearchIndex`), so `item-search.spec.ts` searches a list of names.
  - `news.service.spec.ts` pages the archive with a fake `find` that applies the filter; world lists come from
    `player-counts/world-list.fixture.ts`.
  - `resilience-events.spec.ts` feeds a `Subject` as `events$` and uses the shared metrics registry, which the listener
    must clear on shutdown; `app.e2e.spec.ts` mocks `logger` to collect the lines (its `CASES`, `POST_ONLY` and fakes:
    Cache-Control above).
- `*.int.spec.ts` run the services' own queries on a throwaway MongoDB, for what a fake can't show: pipeline updates,
  concurrent upserts, collation, sort and paging, and which index a hot read uses. A new or changed query with logic of
  its own gets one.
  - `src/testing/mongodb.global-setup.ts` starts the server once per run (`mongodb-memory-server-core`, a single-member
    replica set on 127.0.0.1). Its `MONGODB_VERSION` is the cluster's (`cluster/mongodb/mongodb.yaml` in
    `../fremen-cluster`): change both together. The first run downloads the binary to `~/.cache/mongodb-binaries`; when
    it can't, `npm test` fails before running any spec, unit ones included, so run the `unit` project alone.
  - `useTestDatabase()` (`src/testing/test-database.ts`) gives the spec file its own database, with the client options
    and indexes of `mongo.provider.ts`, and empties it after each test. The ingester's indexes come from
    `ScrapeResultsService.ensureIndexes`. `plansOf(run)` returns the scans of the queries `run` sent.
  - Safety: the address comes only from that setup. Never connect a spec to another one, and never read `.env`,
    `MONGODB_URI` or `OSRS_TRACKER_MONGO_URI` in it: those are production.
- In a worktree, `vitest.config.mjs` only picks up that checkout's `src/`, not other worktrees'. It counts as source in
  CI's `changes` job, like `src/`, so changing it runs build and test.

## Review rules

What `conventions-reviewer` checks beyond the rules above. It reads this section; keep repo rules here, not in the
agent.

- No decisions document to read: the rules above and `CLAUDE.md` are the whole source. A missing check may also live in
  an interceptor or a shared provider (`src/common/`), not only in a caller.
- Rules that span files, checked against the whole diff: a new index and `mongo.provider.ts`; a GET route and its
  `Cache-Control`; a GET's `Cache-Control` outcomes and `CASES` in `src/app.e2e.spec.ts`; a route's statuses and its
  handler's JSDoc; a protected rule and its spec; a new env var and `Env`/`validateEnv`/`.env.example` (the ingester's:
  `IngesterEnv`/`validateIngesterEnv`); a new `image:` line in `osrs-tracker-api.yaml` and the count `deploy.yml`
  checks; a change that needs an entry under `CLAUDE.md`'s changelog rule and `CHANGELOG.md`.
- **breaks** here also covers: corrupts stored data, makes the web app refetch on hydration. A typical **check**:
  behaviour against production data, or the Lambdas in `../osrs-tracker-aws` (name the query or the Lambda to verify).

## Production testing

Verify with the command in `CLAUDE.md`. There is no development database, by choice (a local MongoDB was declined, #53):
a local run uses production data, so stick to GETs, which never write. When a change needs a write, ask first. For
`POST /players/:username/lookup`, use **ToxSick** as the test player: before the lookup, save `GET /players/ToxSick` and
`GET /players/ToxSick/hiscores?scrapingOffset=<n>` for each of its `scrapingOffsets` to the scratchpad (GETs never
write; the first page is enough, since entries are prepended). A lookup overwrites the stored player fields, merges
`scrapingOffsets` and may prepend a hiscore entry (`buildRefreshUpdate`). Claude restores that itself, with an
`update-many` that puts back the changed fields and removes a prepended entry. `POST /items/:id/lookup` only sets the
item's `lastFetch` (`lastFetchHardcore` with `?world=hardcore`; it moves to the top of `GET /items`, or of
`GET /items?world=hardcore`), so it needs nothing restored. Automated tests never touch production: they run on fakes
and a throwaway MongoDB (Tests).

Live data is read and written through the `mongodb` MCP server (`.mcp.json`, database `osrs-tracker`), which connects
with `OSRS_TRACKER_MONGO_URI` from the user's environment: the user `osrs-tracker-api` (`readWrite` on `osrs-tracker`
only) at `localhost:27017` with `directConnection=true&authSource=admin`, through the same port-forward as a local run
(`CLAUDE.md`'s Dev server), and the server's Atlas tools disabled. When it fails to connect, ask the user to start the
port-forward. In the desktop app on WSL it must be a Windows user variable passed through `WSLENV`
(`OSRS_TRACKER_MONGO_URI/u`): the app doesn't load `~/.profile`, which reaches terminal sessions only. Reads (`find`,
`count`, `aggregate`) need no prompt; every write tool asks first, even in auto mode (`permissions.ask` in
`.claude/settings.json`; a write tool a server bump adds goes there too), and the drops, `delete-many` and
`$out`/`$merge` pipelines also ask through the server's own confirmation. The cluster's MongoDB has no backups, so
before a write that can touch more than one document: save the affected documents (the server's `export` with the same
filter, or a `mongodump` of the collection), or at least show a `find` with that filter and its `count`; state the
counts to expect (`matchedCount`, `modifiedCount`, `deletedCount`), so a no-op or a too-wide filter shows; and read the
documents again afterwards. Cloud sessions and routines don't have the variable, so there the server fails to connect:
hand the user a mongosh snippet to run through the port-forward instead, starting with `use('osrs-tracker')` (mongosh
starts in `test`, where a write silently matches nothing) and with the expected counts.

## Deploy

**Deploying is merging to `main`.** Never build, push or `kubectl apply` by hand: Flux in the cluster (set up in
`../fremen-cluster`, `cluster/osrs-tracker/flux.yaml`) applies `osrs-tracker-api.yaml` from `main` and reverts manual
changes within 10 minutes.

1. When `CI` passes on a push to `main` whose `build` job ran, `.github/workflows/deploy.yml` builds the image, pushes
   it to Docker Hub as `freekmencke/osrs-tracker-api:latest` and `:<commit sha>`, and commits the digest to both
   `image:` lines (the API's and the ingester's) as `chore(deploy): deploy sha256:<first 8>` (pushed with the
   `DEPLOY_KEY` deploy key, which bypasses the PR rule). Pushes without source or image changes (docs) skip `build` and
   so don't deploy; pushes that only change `osrs-tracker-api.yaml` (digest commits, rollbacks) don't run CI at all.
   Changes under `.github/` count as source: merging them rebuilds and redeploys the same code.
2. Flux applies that commit within a minute and reports the rollout as the `Flux / sync` commit status (failures also
   reach Discord). Flux applies `main`'s tip, so a push right after the digest commit gets the status instead; the
   workflow then takes it from `main`'s tip when that contains the digest commit (same logic as osrs-tracker-web's
   `.github/scripts/deploy-wait-flux.sh`, a hand-kept copy on purpose: change both together, and consider a shared
   composite action only if they drift again, #173). It waits up to 10 minutes for it, then smoke tests
   `https://osrs-tracker-api.freekmencke.com`: `/items` and `/items/4151` answer 200, an unknown route 404 (not `/news`,
   which fetches Jagex live).
3. **Merging is the end of the job: don't wait for or watch the `CD` run.** It smoke tests on its own, and a failure
   shows as a failed `CD` run (named after the commit it deploys) and a failed `Flux / sync` status, and reaches
   Discord. Only when the user asks, follow it with `gh run watch <run-id>` (the `CD` run's, as a background Bash
   command, as in Release step 4) and smoke test the changed routes: `curl -s -D - -o /dev/null` (status,
   `cache-control`), the pod logs (the read-only `kubernetes` or `flux` MCP server's log tool;
   `kubectl -n osrs-tracker logs deploy/osrs-tracker-api --since=5m` as a fallback; reading the cluster is fine), and
   for web rendering changes the pages in the browser (see the web skill; cached pages may lag up to 5 minutes).

- **Retry** a failed deploy (Docker Hub or Flux hiccup) by re-running the failed `CD` run; a later docs-only push won't
  redeploy.
- **Roll back** by reverting the digest commit on `main` (`git revert <sha> && git push`, admin bypass): Flux applies
  the previous digest, and the revert itself doesn't trigger a build. Fix or revert the code too, or the next merge
  deploys it again.

## Release ("release it", "ship it")

Run end to end without asking; stop only on failure. Verify locally once before committing; after that CI is the gate.

1. Commit on a `<type>/<short-name>` branch, push, `gh pr create --base main`.
2. Review `gh pr diff` for bugs and leftovers while the `conventions-reviewer` agent checks the PR (spawn it without a
   `model`, which would override its Sonnet pin). Its first line is a `VERDICT:`; check each finding against the code
   before fixing it and drop the ones that don't hold. Fix both and push.
3. Get current with `main` before waiting on checks, and again before merging:
   `git fetch origin && git rebase origin/main`, fold `CHANGELOG.md` under one day's heading, verify only if the rebase
   had conflicts (a clean rebase leaves the checks to CI), `git push --force-with-lease --force-if-includes` (worktrees
   share `origin/*`, so another session's fetch can widen a bare lease and drop commits). Then poll
   `gh pr view <n> --json mergeable,mergeStateStatus` until it isn't `UNKNOWN`; on `CONFLICTING` (recheck once, it lags
   a push), rebase again: GitHub runs no PR CI on a conflicting PR, so `--watch` would hang.
4. Run `gh pr checks <n> --watch` as a background Bash command (`run_in_background`) and carry on meanwhile: the session
   is woken once, when it exits. Never wait in the foreground (it blocks the session) or with Monitor, `/loop`, `sleep`
   or a polling loop (each wake-up rereads the whole conversation). If it exits at once with "no checks reported", the
   checks aren't registered yet: run it again. When checks pass, after reading the result (never chain it as
   `--watch && gh pr merge`): `gh pr merge <n> --merge` (it deploys; if Claude Code's permission check blocks it, give
   the user the command and wait). GitHub deletes the PR branch on merge. Then pull `main` and `git fetch --prune`; in
   the main checkout also switch to `main` first and `git branch -d <branch>`. In a worktree `main` is checked out by
   the main checkout, so pull there (`git -C <main checkout> pull --ff-only`) instead of switching.
5. Done: the deploy runs on its own (Deploy step 3). Pull `main` again later for the digest commit.

## Commit and push

- PRs need the `build`, `lint`, `test` and `zizmor` checks (the `main` ruleset); `build` and `test` report as skipped
  when CI finds no source changes, which still passes. `zizmor` audits `.github/`: fix a finding, or ignore it on its
  line with `# zizmor: ignore[<audit>]` and the reason beside it (never a whole-file ignore), and run it locally with
  `GH_TOKEN=$(gh auth token) uvx zizmor@<version in zizmor.yml> .`. The same ruleset blocks a merge on CodeQL code
  scanning (default setup, `default` suite) alerts of high severity or higher, or of `error` level: fix the alert, or
  dismiss it with a reason in the Security tab, and never copy an open alert's details into an issue, PR, commit or
  `CHANGELOG.md` (it's a vulnerability report in a public repo). `build` also builds the image and checks that `sharp`
  converts in it, so a `Dockerfile` change is tested on the PR (CD only builds after merging, and there is no Docker
  locally).
- That CodeQL rule also blocks a PR CodeQL never analysed: default setup skips a PR that changes no JS/TS or workflow
  file (seen in osrs-tracker-packages; GitHub doesn't document it), so the PR stays BLOCKED with no `CodeQL` check. Once
  `build`, `lint`, `test` and `zizmor` pass and `gh pr checks <n>` lists no `CodeQL`, merge with
  `gh pr merge <n> --merge --admin`. `--admin` skips every rule, so never use it while a check fails or is pending
  (osrs-tracker/osrs-tracker-packages#11).
- `main` or a PR: see `CLAUDE.md`. Doc-only changes skip the verify skill, but CI's link check (lychee, in `lint`) fails
  `main` on a broken local link or `#anchor`: run it first on the tracked files (a glob would also check
  `node_modules`), `lychee --offline --include-fragments $(git ls-files '*.md')`. The admin account bypasses `main`'s PR
  rule; after a direct push, watch its **CI** run, not CD: `gh run watch <run-id> --exit-status` as a background Bash
  command, as in Release step 4 (the ID from
  `gh run list --commit "$(git rev-parse HEAD)" --workflow CI --json databaseId`, the full SHA; empty right after the
  push, so ask again). A direct push to `main` with source changes deploys it. From a worktree, push with
  `git push origin HEAD:main`.
- Conventional commits. `chore(deploy)` is reserved for the CD workflow's digest commits (it skips them).
- `CHANGELOG.md`: newest day first. Busy days get `###` subtitles (by area, "Behind the scenes" last); extend an
  existing entry rather than add a near-duplicate, and don't repeat the subtitle in its entries. When adding an entry,
  reread the whole day: add subtitles once it's busy, and merge entries about the same feature. Say why, not only what.
  An entry that breaks a consumer (a response shape, a route, a status code, a header the web app relies on) starts with
  `**Breaking:**`, under the area it belongs to.
- Dependabot PRs (`.github/dependabot.yml`) carry no `CHANGELOG.md` entry, and merging one deploys. After merging, add
  one only when a bump changes behaviour (a new feature used, a fix that matters, a breaking change handled): a
  "Dependency updates: …" entry under that day's "Behind the scenes" naming the bump and its effect, committed straight
  to `main` (no source change, so no redeploy) and extended for further ones that day. A routine bump gets none. Base
  image PRs bump the digest in both `FROM` lines. Actions are pinned to commit SHAs with a `# vX.Y.Z` comment, which the
  actions PRs bump together: pin a new action the same way (`gh api repos/<owner>/<repo>/commits/<tag> --jq .sha`),
  never by tag. npm majors are ignored in the config: upgrade them by hand from an issue, together with whatever must
  move with them (e.g. NestJS 12 needed TypeScript 6). TypeScript `>=6.1` is ignored too, which keeps it on 6.0.x: no
  6.1 will ship, so the ignore blocks TypeScript 7. Lift it, and upgrade by hand from an issue, once both
  `typescript-eslint` (its peer range is `<6.1.0`) and the Nest CLI accept TypeScript 7: the CLI needs the compiler API,
  which 7.0 doesn't ship (expected back in 7.1), so `npm run build` fails on 7.0.
- GPG "Inappropriate ioctl for device": ask the user to run `echo test | gpg --clearsign > /dev/null` in their terminal.
- If `gh pr edit` fails on a Projects (classic) error:
  `gh api -X PATCH repos/osrs-tracker/osrs-tracker-api/pulls/<n> -F body=@<file>`.
