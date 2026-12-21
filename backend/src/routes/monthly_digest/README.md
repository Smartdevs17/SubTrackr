# Monthly digest routes — operator override (issue #2413)

The monthly-digest HTTP surface plans a subscriber's monthly digest and lets an
authorised operator override it (force-send, skip, reschedule or cancel) with a
recorded reason and an append-only audit trail. Domain rules live in
`packages/categorization/monthly_digest.ts`; this layer only parses the request,
authorises the operator and persists the result through an injected store.

## Request contract

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/monthly-digest` | Plan a digest for a `userId` and `period`. |
| `GET` | `/monthly-digest/:userId/:period` | Read the current digest. |
| `POST` | `/monthly-digest/:userId/:period/override` | Apply an operator override. |

### Plan

```http
POST /monthly-digest
Content-Type: application/json

{
  "userId": "user-1",
  "period": "2026-11",
  "scheduledFor": "2026-11-01T08:00:00.000Z",
  "entries": [
    { "subscriptionId": "sub-1", "name": "Streaming", "amountMinor": 1299,
      "currency": "USD", "renewedAt": "2026-11-02T00:00:00.000Z" }
  ]
}
```

An empty or zero-value digest is materialised as `status: "skipped"`.

### Operator override

```http
POST /monthly-digest/user-1/2026-11/override
Content-Type: application/json

{ "operatorId": "op-7", "action": "send_now", "reason": "support follow-up" }
```

| Action | Effect |
| --- | --- |
| `send_now` | Sets `scheduledFor` to now, bypassing the schedule. |
| `skip` | Marks the digest `skipped`. |
| `reschedule` | Requires `rescheduleTo` (after `appliedAt`); moves the send. |
| `cancel` | Marks the digest `cancelled`. |

## Guardrails

An override may bypass the schedule and the `not_due` gate, but never:

- a terminal digest (`sent` / `cancelled`) — `409 ALREADY_FINAL`;
- an empty or zero-value digest — `409 EMPTY_DIGEST`;
- an unidentified operator or a missing reason — `400`;
- an unauthorised operator — `403 FORBIDDEN`.

Operator identity and authorisation are injected via `authorizeOperator`, so the
route stays decoupled from any concrete identity provider.

## Response and errors

Success responses use `{ data, meta: { at } }`. Errors use
`{ error: { code, message } }` with codes such as `INVALID_PERIOD`,
`INVALID_ENTRY`, `INVALID_OVERRIDE`, `INVALID_RESCHEDULE`, `EMPTY_DIGEST`,
`ALREADY_FINAL`, `NOT_FOUND` and `FORBIDDEN`. `logger` records accepted and
rejected requests; the injected `observability` hook emits `monthly_digest.*`
logs/metrics with a masked user id.

## Tests

```bash
npx jest --config jest.backend.config.js \
  --testMatch '**/backend/src/routes/monthly_digest/**/*.test.ts' --runInBand
npx jest --config jest.backend.config.js \
  --testMatch '**/packages/categorization/monthly_digest/**/*.test.ts' --runInBand
```
