# ADR: Add-on Seat with Operator Override

## Status

Accepted

## Context

SubTrackr subscriptions are sold per-seat. Some tenants need additional seats
beyond their plan's included allowance, and operators (support/administrative
staff) need the ability to override seat limits in exceptional cases (e.g.
billing disputes, temporary overflow, enterprise negotiations).

There is currently no mechanism to:
- Add add-on seats to an existing subscription
- Record an operator override with justification and audit trail
- Distinguish add-on seats from plan-included seats in entitlement checks

## Decision

Introduce an `add_on_seat` domain concept under `packages/subscriptions/` that
models add-on seats separately from base plan seats, with an operator override
mechanism that:

1. Allows adding N add-on seats to a subscription, each with a monthly price.
2. Allows an operator to override the effective seat cap for a subscription,
   recording the operator ID, reason, and timestamp for audit.
3. Computes the effective seat limit as: plan seats + add-on seats + override
   adjustment (when an override is active).
4. Emits structured logs for every override and add-on change.

## Consequences

### Positive

- Tenants can purchase additional seats without changing their base plan.
- Operators can resolve seat-cap issues immediately with a full audit trail.
- Add-on seats are tracked separately, making billing and reporting straightforward.

### Negative

- Adds complexity to the entitlement-check path (must consider override state).
- Operator override could be abused; requires audit logging and periodic review.

## Implementation

- `packages/subscriptions/add_on_seat.ts` — domain logic (AddOnSeatManager).
- `docs/adr/add_on_seat/adr.md` — this document.
