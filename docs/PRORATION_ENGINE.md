# Subscription Proration Engine with Mid-Cycle Changes

This document specifies the design, mathematical model, backend service architecture, and smart contract integration for SubTrackr's mid-cycle proration engine.

## Overview

When subscribers change plans or billing intervals mid-cycle, the proration engine calculates exact prorated charges for plan upgrades or prorated credits for plan downgrades, ensuring fair and transparent billing.

The backend validates plan identity, non-negative finite prices, and ordered
cycle dates before calculating. An effective date outside the current cycle is
clamped to the nearest cycle boundary, so previews cannot accidentally charge
or credit time outside the subscription period. Invalid input returns a
validation error rather than producing a misleading amount.

---

## Proration Principles & Formula

1. **Unused Value of Current Plan**:
   $$\text{Unused Value} = \text{Old Price} \times \frac{\text{Remaining Seconds}}{\text{Total Period Seconds}}$$

2. **Prorated Value of New Plan**:
   $$\text{Prorated Value} = \text{New Price} \times \frac{\text{Remaining Seconds}}{\text{Total Period Seconds}}$$

3. **Net Proration Adjustment**:
   $$\text{Net Adjustment} = \text{Prorated Value} - \text{Unused Value}$$
   - If $\text{Net Adjustment} > 0$: Prorated charge (Upgrade).
   - If $\text{Net Adjustment} < 0$: Prorated credit memo (Downgrade).

---

## Architecture & Components

### 1. Backend Proration Billing Module (`backend/services/billing/proration.ts`)

- **Class `ProrationEngine`**:
  - `calculateMidCycleProration(request)`: Main calculation engine handling mid-cycle changes with exact second precision.
  - `generateCreditMemo(subscriptionId, amount, reason)`: Generates credit memos for unused balances.
  - `applyCreditBalance(chargeAmount, creditMemo)`: Deducts credit balance from future charges.
  - `calculateNetProration(subscription, changes)`: Aggregates net proration across multiple sequential mid-cycle modifications.

### 2. Soroban Smart Contract (`contracts/subscription/src/proration.rs` & `lib.rs`)

- **Functions**:
  - `calculate_proration`: On-chain proration calculation.
  - `preview_proration`: On-chain preview before confirming changes.
  - `change_plan`: Executes mid-cycle plan changes on-chain, applies credit memos or processes upgrade charges, and updates subscriber index.

---

## Code Example

```typescript
import { ProrationEngine } from './backend/services/billing/proration';

const result = ProrationEngine.calculateMidCycleProration({
  subscription: mySub,
  newPrice: 29.99,
  effectiveDate: 'immediate',
});

console.log(result.description);
// Output: Prorated charge of $12.50 for mid-cycle plan upgrade (15 days remaining)
```

## Exact day/hour precision (issue #2193)

`backend/services/billing/prorationEngine.ts` is the canonical calculator. Amounts are
derived from the exact number of milliseconds remaining in the billing period — no
rounding up to whole days — so a change made 36 hours before renewal is billed for
exactly 36 hours, not two days. `backend/billing/domain/ProrationService` delegates to
the same engine, so HTTP previews and internal calculations cannot drift.

Input additions to `ProrationCalculationRequest`:

| Field | Type | Meaning |
| --- | --- | --- |
| `precision` | `'day' \| 'hour'` | Granularity shown in the breakdown/explanation. Amounts always use exact timestamps. |

Result additions to `ProrationCalculationResult`:

| Field | Type | Meaning |
| --- | --- | --- |
| `cycleTotalHours` | `number` | Exact cycle length in hours, rounded to cents |
| `hoursUsed` / `hoursRemaining` | `number` | Exact elapsed/remaining hours |
| `daysUsedExact` / `daysRemainingExact` | `number` | Fractional days (no ceiling) |

Business rules:

1. `unusedCredit = oldPrice * remainingMs / cycleMs`.
2. `newCharge = min(newPrice, newPrice * remainingMs / newCycleMs)`, where `newCycleMs`
   is 7/30/365 days for weekly/monthly/yearly-and-annual plans. `ANNUAL` is mapped to
   365 days in both the backend engine and the frontend calculator.
3. `net = newCharge - unusedCredit`; negative values are credits. Tax is computed on
   the unrounded net and money is rounded once, to cents.
4. Effective dates outside the cycle are clamped to its boundaries.
5. `calculateNetProration(request, changes)` aggregates sequential plan changes without
   rounding intermediate results.

