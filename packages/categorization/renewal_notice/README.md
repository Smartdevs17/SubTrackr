# Renewal notice debounce with coalesced writes (issue #2488)

Categorisation re-classifies the same renewals on every tick. Previously each
intent immediately produced a server write, which amplified writes and delayed
user-visible notices. This module debounces those intents and coalesces them
into a single write per logical notice.

## Semantics

| Concept | Behaviour |
| --- | --- |
| Idempotency key | `renewal-notice:<subscriptionId>:<kind>:<renewal-day>` — one coalesced write per subscription, notice kind and renewal day. |
| Debounce window | An intent becomes due `windowMs` (default 60s) after its latest enqueue; flushes before that only defer it. |
| Coalescing | Identical `payloadRevision` intents collapse into the pending entry (`coalescedCount` grows, no new write). |
| Revision supersede | A newer revision replaces the pending payload and restarts the window, so the write always lands with the freshest content. |
| Batching | Due writes are chunked to `maxBatchSize` (default 500) per writer call, in stable key order. |
| Failure safety | A failing writer keeps entries pending for the next flush; nothing is dropped. |

## Observability

Injected hooks (no-op defaults): `recordEnqueued`, `recordCoalesced`,
`recordFlushed(batchCount, writeCount)`, `recordWriteFailed(key, reason)` plus
an `info`/`warn` logger. Every rejection is a typed `RenewalNoticeError` with a
stable code (`INVALID_INPUT`, `INVALID_KIND`, `INVALID_CONFIG`, …).

## Pricing adapter

`packages/pricing/renewal_notice.ts` reuses this engine instead of duplicating
it: it validates price changes, skips no-op deltas, formats locale-free amount
deltas and exposes `createRenewalPriceNoticeDebouncer`, so pricing surfaces
ride the same coalesced write path.

## Tests

```bash
make renewal-notice-test
# or directly:
npx jest --config jest.backend.config.js \
  --testMatch '**/packages/categorization/**/__tests__/**/*.test.ts' --runInBand
npx jest --config jest.backend.config.js \
  --testPathPattern packages/pricing/__tests__/renewal_notice.test.ts --runInBand
```

The suite includes a 1,000-intent burst across 200 subscriptions asserting the
writer receives exactly one write per idempotency key and that the sum of
`coalescedCount` equals the number of intents received.
