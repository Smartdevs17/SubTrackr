# Statement Scrape

Normalizes raw bank/card statement rows into SubTrackr transactions.

## Scope

- `backend/src/services/statement_scrape.ts` — CSV/row normalization.
- `apps/web/components/statement_scrape` — UI state helpers for the import/review flow.
- `backend/src/services/__tests__/statement_scrape.test.ts` — CI validation.

## Contract

Input rows (CSV or JSON objects) may contain `date`, `description`, `amount`, `currency`, `merchant`.
Output rows are normalized:

```ts
{
  id: "stmt_<stable-hash>",
  postedAt: "2026-01-02T00:00:00.000Z",
  description: "Netflix",
  merchant: "Netflix",
  amountCents: -1599,
  currency: "USD"
}
```

Invalid rows are reported in `errors[]` with row index; valid rows still return (partial success). The service never throws for bad rows, only for invalid top-level input.

## Observability

- logs: `statement_scrape.completed`, `statement_scrape.row_failed`
- metrics: `statement_scrape.rows_total`, `statement_scrape.rows_parsed_total`, `statement_scrape.row_failed_total` (tagged by `source`)

## CI validation

```bash
npx jest --config jest.backend.config.js --testMatch "**/backend/src/services/__tests__/statement_scrape.test.ts" --runInBand
```

The test covers valid normalization, partial failures, quoted CSV parsing, and invalid top-level input.
