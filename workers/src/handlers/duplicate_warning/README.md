# Batch Duplicate Warning Handler

`workers/src/handlers/duplicate_warning/` and `ml-service/app/duplicate_warning.ts`
implement batched duplicate-warning detection with schema-aware encoding
(issue #2478).

## Why schema-aware encoding

Evaluating duplicate warnings one record at a time with raw JSON payloads
repeats field names on every item, misses normalization differences (casing,
whitespace), and incurs O(N²) pairwise comparison or per-item round-trips.

`ml-service/app/duplicate_warning.ts` addresses this by:

1. **Schema validation & normalization** — normalizes string casing/whitespace,
   rounds numeric fields to configured precision, and validates enum values
   against `DuplicateWarningSchema` (`DEFAULT_SUBSCRIPTION_WARNING_SCHEMA` by default).
2. **Columnar + dictionary encoding** — `encodeBatchWithSchema` emits field
   names once in the batch header, interns repeated key/enum strings into a
   per-batch dictionary, and stores compact positional rows with a canonical
   24-hex-char SHA-256 key fingerprint.
3. **O(N) hash-bucketed evaluation** — `evaluateDuplicateWarningBatch` detects
   both intra-batch duplicates and matches against `existingFingerprints` /
   `existingRecords` in linear time.

## Worker batching & bounded execution

`createDuplicateWarningBatchHandler` in `workers/src/handlers/duplicate_warning/index.ts`
wraps the encoder and evaluator for worker workloads:

- **Bounded chunking**: `processBatch(records)` splits large inputs into chunks
  of `maxBatchSize` (default `250`) while carrying seen fingerprints across
  chunks so cross-chunk duplicates are still detected.
- **Queue buffering**: `enqueue(record)` buffers up to `maxQueueSize` (default
  `5000`), auto-flushing at `maxBatchSize`; `flush()` drains remaining items.
- **Invalid record isolation**: `onInvalidRecord: 'skip'` (default) isolates
  malformed records and records metrics/warnings without failing the rest of the
  batch; `'throw'` enforces strict mode.
- **Observability**: emits structured `logger` entries, `metrics` counters and
  histograms (`batches_processed`, `records_processed`, `warnings_emitted`,
  `invalid_records`, `failures`, `batch_duration_ms`, `bytes_saved`), and
  per-chunk `onTrace` spans.

## Testing

```bash
npx jest --config jest.backend.config.js --testMatch '**/ml-service/app/__tests__/duplicate_warning.test.ts'
npx jest --testMatch '**/workers/src/handlers/duplicate_warning/__tests__/duplicate_warning.test.ts'
```
