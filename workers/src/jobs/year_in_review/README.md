# Year-in-review generation

`workers/src/jobs/year_in_review/` turns queued user/year jobs into persisted
annual subscription-spending reports. The pure report builder lives in
`ml-service/app/year_in_review.ts`; the worker accepts source, queue, and store
adapters so production persistence and data loading remain owned by their
existing services.

## Usage

```ts
import {
  enqueueYearInReview,
  YearInReviewWorker,
} from './workers/src/jobs/year_in_review';

const worker = new YearInReviewWorker({
  source: { load: (userId, year) => loadAnnualCharges(userId, year) },
  store: yearInReviewStore,
  queue: yearInReviewQueue,
  onEvent: (event) => logger.info('year-in-review', event),
  onMetrics: (metrics) => metricsClient.gauge('year_in_review.generated', metrics.generated),
});

await enqueueYearInReview(yearInReviewQueue, { userId: 'user-123', year: 2026 });
worker.start();
```

`source.load` returns a `YearInReviewInput` with the requested user and year,
subscription names/IDs, and charge dates, amounts in cents, and ISO currency
codes. `store` implements `get(userId, year)` and `put(report)`; use a durable
adapter in production. In-memory queue and store adapters are provided for
local use and tests.

## Report and retries

- Charges are grouped by currency, with a January-to-December spend series,
  total spend, charge count, and up to three top subscriptions per currency.
  Charges outside the requested UTC calendar year are excluded; currencies
  are never combined.
- One stable job ID per user/year deduplicates enqueues. Existing reports are
  not regenerated.
- Transient source/store errors are retried up to three total attempts, by
  default after 1 second then 2 seconds, capped at 30 seconds. Invalid payloads
  and mismatched source data are terminal. Exhausted jobs invoke `onDeadLetter`.
- `tick()` processes a bounded batch and skips overlapping ticks. `start()` polls
  immediately; `stop()` clears the timer.

## Observability and tests

`onEvent` reports generated, already-present, retry-scheduled, invalid-payload,
and dead-letter outcomes. `onMetrics` and `getMetrics()` expose tick, generation,
retry, failure, and dead-letter counters. Structured worker logs omit user IDs.

Run the focused tests with:

```bash
npx jest --config jest.backend.config.js --testMatch '**/workers/src/jobs/year_in_review/__tests__/**/*.test.ts' '**/ml-service/app/__tests__/year_in_review.test.ts' --runInBand
```
