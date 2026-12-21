# Renewal Notice Boot Cache (Issue #2477)

Pre-warms a bounded, TTL-aware LRU cache of renewal notices at worker boot so
hot-path renewal notice jobs resolve in memory without per-job store
round-trips.

## Architecture

| Path | Role |
| --- | --- |
| `packages/subscriptions/renewal_notice/index.ts` | Bounded LRU + TTL `RenewalNoticeCache`, deterministic UTC-day keying, revision guard, paginated `warmAtBoot`, single-flight `getOrLoad` fallback, typed `RenewalNoticeCacheError`, and observability hooks. |
| `workers/src/handlers/renewal_notice.ts` | `bootRenewalNoticeWorker` and `createRenewalNoticeWorkerHandler` integrating boot warm-up, job validation, cache lookup/fallback, delivery dispatch, and subscription invalidation. |

## Key Guarantees

- **Bounded Memory & Boot Budget**: `maxEntries` (default `5000`), `ttlMs` (default `15m`), `bootBatchSize` (`500`), `bootMaxRecords` (`5000`), and `bootTimeoutMs` (`5000ms`) bound memory usage and startup latency.
- **Fail-Open Boot (Configurable)**: `failOpenOnBootError: true` (default) logs/records failures or timeouts and starts the worker with fallback to single-flight `source.loadOne`. Set `failOpenOnBootError: false` to fail fast on boot errors.
- **Stale-Write Protection**: Lower `revision` records never overwrite newer cached revisions.
- **Single-Flight Fallback**: Concurrent misses for the same `(subscriptionId, kind, renewalDate)` share one `source.loadOne` call.

## Observability

Inject `metrics`, `logger`, and `tracer` into `RenewalNoticeCache` or `bootRenewalNoticeWorker`:

- **Metrics**: `recordBootWarmup`, `recordCacheHit`, `recordCacheMiss`, `recordCacheEviction`, `recordFallbackLoad`
- **Traces**: `renewal_notice.cache.boot_warmup`, `renewal_notice.cache.fallback_load`, `renewal_notice.worker.process`
- **Logs**: `renewal_notice.boot_warmup.*`, `renewal_notice.worker.*`

## Running Tests

```bash
npx jest --config jest.backend.config.js --testMatch "**/packages/subscriptions/renewal_notice/__tests__/**/*.test.ts" --runInBand
npx jest --config jest.backend.config.js --testMatch "**/workers/src/handlers/__tests__/renewal_notice.test.ts" --runInBand
```
