# Monthly digest handler

A single worker handler for the monthly-digest lifecycle, consolidated around
one canonical reducer in `ml-service/app/monthly_digest.ts`.

## Transition guards

States: `idle → collecting → ready → sending → sent`, with `failed → ready`
via `RETRY_SCHEDULED`, `skipped` from `collecting`, and `failed` from `sending`.
The reducer enforces, in a fixed order:

- valid `YYYY-MM` period and ISO timestamps,
- user/period ownership of the stored record,
- `stale_event` for out-of-order events,
- `send_window_closed` for collection attempts after the month ends,
- `duplicate_period` replays and other `illegal_transition`s,
- `empty_digest` for collections with no positive-value entries,
- bounded retries via `maxAttempts` (default 3).

Rejected events resolve with `applied: false`, a reason and no persistence or
delivery. Infrastructure failures throw a retryable
`MonthlyDigestHandlerError`.

## Observability

`monthly_digest.events`, `monthly_digest.transitions` and
`monthly_digest.guards` metrics, structured logs for received/applied/rejected
events, and `monthly_digest.reduce` / `monthly_digest.commit` trace spans.

## Tests

```bash
npx jest --config jest.backend.config.js --testMatch '**/monthly_digest.test.ts'
```
