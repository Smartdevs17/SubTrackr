# Payment Retry (backend service surface)

This module documents and enforces SubTrackr's payment retry policy at the
service layer (used by workers/integrations). It complements, not replaces:

- **Transport retry** (`backend/services/shared/httpRetry.ts`) — short,
  idempotent HTTP retries for transient 429/5xx/lock-timeout responses.
- **Dunning** (`backend/services/billing/dunningService.ts`) — plan/stage-aware
  recovery over hours/days with customer communications.

## When to use which

| Layer | Use for | Window | Idempotency |
|---|---|---|---|
| `shared/httpRetry` | gateway HTTP call failed transiently | ms–seconds | required (Stripe/Paddle keys) |
| `payment_retry` (this) | deciding whether/how to re-attempt a charge job | minutes–days | required (`idempotencyKey` per charge) |
| `billing/dunningService` | plan-level escalation & comms | hours–days | N/A (schedules) |

## Policy

See [ADR 0002](../../../../docs/adr/0002-payment-retry-policy.md).

Defaults (`DEFAULT_PAYMENT_RETRY_POLICIES`):

- `transient_network` / `processor_unavailable` / `insufficient_funds`: retryable,
  exponential backoff with jitter (prevents thundering herd).
- `card_declined`: retryable, exponential, few attempts.
- `auth_required`: retryable, short linear window (customer may be in-session).
- `expired_card` / `hard_decline`: terminal — no blind retry; route to dunning.
- `unknown`: conservative limited retry.

## Usage

```ts
import { decideRetry, normalizeFailureReason } from './index';
import { processPaymentRetryJob } from './worker';

const decision = decideRetry({ attempt: 1, reason: normalizeFailureReason(err.code) });
if (decision.retryable && decision.nextDelayMs) enqueue(job, decision.nextDelayMs);
```

## Observability

`processPaymentRetryJob` logs `payment_retry.succeeded|scheduled|terminal` with
`jobId, subscriptionId, attempt, reason, nextDelayMs, terminal`. Wire these to
your metrics pipeline (count by reason/outcome).

## Tests

`paymentRetry.test.ts` covers classification, backoff bounds/jitter, terminal
cases, max-attempt exhaustion, and worker scheduling/terminal behavior.

Run (no full repo install required beyond node_modules present here):

```bash
npx jest --config jest.backend.config.js --testPathPattern=backend/src/services/payment_retry/__tests__/paymentRetry.test.ts --runInBand
```
