# Payment retry strategies

Durable payment-retry records and deterministic strategy dispatch.

## Design

- `index.ts` owns `PaymentRetryRecord`, `PaymentRetryAttempt`,
  `PaymentRetryOutcome`, the `RetryStrategy` trait and the strategy catalogue:
  - `exponential-backoff` for `network`, `provider_unavailable`, `rate_limited`
    (capped at 1h with deterministic jitter),
  - `authentication-step-up` for 3DS/owner action (15m → 1d, two attempts),
  - `card-dunning` for soft declines and insufficient funds (1d → 7d, four
    attempts; hard declines and expired cards terminate immediately),
  - `suppressed` for `fraud` and `invalid_request` (never retry),
  - `immediate` as the terminal fallback for unknown classes.
- `mergePaymentRetryRecords` enforces monotonic attempts, preserves a terminal
  status and rejects idempotency-key changes.
- `backend/src/routes/payment_retry.ts` parses HTTP input, checks idempotency,
  dispatches to a strategy, persists the outcome and emits logs, metrics and
  trace spans (`payment_retry.*`). Dispatch failures return typed error codes
  with a `retryable` hint.

## Tests

```bash
npx jest --config jest.backend.config.js --runTestsByPath \
  backend/prisma/payment_retry/__tests__/paymentRetry.test.ts \
  backend/src/routes/__tests__/paymentRetry.test.ts
```
