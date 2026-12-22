# Lazy-load quiet hours rules with an incremental cache

- Status: Accepted
- Date: 2026-12-22
- Deciders: SubTrackr maintainers

## Context

Workers check the recipient's quiet-hours rule before dispatching each notification
(issue #2479). Each check fetched the rule from the primary store. That put a network
round trip on the hot path, so tail latency followed the store's p99. Bursts, such as a
renewal batch for one household, started a burst of identical fetches for the same key.
Each check also re-parsed `HH:mm` strings and built a new `Intl.DateTimeFormat`, which
is expensive.

Rules change rarely and one key at a time. A full flush on every change would throw away
the warm cache for every other tenant.

## Decision

We add `createQuietHoursRuleCache` in `workers/src/handlers/quiet_hours_rule.ts`:

- **Lazy loading.** A rule is fetched through the injected `loader(key)` only on first
  access. Construction does no I/O and nothing is pre-warmed.
- **Per-key entries with TTL and version.** Found rules live for `ttlMs` (default 5 min).
  "No rule configured" (`null`) is cached for `negativeTtlMs` (default 60 s; `0` turns it
  off). Each entry keeps the source `version`.
- **Bounded size.** LRU eviction at `maxEntries` (default 10 000) uses Map insertion order.
  A cache hit moves the key to most-recently-used.
- **Singleflight.** Concurrent misses for one key share one loader call.
- **Incremental changes.** `applyDelta({ kind: 'upsert' | 'delete', ... })` changes one
  key:
  - A delta older than the cached version is ignored (`stalePatches`).
  - A delete leaves a versioned tombstone for `ttlMs`, so a late, older load or upsert
    cannot bring the rule back.
  - `invalidate(key)` drops one key. `clear()` drops all keys and exists only for store
    failover.
- **Stale-load protection.** A delta or invalidation that lands while a load is in flight
  marks that load superseded. A superseded load never writes to the cache. Its callers get
  the newer cached value if there is one. New callers start a fresh load instead of joining
  it.
- **Failures are never cached.** A loader rejection, including a synchronous throw, becomes
  a `QuietHoursRuleError` with code `LOAD_FAILED`, and the original error is kept in
  `underlying`. A malformed rule raises `INVALID_RULE` and names the failing field. The next
  access retries. The other stable codes are `INVALID_KEY`, `INVALID_TIME` and
  `INVALID_OPTIONS`.
- **Compiled rules.** Each cached rule stores its parsed window and a reusable formatter.
  A cache hit evaluates with no parsing and no allocation beyond `formatToParts`. Cached
  rules are frozen copies, so later changes to the loader's object cannot corrupt the
  cache.
- **Evaluation.** `isWithinQuietHours(rule, at)` and `cache.isQuiet(key, at?)` follow the
  same window rules as `evaluateQuietHours` in `scripts/quiet_hours_rule/quiet-hours-rule.ts`:
  - The start is inclusive and the end is exclusive.
  - When `end < start`, the window runs overnight across midnight.
  - When `start === end`, the window covers the whole day.
  - A disabled rule is never quiet.

  The handler reuses `parseTime` from that module. It formats local time with
  `hourCycle: 'h23'`, because some engines render midnight as `24:xx` under
  `hour12: false`, and `parseTime` rejects that value. It also checks `HH:mm` strictly and
  rejects unknown IANA timezones before parsing.

## Consequences

- Cache hits make no I/O, so the hot path no longer depends on the store's latency.
  Stampedes on one key collapse into a single load.
- A rule change reaches workers through `applyDelta` from the change feed. Without a delta,
  staleness is bounded by `ttlMs`. Other keys stay warm.
- Version ordering assumes the store's `version` only increases. A lagging replica that
  serves an older version after a cached entry expired can still be cached until the next
  TTL. This risk was accepted.
- Memory is bounded by `maxEntries` plus one in-flight record per key that is loading.
- There is no built-in load timeout. Callers that need one should wrap the loader, for
  example with an `AbortSignal` deadline. A timeout then reports as `LOAD_FAILED`, and the
  cache does not keep it.

## Observability

All hooks are injected and default to no-ops (`noopQuietHoursRule{Logger,Metrics,Tracer}`).

- Metrics are listed in `QUIET_HOURS_RULE_METRICS`:

  | Metric | Type | Tags |
  | --- | --- | --- |
  | `quiet_hours_rule.cache.hit` | counter | none |
  | `quiet_hours_rule.cache.miss` | counter | none |
  | `quiet_hours_rule.cache.coalesced` | counter | none |
  | `quiet_hours_rule.cache.eviction` | counter | `reason`: `capacity` or `expired` |
  | `quiet_hours_rule.cache.invalidation` | counter | `scope`: `key` or `all` |
  | `quiet_hours_rule.cache.patch` | counter | `result`: `applied` or `stale` |
  | `quiet_hours_rule.load.error` | counter | `code` |
  | `quiet_hours_rule.load.latency_ms` | histogram | `outcome`: `found`, `absent` or `error` |

- Logs: `quiet_hours_rule.loaded` (info), `quiet_hours_rule.load_failed` (warn),
  `quiet_hours_rule.load_discarded` (info) and `quiet_hours_rule.stale_delta_ignored`
  (info).
- Traces: one `quiet_hours_rule.load` span per loader call, ended with `outcome`,
  `durationMs` and `version` or `code`. Cache hits create no span.
- `cache.stats()` returns `size`, `inflight` and every counter, for health endpoints.

## Testing

`workers/src/handlers/__tests__/quiet_hours_rule.test.ts` uses an injected fake clock and
deferred promises, with no real timers. It covers:

- lazy loading
- cache hits
- TTL expiry
- negative caching
- coalesced concurrent misses
- LRU eviction
- incremental upserts and deletes, and rejection of stale deltas
- in-flight loads superseded by a delta or invalidation
- loader failures, both asynchronous and synchronous, that are not cached
- invalid rules, keys, times, deltas and options
- overnight, same-day, all-day, disabled and non-UTC timezone evaluation
- metric, log and span hooks

## Alternatives considered

- **Keep fetching on every check.** Rejected, because store latency stays on the hot path.
- **Warm all rules at worker boot**, as in renewal notices. Rejected, because the key space
  is every user and most are never notified in a given worker's lifetime.
- **Flush the whole cache on any rule change.** Rejected, because one tenant's edit would
  make every other tenant miss.
- **Cache loader errors briefly.** Rejected, because a transient store blip would turn into
  wrong suppression decisions for the whole error TTL. Singleflight already limits retry
  load.
- **Call `evaluateQuietHours` directly.** Rejected for the hot path. It rebuilds the
  formatter on every call and can fail on `24:xx` midnight output. It is still the source of
  truth for the window semantics.
