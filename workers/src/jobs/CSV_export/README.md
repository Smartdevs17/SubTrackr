# CSV export job

A thin worker adapter that builds CSV exports with jurisdictional formatting.

## Boundary

- Validates queued payloads (`requestId`, `userId`, `records`, optional `origin`).
- Resolves jurisdiction from `origin`; applies region-specific delimiter,
  decimal separator, date format, and field allowlist.
- Persists via an injected `CsvExportStore` when provided.
- Emits logs, metrics, and trace spans tagged with jurisdiction.

## Outcomes

`export` always resolves with a `CsvExportResult`:

- `{ ok: true, csv, byteLength }` when the CSV was built (and stored).
- `{ ok: false, code, retryable }` on validation or storage failure.

Invalid requests are never retried; storage failures are retryable.

## Tests

Run with the backend Jest config:

```bash
npx jest --config jest.backend.config.js --testMatch '**/workers/src/jobs/CSV_export/__tests__/**/*.test.ts'
```
