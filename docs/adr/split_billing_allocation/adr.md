# ADR: Split Billing Allocation with Scheduled Retries

## Status

Accepted

## Context

Users need to split subscription costs among multiple payers, but there is no
mechanism to:

- Allocate a bill across N payers with configurable percentages or fixed amounts.
- Retry failed allocations on a schedule (exponential backoff with jitter).
- Track allocation status per payer and surface failures for remediation.

The mobile and web surfaces both need an allocation screen/adapter that
delegates to a shared allocation engine with retry scheduling.

## Decision

Introduce split billing allocation with scheduled retries:

1. **Allocation engine** — computes per-payer shares from a total amount,
   supporting percentage-based and fixed-amount splits with remainder handling.
2. **Scheduled retries** — failed allocations enter a retry schedule with
   exponential backoff, jitter, and a max attempt cap.
3. **Mobile screen** — `apps/mobile/src/screens/split_billing_allocation/` —
   immutable state machine for building and submitting allocations.
4. **Web entrypoint** — `apps/web/app/split_billing_allocation.ts` — UI state
   machine backed by the allocation engine.
5. **Observability** — every allocation, retry, and failure emits structured
   logs and metrics.

## Consequences

### Positive

- Users can split bills flexibly with automatic recovery from transient
  failures.
- Retry policy is centralized and testable.
- Mobile and web share the same allocation logic.

### Negative

- Adds retry scheduling complexity to the allocation path.
- Partial allocations (some payers succeed, others fail) require reconciliation.

## Links

- `apps/mobile/src/screens/split_billing_allocation/` — mobile screen
- `apps/web/app/split_billing_allocation.ts` — web entrypoint
