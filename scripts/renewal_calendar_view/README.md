# renewal_calendar_view

Normalises subscription renewals into a deterministic, UTC-based calendar view
with an explicit persistence boundary (issue #2459).

- `apps/web/components/renewal_calendar_view.ts` owns the domain:
  - `buildRenewalCalendarView(ownerId, subscriptions, { now, windowDays })`
    validates each row, skips malformed or non-billable rows with
    `renewal_calendar.subscription.skipped` logs and metrics, groups renewals
    into UTC days inside `[windowStart, windowEndExclusive)`, separates
    overdue renewals (`renewalDate < windowStart`) and computes per-day and
    per-currency totals in minor units.
  - `RenewalCalendarViewStore` is the persistence port (`load` returns the raw
    untrusted record, `save` persists a view). `loadRenewalCalendarView`
    validates the stored record and re-derives all aggregates through
    `normalizeStoredRenewalCalendarView`; corrupt, unsupported or mismatched
    records resolve to `unavailable` and never leak into the UI.
    `saveRenewalCalendarView` reports persistence errors as `persisted: false`.
  - `createInitialRenewalCalendarState` / `reduceRenewalCalendarState` and the
    `visible*` selectors drive the web view (date + currency filters).
- `scripts/renewal_calendar_view/index.ts` wires the domain to a file-backed
  store (`FileRenewalCalendarStore`, atomic temp-file + rename writes).

## Usage

```bash
# Build and persist a view for a deterministic clock instant
npx tsx scripts/renewal_calendar_view/index.ts build \
  --input subscriptions.json --state .cache/renewal-calendar.json \
  --owner user-1 --now 2026-12-21T09:00:00.000Z --json

# Read the persisted view back for the same window
npx tsx scripts/renewal_calendar_view/index.ts show \
  --state .cache/renewal-calendar.json --owner user-1 \
  --now 2026-12-21T09:00:00.000Z --json
```

`--input` accepts either a JSON array of subscriptions or
`{ "ownerId": "...", "subscriptions": [...] }`. Use `--input -` to read stdin.
Exit codes: `0` success, `1` input/persistence/not-found failure, `2` usage
error.

## Tests

```bash
npx jest --config jest.backend.config.js --runTestsByPath \
  scripts/__tests__/renewal_calendar_view.test.ts
```
