# Architecture Decision Records (ADRs)

This directory records the architecture and engineering decisions that shape SubTrackr.
Each decision lives in its own numbered Markdown file, for example
[`0001-record-architecture-decisions.md`](0001-record-architecture-decisions.md).

## Index

| ADR | Title | Status | Date |
| --- | --- | --- | --- |
| [0001](0001-record-architecture-decisions.md) | Record Architecture Decisions | Accepted | 2026-11-23 |
| [0002](0002-payment-retry-policy.md) | Payment Retry Policy | Accepted | 2026-12-18 |
| [0003](0003-sms-reminder-operator-override.md) | SMS Reminders with Operator Override | Proposed | 2026-12-20 |

## Feature decision records (this wave)

- [iCal feed lazy-load + coalesced writes](iCal_feed/adr.md) - lazy render/cache and coalesced server writes for feed hot path.
- [Receipt parser schema-aware cache](receipt_parser/adr.md) - schema-aware encoding + bounded memoization for receipt parsing.
- [Shared payer Suspense boundary](shared_payer/adr.md) - inline fallback + coalesced hydration for shared payer resolution.
- [Backup code set memoization](backup_code_set/adr.md) - per-block memoized generation with bounded cache and metrics.
- [Quiet hours rule lazy-load + incremental cache](quiet_hours_rule/adr.md) - lazy per-key rule loading with versioned deltas, singleflight and LRU bounds.

## Machine-readable feature decisions

The per-region price change rollout decision is maintained as a typed record in
[`price_change.ts`](price_change.ts), alongside its middleware usage notes in
[`backend/src/middleware/price_change/README.md`](../../backend/src/middleware/price_change/README.md).

## Adding a new ADR

1. Copy [`0000-template.md`](0000-template.md) to `NNNN-short-title.md`, where `NNNN` is the
   next available four-digit number.
2. Fill in every section, then set `Status` to `Proposed`.
3. Add a row to the index table above.
4. Run `node scripts/validate-adr.mjs` before opening a pull request. CI runs the same check.

A decision is *Accepted* only after review; superseded decisions keep their file and link to
the replacing ADR from their `Status` line.

## Validation rules

`scripts/validate-adr.mjs` fails when:

- a file is not named `NNNN-slug.md` or numbers are duplicated;
- the ADR is missing any of `Title`, `Status`, `Date`, `Context`, `Decision` or `Consequences`;
- the template's placeholder text is left unfilled;
- an indexed ADR does not exist, or an accepted ADR is absent from the index.


