# Annual anchor date

Issue #2449. `index.ts` is the single clock abstraction and resolver for annual
anchor dates. `apps/mobile/src/screens/annual_anchor_date.ts` imports it directly
and adds only form mapping, an immutable screen state machine and display
formatting. No component reads `Date.now()` or `new Date()` itself.

## Clock

```ts
const clock = createAnnualAnchorClock(() => new Date('2026-11-30T12:00:00.000Z'));
clock.now(); // Date
clock.toISOString(); // ISO-8601 string
clock.year(); // UTC year
```

`resolveAnnualAnchor(input, clock, observability)` reads the clock at most once.
An explicit `asOf` string puts the resolver in replay mode and skips the clock
entirely, which is what the mobile adapter uses after its single form snapshot.

## Behaviour

- Anchors are UTC calendar dates (`anchorMonth` 1-12, `anchorDay` 1-31).
- The resolver returns the next anchor on or after the observation day, so a
  passed anchor rolls into the following year.
- A February 29 anchor skips non-leap years rather than moving to February 28.
- `due` is true when the anchor is within the inclusive `dueWindowDays` window
  (default 7). `daysUntil` is a UTC calendar-day count.
- Invalid input raises `AnnualAnchorError` with codes `INVALID_CLOCK`,
  `INVALID_INPUT`, `INVALID_MONTH`, `INVALID_DAY`, `INVALID_AS_OF` and
  `INVALID_WINDOW`.

## Observability

Resolution emits one of `annual_anchor.resolved` / `annual_anchor.due` log,
metric and trace events; rejections emit `annual_anchor.rejected` plus an
`annual_anchor.rejections` metric. Hooks are optional and default to no-ops.

## Tests

```bash
npx jest --config jest.backend.config.js \
  packages/categorization/annual_anchor_date/__tests__/annual_anchor_date.test.ts \
  apps/mobile/src/screens/annual_anchor_date.test.ts --runInBand
```
