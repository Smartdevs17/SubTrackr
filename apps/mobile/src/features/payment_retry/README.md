# Mobile Payment Retry Write Coalescer

`apps/mobile/src/features/payment_retry` shrinks payment retry network payloads and coalesces rapid state updates on the client before flushing to the backend.

## Why

Repeated retry taps or multi-subscription recovery bursts previously emitted one full JSON write per state transition. `PaymentRetryWriteCoalescer` bounds memory, coalesces updates by `(subscriptionId, invoiceId)`, and encodes a compact wire DTO (`CompactPaymentRetryWrite`) to cut round-trips and payload bytes.

## Key Guarantees

- **Coalescing**: Updates for the same `(subscriptionId, invoiceId)` merge monotonically (`attempt`, terminal status priority, `updatedAtMs`) while preserving the original `idempotencyKey`.
- **Bounded Queue**: Enforces `maxPendingWrites` (default `100`) and flushes immediately when `maxBatchSize` (default `25`) is reached. Overflow throws `PaymentRetryQueueFullError`.
- **Failure Recovery**: Failed flushes re-queue entries without clobbering newer concurrent updates up to `maxFlushRetries` (default `3`), then invoke `onDrop`.
- **Observability**: Emits structured logs (`payment_retry.mobile.flushed`, `payment_retry.mobile.flush_failed`, `payment_retry.mobile.queue_full`), metrics (`enqueued`, `coalesced`, `flushed`, `batches_sent`, `flush_latency_ms`, `batch_bytes`), and optional trace spans (`payment_retry.mobile.flush`).

## Testing

```bash
npx jest --config jest.backend.config.js --testMatch '**/apps/mobile/src/features/payment_retry/__tests__/*.test.ts'
```
