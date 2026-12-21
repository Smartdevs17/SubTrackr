# Included Allotment

Trait-based adapter for plan-included usage allotments.

## Trait

`IncludedAllotmentTrait` is the boundary:

- `getAllotment(subscriptionId, meter)` returns the current allotment or `null`.
- `consume({ subscriptionId, meter, units })` records usage and returns the
  updated allotment.

## Adapter

`InMemoryIncludedAllotmentAdapter` implements the trait for tests/local wiring.
It enforces validation, emits observability hooks (`included_allotment.*`), and
rejects consumption that would exceed the remaining units.

## HTTP route

`backend/src/routes/included_allotment.ts` binds the trait to HTTP endpoints:

- `GET /subscriptions/:subscriptionId/allotments/:meter`
- `POST /subscriptions/:subscriptionId/allotments/:meter/consume`
