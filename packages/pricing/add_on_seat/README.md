# add_on_seat

Resumable, checkpointed add-on seat pricing and provisioning (issue #2412).

## Overview

Adding seats to an active subscription executes six ordered steps:

1. `validate_quote` — validates the prorated integer-cents quote.
2. `reserve_seats` — reserves seat capacity.
3. `authorize_billing` — authorizes the prorated charge.
4. `provision_seats` — provisions seats one-by-one, persisting after every seat.
5. `activate_entitlements` — activates the updated seat entitlement version.
6. `finalize` — marks the operation complete.

## Key Capabilities

- **Resumable progress**: `AddOnSeatProvisioner.resume(operationId)` reloads the
  persisted `AddOnSeatCheckpoint`, skips completed steps, and resumes
  `provision_seats` from the next unprovisioned seat index without duplicating
  already-provisioned seats.
- **Idempotency & optimistic concurrency**: Repeated `start()` calls with the
  same `idempotencyKey` return or resume the existing operation. `save()` checks
  `checkpointVersion` and throws `AddOnSeatError('CONFLICT', ...)` on stale
  writes.
- **Pause & cancel**: Operations can be paused (`pause()`) and later resumed, or
  cancelled (`cancel()`) with optional reservation cleanup via
  `handlers.releaseReservation`.
- **Serialization**: `serializeCheckpoint` and `deserializeCheckpoint` validate
  schema version and required invariants on load.
- **Observability**: Optional `log`, `metric`, and `trace` hooks emit structured
  events, counters, and spans for every lifecycle transition, step execution,
  and rejection.

## Usage

```ts
import { AddOnSeatProvisioner, getAddOnSeatProgress } from './index';

const provisioner = new AddOnSeatProvisioner({
  handlers: {
    provisionSeat: async ({ seatIndex }) => ({ seatId: `seat_${seatIndex + 1}` }),
  },
});

const result = await provisioner.start({
  subscriptionId: 'sub_123',
  tenantId: 'ten_456',
  idempotencyKey: 'idem_789',
  seatCount: 5,
  unitPriceCents: 1500,
  currency: 'USD',
  prorationFactor: 0.5,
});

console.log(getAddOnSeatProgress(result));
```

## Architecture Decision Record

See [docs/adr/add_on_seat.ts](../../../docs/adr/add_on_seat.ts).

## Tests

```bash
npx jest --config jest.backend.config.js --runTestsByPath \
  packages/pricing/add_on_seat/__tests__/add_on_seat.test.ts
```
