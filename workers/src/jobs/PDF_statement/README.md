# PDF statement job

A thin worker adapter around the typed boundary in
`packages/subscriptions/PDF_statement.ts`.

## Boundary

`PDF_statement.ts` owns the canonical request, result, failure, renderer,
store and observability contracts. The worker never redefines those shapes; it
only:

1. parses and validates the queued payload,
2. calls the injected `PdfStatementRenderer`,
3. verifies the renderer totals against the validated request,
4. persists via the injected `PdfStatementStore`,
5. emits logs, metrics and trace spans.

## Outcomes

`process` always resolves with a `PdfStatementOutcome`:

- `{ ok: true, value }` when the statement was rendered and stored.
- `{ ok: false, error }` with a typed `code` (`INVALID_REQUEST`,
  `UNSUPPORTED_SCHEMA`, `RENDER_FAILED`, `STORAGE_FAILED`) and a `retryable`
  flag. Invalid requests and unsupported schemas are never retried; renderer
  and storage failures are retryable.

## Tests

Run with the backend Jest config:

```bash
npx jest --config jest.backend.config.js --testMatch '**/workers/src/jobs/PDF_statement/__tests__/**/*.test.ts'
```

`--testMatch` must be paired with `roots` or `testPathIgnorePatterns` overrides
because the shared backend config scopes tests to `backend/**`; the boundary
tests under `packages/subscriptions/__tests__/PDF_statement.test.ts` run with
the same config and a `packages/subscriptions` match.
