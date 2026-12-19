# Weekly digest

`packages/subscriptions/weekly_digest.ts` owns the domain rules: a Monday-to-Monday
UTC window, entry validation/skipping, UTC day grouping and per-currency totals.
`apps/web/components/weekly_digest/index.ts` maps that result into an immutable
view state (`idle → loading → ready | error`) and formats values for display.

```ts
import { buildWeeklyDigest } from '../../packages/subscriptions/weekly_digest';
import {
  createInitialWeeklyDigestState,
  reduceWeeklyDigestState,
  visibleDigestEntries,
} from './components/weekly_digest';

const digest = buildWeeklyDigest(subscriptions, {
  now: () => new Date(),
  logger,
  metrics,
});
const ready = reduceWeeklyDigestState(createInitialWeeklyDigestState(), {
  type: 'success',
  digest,
});
const entries = visibleDigestEntries(ready);
```

- Cancelled, out-of-window and malformed subscriptions are skipped; valid rows
  are always kept. Skips emit `weekly_digest.entry_skipped` logs and counters.
- `weeklyDigestId({ weekStart })` is a stable idempotency key for a digest week.
- Every time read goes through the injected `now()` clock; no module reads the
  ambient clock outside its default.

Tests: `npx jest --config jest.backend.config.js --testMatch '**/weekly_digest.test.ts' --runInBand`