The HTTP layer is unchanged:

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/subscriptions/:id/proration/preview` | Preview an exact proration |
| `POST` | `/subscriptions/:id/proration/apply` | Store a preview record |
| `PATCH` | `/subscriptions/:id/proration/:recordId/confirm` | Apply a stored record |
| `DELETE` | `/subscriptions/:id/proration/:recordId` | Cancel a stored record |
| `GET` | `/subscriptions/:id/proration/history` | List records |
| `GET` | `/proration/analytics` | Aggregated analytics |

Tests: `backend/services/billing/__tests__/prorationEngine.test.ts` covers hour
precision, annual cycles, clamping, credits, aggregation and validation.

## Batch upgrade proration previews (issue #2472)

The version 1 batch preview contract is independent preview-only processing. It
does not create proration records, apply subscription changes, execute payments,
or issue credits. Each item is delegated to
`backend/services/billing/prorationEngine.ts` and retains the canonical exact-
timestamp calculation behaviour.

The shared browser-safe contract is
`src/types/upgradeProrationBatch.ts`. The backend service is
`backend/src/services/upgrade_prorate/batchPreviewService.ts`, and the web client
module is `apps/web/components/upgrade_prorate.ts`.

### Wire representation

Version 1 uses a fixed-position JSON row for each request:

```json
{
  "version": 1,
  "rows": [
    [
      "sub-1",
      "basic",
      "Basic",
      19.99,
      "monthly",
      "pro",
      "Pro",
      39.99,
      "monthly",
      "2026-09-01T00:00:00.000Z",
      "2026-10-01T00:00:00.000Z",
      "2026-09-15T12:30:00.000Z",
      null,
      "hour",
      { "includeTax": true, "defaultTaxRate": 8.25, "currency": "USD" }
    ]
  ]
}
```

The fixed field order is:

1. `subscriptionId`
2. `currentPlanId`
3. `currentPlanName`
4. `currentPrice`
5. `currentCycle`
6. `newPlanId`
7. `newPlanName`
8. `newPrice`
9. `newCycle`
10. `cycleStartDate`
11. `cycleEndDate`
12. `effectiveDate`
13. `mode`
14. `precision`
15. `config`

`subscriptionId`, `effectiveDate`, `mode`, `precision`, and `config` are optional
and use JSON `null` in the tuple. Required string fields must be non-empty,
prices must be finite and non-negative, cycles and modes must be supported, dates
must be valid and cycle end must be after cycle start, and nested `config` fields
must use their declared types. Unknown fields and unsupported schema versions are
rejected. Every batch item is validated before any canonical calculation; a
single invalid item rejects the complete batch.

Batch configuration intentionally accepts only `includeTax`, `defaultTaxRate`,
and `currency`, the fields consumed by the canonical exact calculator. Fields
such as `policy`, `minProratedAmount`, `refundGracePeriodDays`, and `allowCredits`
are rejected rather than appearing to change the preview when the engine does not
apply them. The batch-only `defaultTaxRate` range is 0–100 percent; this keeps
the bounded monetary inputs safe through tax calculation and cents rounding.
It is a validation limit on this new batch contract only: the canonical
calculator and existing single-preview interfaces are unchanged.

### Limits and compatibility

- Maximum batch size: 50 items.
- Maximum encoded request: 256 KiB.
- Maximum plan names: 128 characters.
- Maximum plan and subscription identifiers: 128 characters.
- Maximum date strings: 64 characters.
- Maximum currency code: 12 characters.
- Maximum input price: `Number.MAX_SAFE_INTEGER / 200`, which keeps the
  canonical cents rounding within the safe integer range even at 100% tax.
- Maximum response data: 256 KiB, measured before transport compression.
- Maximum response envelope accepted by the web decoder: 260 KiB, leaving up
  to 4 KiB for the standard API envelope and metadata.

The version field is intentionally numeric and starts at 1. Breaking tuple layout
changes require a new version. Unknown fields are rejected rather than ignored.
Ordinary standard JSON responses remain unchanged.

### Observability

The batch service exposes an injectable metrics hook for low-cardinality
counters and duration under `subtrackr.upgradeProration.batch`; it defaults to
no-op metrics until an integration supplies the application's metrics adapter.
The existing logger records rejection/processing outcomes with only error code,
batch size, and encoded byte count. Subscription IDs and encoded payloads are
not logged or used as metric labels. No mounted route currently wires a metrics
adapter.

### Performance status

The experimental fixed-position representation reduced request payloads, but
transport and CPU behavior must be measured with the real HTTP client. Existing
response compression middleware is unrelated to the JSON tuple representation and
does not establish a production network benefit.

For the heterogeneous corrected prototype, at 50 items the ordinary batch request
was 18,899 bytes and the tuple v1 request was 9,828 bytes. Combined request and
response data was 102,450 bytes for ordinary JSON and 93,379 bytes for tuple v1.
With response/request gzip, the experimental combined values were 12,393 bytes and
12,065 bytes respectively; Brotli values were 12,635 bytes and 12,428 bytes.
These are in-process measurements, not HTTP or network latency guarantees.

The actual backend service benchmark, reproducible with
`corepack pnpm@11.17.0 exec tsx backend/benchmark/upgradeProrationBatchBenchmark.ts`,
ran on Node 24.22.3 with 100 warm-ups and 400 alternating end-to-end samples per
format. Both paths perform client validation, JSON encoding, server-side
structural validation, canonical calculation, finite-result checks, response
size checks, standard response-envelope generation, and response JSON
serialization. The tuple path additionally runs the production decoder and
default no-op metrics hooks. Correctness was checked against direct canonical
calculations before timing.

| Items | Request bytes: ordinary / tuple | Combined request + response bytes: ordinary / tuple | Ordinary p50/p95/p99 ms | Tuple p50/p95/p99 ms |
|---:|---:|---:|---:|---:|
| 1 | 409 / 237 | 2,340 / 2,168 | 0.0531 / 0.1181 / 0.2468 | 0.0561 / 0.1198 / 0.1637 |
| 10 | 3,762 / 1,965 | 20,568 / 18,771 | 0.3777 / 0.5998 / 0.6825 | 0.3725 / 0.5739 / 0.6960 |
| 25 | 9,471 / 4,939 | 51,464 / 46,932 | 0.9042 / 1.2547 / 1.8343 | 0.8944 / 1.2773 / 1.6594 |
| 50 | 18,899 / 9,828 | 102,564 / 93,493 | 1.8376 / 2.9047 / 3.4337 | 1.7930 / 2.5468 / 3.2145 |

These are in-process measurements, not HTTP throughput or network latency
guarantees. Tuple v1 reduces request bytes, while processing latency is not
consistently lower than ordinary batch JSON.

### Integration status

The existing `prorationRouter` implementation is not mounted by
`createApiServer`. Mounting a batch endpoint requires authentication,
subscription ownership verification, and a confirmed existing route policy.
Without those guarantees, the implementation provides only production modules
and tests rather than a live API route or web consumer.
