# ADR: Savings Target with Jurisdictional Routing

## Status

Accepted

## Context

Users need to set savings targets tied to subscription budgets, but there is no
mechanism to:

- Define a target amount, currency, and deadline per user.
- Route target creation through jurisdiction-specific validation (e.g. GDPR
  data residency, regional financial caps, tax-advantaged account limits).
- Observe acceptance/rejection with structured logs and metrics.

The backend already exposes `POST /savings-targets` with audience/origin claim
validation, and a worker job consumes those requests. What is missing is the
jurisdictional routing layer plus the mobile screen surface.

## Decision

Introduce jurisdictional routing for savings targets:

1. **Domain model** — `SavingsTarget` with `targetId`, `userId`, `amountCents`,
   `currency`, `deadline`, and `jurisdiction`.
2. **Jurisdiction resolution** — derived from the user's billing address /
   origin header; maps to a region code (`US`, `EU`, `GB`, `CA`, `AU`, etc.).
3. **Jurisdictional rules** — per-region caps, currency allowlists, and
   deadline constraints enforced before persistence.
4. **Mobile screen** — `apps/mobile/src/screens/savings_target.ts` adapts the
   backend route into an immutable screen state machine with form mapping and
   display utilities.
5. **Observability** — every accepted/rejected target emits structured logs and
   metrics tagged with jurisdiction.

## Consequences

### Positive

- Users can set savings targets with region-appropriate limits.
- Jurisdictional rules are centralized and testable.
- Mobile screen reuses the backend validation boundary without duplicating
  logic.

### Negative

- Adds a jurisdiction resolution step before target creation.
- Region-specific caps may reject targets that would otherwise be accepted.

## Links

- `backend/src/routes/savings_target/` — route validation and claims
- `workers/src/jobs/savings_target.ts` — worker job consumer
- `apps/mobile/src/screens/savings_target.ts` — mobile screen adapter
