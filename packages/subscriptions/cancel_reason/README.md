# Debounced cancel-reason stream (issue #2466)

The cancel flow used to write a cancel reason on every keystroke or reason toggle. On
the hot path that meant one write and one downstream event per edit, which drove tail
latency. This module collapses those edits into one emission per subscription and user,
then publishes it as a typed event on the pub-sub stream.

## Layout

- `packages/subscriptions/cancel_reason/index.ts`: the debouncer logic and types. It
  has no framework dependencies and does no I/O.
- `backend/src/services/cancel_reason.ts`: connects the debouncer to the domain event
  bus (`backend/src/events/bus.ts`) and flushes when `subscription.cancelled` arrives.
- Reason validation reuses the cancel-flow schema `validateCancelReasonPayload` from
  `apps/mobile/src/screens/cancel_reason`, which the web adapter also uses. Only known
  reason codes are accepted, and the comment is trimmed and capped at 280 characters.
  A bare code string such as `'too_expensive'` is also accepted.

## Behaviour

| Trigger | Result |
| --- | --- |
| Edits with less than `waitMs` (750 ms) between them | Merged. The last value is kept and the timer restarts |
| `waitMs` passes with no new edit | Emits with cause `quiet` |
| Edits keep arriving for `maxWaitMs` (5 s) | Emits with cause `max_wait` |
| `terminal: true` / `service.confirm()` | Emits right away with cause `terminal` |
| `subscription.cancelled` on the bus | Flushes every pending key for that subscription (`terminal`) |
| `flush()` / `flushAll()` / `dispose()` | Emits right away (`manual` / `flush_all` / `dispose`) |
| `maxPendingKeys` (10 000) reached | Flushes the oldest key first (`backpressure`) |

Emitted event (its envelope matches `DomainEvent`):

```ts
{
  id: 'cancel_reason:<subscriptionId>:<userId>:<sequence>', // stays the same across retries
  type: 'subscription.cancel_reason.updated',
  occurredAt, aggregateId: subscriptionId,
  payload: { subscriptionId, userId, sequence, reason, coalescedCount, firstReceivedAt, cause, attempt },
}
```

## Failure modes

- **Publish failure** (a thrown error or a rejected promise): the error is counted and
  logged, and the debouncer keeps the latest value. It retries after `retryDelayMs`,
  up to `maxRetries` (3) times. If a newer edit arrives while the failed publish is in
  flight, the newer edit replaces the failed one. Once retries are used up, the value is
  dropped and counted in `dropped_exhausted`. Failures never block later updates.
- **Stale updates**: each key remembers the highest `sequence` it accepted. The record
  is an LRU bounded by `maxTrackedKeys` and survives a flush. An update with an equal or
  lower sequence is dropped and counted in `dropped_stale`.
- **Invalid input**: throws `CancelReasonDebounceError` with code `INVALID_UPDATE`
  (ids or sequence) or `INVALID_REASON` (schema). `details.codecCode` holds the codec
  error code. Bad config throws `INVALID_CONFIG`, and calls after `dispose()` throw
  `DISPOSED`.
- **Strict bus**: the bus vocabulary is closed, so the service needs either a `publish`
  sink or a bus created with `strict: false`. Without one it throws `INVALID_CONFIG`.

## Observability

Metrics, logger and tracer are all injected, and each defaults to a no-op.

- Counters (`metrics.increment`): `cancel_reason.debounce.received`, `.coalesced`,
  `.emitted`, `.dropped_stale`, `.rejected`, `.publish_failures`, `.dropped_exhausted`.
- Gauge (`metrics.gauge`): `cancel_reason.debounce.pending_keys`.
- Logs: `cancel_reason.emitted` (debug), `cancel_reason.stale_update_dropped`,
  `cancel_reason.backpressure_flush`, `cancel_reason.update_rejected` (warn),
  `cancel_reason.publish_failed`, `cancel_reason.publish_dropped` (error).
- Traces: `tracer.onFlush({ key, cause, coalescedCount, attempt, durationMs, status })`.
- `debouncer.stats()` returns a snapshot of the counters.

## Usage

```ts
import { createCancelReasonStreamService } from 'backend/src/services/cancel_reason';

const service = createCancelReasonStreamService({ bus, publish: stream.send, metrics, logger });
service.recordEdit({ subscriptionId, userId, sequence: 4, reason: { reason: 'other', comment } });
service.confirm({ subscriptionId, userId, sequence: 5, reason: 'too_expensive' });
await service.dispose(); // on shutdown
```

For deterministic tests, inject `scheduler` (`setTimeout`/`clearTimeout`) and `clock`,
or use jest fake timers with the default system scheduler.
