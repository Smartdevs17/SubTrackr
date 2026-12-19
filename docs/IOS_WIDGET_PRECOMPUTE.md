# iOS widget data precompute cache (issue #2487)

Closes the tail-latency and WidgetKit throttle gap by precomputing frozen,
wire-ready widget snapshots with an incremental row cache.

## Summary

| Before | After |
| --- | --- |
| Each poll re-scans all subscriptions, re-aggregates spend and re-serialises | First poll builds and caches; subsequent polls with identical data skip the write entirely |
| No write guard: identical data wrote redundantly on each tick | `unchanged` and `skipped` paths short-circuit; the writer is called only when content changes |
| No scope for the ML/worker layer to contribute caching | `createWidgetDataHandler` and `WidgetRowCache` are injectable so any service can share the warm cache |

See [`workers/src/handlers/iOS_widget_data/README.md`](../workers/src/handlers/iOS_widget_data/README.md)
for the full design including skip logic, LRU eviction, stale pruning and
observability details.

## Tests

```bash
make ios-widget-data-test
```
