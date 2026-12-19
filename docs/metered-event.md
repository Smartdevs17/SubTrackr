# Metered Event

Documents the metered-usage event contract used for usage-based billing.

## Scope

- `packages/subscriptions/metered_event` — validation, in-memory ledger, aggregate cache.
- `backend/src/routes/metered_event.ts` — HTTP surface for recording and querying events.

## Event contract

Required fields:

| Field | Type | Notes |
|---|---|---|
| `id` | string | Caller-supplied idempotency key. Duplicates are rejected. |
| `subscriptionId` | string | Owning subscription. |
| `meter` | string | Meter name, e.g. `api_calls`. |
| `quantity` | number | Positive finite number. |
| `occurredAt` | ISO-8601 string | Event time (UTC normalized). |

Optional: `source` (`api` | `import` | `system`, default `api`), `metadata` (flat scalar map).

## Routes

```http
POST /metered-events
GET  /subscriptions/:subscriptionId/metered-events?meter=&from=&to=
GET  /subscriptions/:subscriptionId/metered-events/aggregate?meter=&from=&to=
```

`POST /metered-events` returns `201` with the recorded event. Invalid payloads return `400 INVALID_EVENT`; duplicate ids return `409 DUPLICATE_EVENT`.

## Turbo cache

`MeteredEventLedger.aggregate()` memoizes per `(subscriptionId,meter,from,to)` window. Cache entries are invalidated on every write and evicted FIFO when `cacheMaxEntries` is exceeded. Metrics:

- `metered_event.recorded_total{meter,source}`
- `metered_event.duplicate_total{meter}`
- `metered_event.cache_hit_total{meter}`
- `metered_event.cache_miss_total{meter}`

## Validation

Run the focused tests (no install required beyond repo dev deps in a full env; this change also passes static TS checks):

```bash
npx jest --config jest.backend.config.js --testMatch "**/packages/subscriptions/metered_event/__tests__/**/*.test.ts" --runInBand
npx jest --config jest.backend.config.js --testMatch "**/backend/src/routes/__tests__/metered_event.test.ts" --runInBand
```
