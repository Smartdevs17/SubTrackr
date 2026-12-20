# Batch Duplicate Warning Handler

`workers/src/handlers/duplicate_warning` and `ml-service/app/duplicate_warning.ts` implement batch duplicate subscription detection and schema-aware dictionary/tuple encoding.

## Design

- **Schema-Aware Encoding (`DuplicateWarningBatchV1`)**:
  - Replaces repeated JSON keys and string values (`userId`, `merchant`, `currency`, `billingCycle`, `reason`) with deduplicated dictionary tables and fixed-order integer/scalar tuples.
  - Verifies `schemaVersion` (`1`) and `schemaHash` (SHA-256 of `DUPLICATE_WARNING_SCHEMA_DEFINITION`) on decode, throwing `DuplicateWarningSchemaError` on schema drift or out-of-bounds indices.
- **Linear-Time Batch Detection (`detectDuplicateWarningsBatch`)**:
  - Groups candidates by `(userId, normalizedMerchant, currency, billingCycle)` in $O(N)$ instead of $O(N^2)$ pairwise scanning, avoiding cross-currency false positives and duplicate `(A, B)`/`(B, A)` pairs.
- **Worker Batch Handler (`handleDuplicateWarningBatch`)**:
  - Processes either raw `SubscriptionCandidate[]` or pre-encoded `DuplicateWarningBatchV1` payloads in bounded chunks (`maxBatchSize`, default `500`), deduplicates across repeated warnings, and isolates sink failures when `continueOnSinkError` is enabled.

## Observability

- **Logs**: `duplicate_warning.worker.batch_processed`, `duplicate_warning.worker.schema_error`, `duplicate_warning.worker.sink_failed`
- **Metrics**: `candidates_scanned`, `warnings_emitted`, `warnings_deduplicated`, `encoded_bytes`, `bytes_saved`, `batch_duration_ms`
- **Tracing**: `duplicate_warning.worker.batch` span

## Testing

```bash
npx jest --config jest.backend.config.js --testMatch '**/workers/src/handlers/duplicate_warning/__tests__/*.test.ts'
```
