# 0002: Payment Retry Policy

- Status: Accepted
- Date: 2026-12-18
- Deciders: SubTrackr maintainers

## Context

Subscription renewals fail for mixed reasons: transient gateway/network errors,
soft card declines, and hard declines (expired card, stolen, auth required).
Retrying everything aggressively increases processor noise and duplicate-charge
risk; retrying too little loses recoverable revenue.

SubTrackr already has two layers:

- **Gateway HTTP retry** (`backend/services/shared/httpRetry.ts`) for transient
  transport failures, bounded and idempotency-aware.
- **Dunning / recovery scheduling** (`backend/services/billing/dunningService.ts`)
  for business-level retry decisions over hours/days.

This ADR documents the boundary and the default policy for the payment-retry
service surface used by workers and integrations.

## Decision

1. **Classify before retrying.** Failures map to a typed reason
   (`transient_network`, `processor_unavailable`, `insufficient_funds`,
   `card_declined`, `expired_card`, `auth_required`, `hard_decline`,
   `unknown`). Only retryable classes enter the schedule.
2. **Bound retries.** Each class has a max attempt count and a capped backoff.
   Jitter is required for bursty classes (`transient_network`,
   `processor_unavailable`, `insufficient_funds`) to avoid thundering herds.
3. **Idempotency is mandatory.** Every charge retry carries the original
   idempotency key; transport retries never create a second charge.
4. **Hard declines stop.** `expired_card`/`hard_decline`/`auth_required` move to
   customer action (dunning) rather than blind retries.
5. **Observability.** Every decision emits a structured log with attempt, reason,
   nextDelayMs, and terminal state. Metrics count attempts/outcomes.

## Consequences

- Recoverable failures get automatic recovery without duplicate charges.
- Hard declines surface quickly for customer remediation.
- Policy changes are centralized and testable.

## Alternatives considered

- Retry every failure identically: rejected because hard declines and missing
  authorization require customer action instead of more charge attempts.
- Rely only on transport HTTP retries: rejected because minutes-to-days recovery
  scheduling is a business decision and needs an explicit, testable policy.
- Configure each integration separately: rejected because inconsistent backoff
  and idempotency rules increase duplicate-charge risk.

## Links

- `backend/src/services/payment_retry/` (policy module)
- `backend/services/shared/httpRetry.ts` (transport retry)
- `backend/services/billing/dunningService.ts` (dunning schedules)
- `docs/DUNNING_RETRY_STRATEGIES.md`
- `docs/PAYMENT_HTTP_RETRY.md`
