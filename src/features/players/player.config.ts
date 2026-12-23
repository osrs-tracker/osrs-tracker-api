import type { ResiliencePreset } from '@nestjs/resilience';

/** A stored player is refreshed on lookup once it's this many hours old. */
export const MIN_PLAYER_REFRESH_HOURS = 2;

/**
 * Hiscore requests to Jagex in flight at once per pod. The proxy is shared with the process-players Lambda. A lookup
 * asks five tables at once, so one lookup and most of a second run together; the rest wait.
 */
export const MAX_CONCURRENT_HISCORE_REQUESTS = 8;

/**
 * Hiscore requests waiting for a slot; beyond that they fail at once (503 or `refreshFailed`) instead of holding a
 * visitor's request open. 4x the concurrency: at five requests a lookup this holds about six lookups, so eight at once
 * with those in flight. The last one waits four rounds of requests, about 3s at Jagex's usual 0.7 to 0.9s each.
 */
export const MAX_QUEUED_HISCORE_REQUESTS = 4 * MAX_CONCURRENT_HISCORE_REQUESTS;

/**
 * Longest a hiscore request waits for a slot: the hiscores client's own timeout (10s), so a request doesn't wait longer
 * for a slot than for Jagex itself.
 */
export const HISCORE_QUEUE_TIMEOUT_MS = 10_000;

/** Name of the `@nestjs/resilience` preset that every request to Jagex's hiscores goes through. */
export const JAGEX_HISCORES = 'jagex-hiscores';

/**
 * Caps the requests in flight and queued per pod, and stops asking Jagex for 30s once at least half of the last 20
 * requests (at least 11) failed, so an outage answers at once instead of after a timeout per lookup. A failed lookup
 * counts one to five failures: the normal table's, and those of the other four that failed before they were cancelled.
 * 11 is the fewest calls of which five failures are under half, so one unlucky lookup never opens the circuit on its
 * own. A not-found player is a success. No `retry` (it adds latency to a visitor's lookup, and process-players retries
 * on its own schedule) and no `timeout` (the hiscores client has its own).
 */
export const JAGEX_HISCORES_PRESET: ResiliencePreset = {
  bulkhead: {
    maxConcurrent: MAX_CONCURRENT_HISCORE_REQUESTS,
    maxQueue: MAX_QUEUED_HISCORE_REQUESTS,
    queueTimeout: HISCORE_QUEUE_TIMEOUT_MS,
  },
  circuitBreaker: {
    failureRateThreshold: 50,
    minimumCalls: 11,
    slidingWindow: { type: 'count', size: 20 },
    openDuration: '30s',
  },
};

/** How long a preview remembers that a name isn't on the hiscores, and how many such names it remembers. */
export const NOT_FOUND_CACHE_TTL_MS = 60_000;
export const NOT_FOUND_CACHE_MAX = 10_000;
