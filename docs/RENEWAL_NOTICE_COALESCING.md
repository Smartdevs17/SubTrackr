# Renewal notice debounce with coalesced server writes (issue #2488)

Renewal notices were previously written per categorisation intent: the same
subscription was re-classified on every tick, and every classification issued a
server write. Users felt the lag, operators felt the write amplification.

## Change

Intents now flow through one debounce point before touching the server:

1. **Key** — each intent maps to `renewal-notice:<subscriptionId>:<kind>:<renewal-day>`,
   so repeated classifications of the same renewal collapse onto one pending
   write (idempotent across retries and flushes).
2. **Debounce** — an intent only becomes due `windowMs` after its latest
   enqueue; earlier flushes defer it instead of writing.
3. **Coalesce** — identical `payloadRevision` intents increment the pending
   entry's `coalescedCount`; a newer revision supersedes the payload and
   restarts the window, so a write always lands with the freshest content.
4. **Batch** — due writes leave in one writer call per `maxBatchSize` entries
   (stable key order), which is the "coalesced server write" unit.
5. **Fail safe** — writer failures keep entries pending; nothing is lost and
   the next flush retries.

## Scope

| Path | Role |
| --- | --- |
| `packages/categorization/renewal_notice/index.ts` | Debounce/coalescing engine, idempotency keys, pure flush planner, typed `RenewalNoticeError` codes, injected metrics/logger with no-op defaults. |
| `packages/pricing/renewal_notice.ts` | Pricing adapter: validates price changes, skips no-op deltas, formats locale-free amount deltas and reuses the shared debouncer so pricing notices ride the same write path. |

## Observability

- `recordEnqueued`, `recordCoalesced`, `recordFlushed(batchCount, writeCount)`,
  `recordWriteFailed(key, reason)` metrics hooks and `info`/`warn` logger, all
  injectable with no-op defaults.
- Each emitted write carries `coalescedCount`, `payloadRevision` and stable
  `key`, so dashboards can plot intents received versus writes performed.

## Tests

```bash
make renewal-notice-test
```

Coverage includes: typed validation of every field, key bucketing, window
deferral with an injected clock, duplicate coalescing, revision supersede,
writer-failure retention, batch-size bounds, deterministic pure planning and a
1,000-intent burst across 200 subscriptions collapsing to one write per key.
