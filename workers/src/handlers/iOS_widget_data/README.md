# iOS widget data precompute cache (issue #2487)

WidgetKit polls the app extension at OS-decided intervals. Without a precompute
layer every poll re-scans the full subscription list, re-aggregates spend and
re-serialises, producing latency spikes that cause WidgetKit to throttle
refreshes. This change replaces the hot path with a frozen, wire-ready snapshot
backed by an incremental row cache.

## How the cache works

| Step | Detail |
| --- | --- |
| **Content hash** | Each subscription row hashes its own fields with a seeded djb2. Identical inputs produce the same hash without scanning or sorting. |
| **Row reuse** | On each build, rows whose content hash matches the cached version are served from memory — no recompute. |
| **Snapshot hash** | The snapshot-level hash is computed over all row hashes. When nothing changed, `unchanged: true` is returned and the caller skips the write entirely. |
| **LRU eviction** | The row cache caps at `cacheMaxEntries` (default 2 000); oldest-last-used entries are evicted when the cache fills. |
| **Stale pruning** | Rows for subscriptions absent from the latest build are pruned automatically, keeping the cache bounded. |

## Scope

| Path | Role |
| --- | --- |
| `workers/src/handlers/iOS_widget_data/index.ts` | Incremental cache (`WidgetRowCache`), builder (`createWidgetDataHandler`), validation, summary computation, metrics/logger hooks. |
| `workers/src/jobs/iOS_widget_data.ts` | Job entry point: validates payload, delegates to the handler, skips the write on `unchanged` or still-fresh snapshots, surfaces typed `WidgetJobError` codes. |

## Skip logic

```
forceRebuild=false && handler.isFresh()  →  status: 'skipped'   (no build, no write)
forceRebuild=true  || !handler.isFresh() →  build()
  unchanged==true                         →  status: 'unchanged'  (no write)
  unchanged==false                        →  writer.write()
                                             status: 'built'
```

## Observability

Injected `WidgetDataMetrics` hooks: `recordBuild(cacheHits, cacheMisses, durationMs)` and
`recordCacheEviction(evicted)`. Every rejection is a typed `WidgetDataError` or
`WidgetJobError` with a stable code. The snapshot carries `cacheHits`, `cacheMisses` and a
`snapshotHash` for dashboards.

## Tests

```bash
make ios-widget-data-test
# or directly:
npx jest --config jest.backend.config.js \
  --testMatch '**/workers/src/**/__tests__/**/*iOS_widget_data*.test.ts' --runInBand
```

Coverage includes: validation of every field, hash stability, partial-change
cache reuse, LRU eviction, stale pruning, freshness window, changed-vs-unchanged
write gating, write-error propagation, force-rebuild bypass, userId threading.
