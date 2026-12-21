# Cancel Reason Deterministic Replay

CLI runner and pricing module for recording subscription cancellation reasons and deterministically replaying append-only cancel reason event logs.

## Components

- **`packages/pricing/cancel_reason.ts`** — Core TypeScript module providing:
  - Canonical cancel reason codes (`too_expensive`, `not_using`, `found_alternative`, `poor_service`, `missing_features`, `temporary_pause`, `billing_issue`, `other`).
  - `recordCancelReason(input, store, options)` — validates, normalizes, and idempotently appends cancel reason events.
  - `replayCancelReasons(events, options)` — pure, deterministic reducer that sorts events by `(sequence, recordedAt, eventId)`, deduplicates by `eventId` / `idempotencyKey`, handles `record` / `amend` / `reinstate` actions, computes per-reason MRR loss, and returns a canonical SHA-256 `stateHash`.
  - `verifyDeterministicReplay(events, options)` — replays forward and reversed order to prove order invariance and optionally checks an expected hash.
  - Observability hooks via `CancelReasonObserver` (`logger`, `onMetric`, `onTrace`).
- **`scripts/cancel_reason/index.js`** — Zero-dependency Node.js CLI for running and verifying deterministic replays against JSON array or NDJSON event logs.

## CLI Usage

```bash
node scripts/cancel_reason/index.js --input path/to/events.ndjson --verify --json
```

### Flags

| Flag | Description |
| --- | --- |
| `-i, --input <file>` | Path to a JSON array or NDJSON cancel reason event log |
| `--tenant <tenantId>` | Restrict replay to events matching `tenantId` |
| `--verify` | Replay forward and reversed order and assert identical `stateHash` |
| `--expected-hash <sha256>` | Fail with exit code `2` if the resulting `stateHash` does not match |
| `--strict` | Fail with exit code `1` if any malformed events are rejected |
| `--json` | Emit full replay state and breakdown as formatted JSON |
| `-h, --help` | Display usage information |

## Failure Modes & Recovery

- **Out-of-order delivery**: Events are canonically sorted by `(sequence, recordedAt, eventId)` before reduction.
- **Duplicate delivery**: Events sharing an `eventId` or `idempotencyKey` are counted in `duplicateCount` and skipped without mutating state.
- **Malformed events**: Invalid events are recorded in `rejectedEvents` with structured error codes (`INVALID_EVENT`, `MISSING_REQUIRED_FIELD`, `UNKNOWN_REASON`, `INVALID_ACTION`, `INVALID_TIMESTAMP`, `INVALID_SEQUENCE`, `INVALID_AMOUNT`) so valid events still replay cleanly unless `--strict` is set.
