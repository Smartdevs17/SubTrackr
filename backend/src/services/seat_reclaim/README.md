# Seat Reclaim

Typed-boundary service for reclaiming inactive or expired seats.

## Boundary

Consumers depend on `SeatReclaimBoundary`:

- `evaluate(candidate, now?)` — pure, auditable reclaim decision.
- `reclaim(seatId, reason?)` — reclaims a single eligible seat.
- `reclaimInactive(subscriptionId)` — batch reclaim for a subscription.

The default implementation is `createSeatReclaimService(...)` backed by a
`SeatReclaimStore` (an in-memory store is provided for tests).

## Observability

The service emits structured logs and metrics:

- `seat_reclaim.evaluate_total` / `seat_reclaim.evaluated`
- `seat_reclaim.reclaimed_total` / `seat_reclaim.reclaimed`
- `seat_reclaim.skipped_total` / `seat_reclaim.skipped`
- `seat_reclaim.not_found_total` / `seat_reclaim.not_found`
- `seat_reclaim.batch_total` / `seat_reclaim.batch_completed`

## Policy

`DEFAULT_SEAT_RECLAIM_POLICY` reclaims expired seats and active seats inactive
for more than 30 days. Policy is validated at the boundary.
