# Prisma Payment Retry Coalesced Persistence

`backend/prisma/payment_retry.ts` decodes `CompactPaymentRetryWrite` (or full `PaymentRetryWriteIntent`) batches, coalesces duplicate `(subscriptionId, invoiceId)` entries, and persists them inside bounded Prisma `$transaction` chunks.

## Protections

- **Monotonic State Guard**: `shouldSupersedeRetryRecord` prevents out-of-order or stale retry writes from regressing a higher `attempt` or overwriting a `succeeded`/`terminal` outcome.
- **Idempotency Preservation**: `mergePaymentRetryRecords` retains the existing `idempotencyKey` and backfills `amountCents`/`currency` if omitted on compact updates.
- **Chunked Transactions**: `persistCoalescedPaymentRetries` splits large batches by `chunkSize` (default `50`) to bound lock duration and parameter counts.
- **Observability**: Logs `payment_retry.prisma.batch_persisted` and `payment_retry.prisma.batch_failed`, and emits `received`, `coalesced_saved`, `persisted`, `skipped_stale`, and `batch_duration_ms` metrics.

## Testing

```bash
npx jest --config jest.backend.config.js --testMatch '**/backend/prisma/__tests__/paymentRetry.test.ts'
```
