# Google Calendar push job

Issue #2460. The push of subscription renewals into a user's Google Calendar
is modelled as a **typed migration runner**: an ordered list of versioned
steps applied to a per-user `CalendarPushState`. Each step says one thing it
does; the runner handles ordering, idempotency, retries, timeouts, rollback,
ledger bookkeeping and observability.

| File             | Responsibility                                                      |
| ---------------- | ------------------------------------------------------------------- |
| `types.ts`       | State, ledger, client interface, hooks, `GoogleCalendarPushError`   |
| `migrations.ts`  | Built-in steps v1..v3 and event-building helpers                    |
| `index.ts`       | Registry validation, state parsing, drift check, runner, manifest   |
| `memoryClient.ts`| Deterministic in-memory Google client (tests, CLI `--sandbox`)      |

CLI: `scripts/Google_Calendar_push.ts`.

## Built-in steps

| v | id                         | up                                                           | down                         |
| - | -------------------------- | ------------------------------------------------------------ | ---------------------------- |
| 1 | `create-renewals-calendar` | create the dedicated "SubTrackr renewals" calendar           | delete it                    |
| 2 | `push-renewal-events`      | insert one all-day event per renewal, id = idempotency key    | delete pushed events         |
| 3 | `attach-reminders`         | add popup reminders, backfill `extendedProperties.private`    | restore default reminders    |

The idempotency key is `st` + 30 hex chars of `sha256(userId|subscriptionId|renewalDate)`.
Hex is a subset of Google's base32hex event-id alphabet, so the key is used
directly as the Google event id: a retried insert gets `409` instead of
creating a duplicate, and `409` is treated as success. Event labels come from
`EVENT_TYPE_LABELS` in `backend/calendar/domain/types.ts`.

## Runner

```ts
import {
  createGoogleCalendarPushRunner,
  parsePushState,
} from 'workers/src/jobs/Google_Calendar_push';

const runner = createGoogleCalendarPushRunner({ client, metrics, logger, tracer });
runner.plan(state);                              // pending steps + drift report
await runner.run(state, { dryRun: true });       // no client calls
const result = await runner.run(state);          // apply up to latest
await runner.rollback(result.state, { targetVersion: 1 });
```

Guarantees:

- **Registry validation** — `createMigrationRegistry` rejects bad shapes
  (`INVALID_STEP`), duplicate ids (`DUPLICATE_STEP`), duplicate versions
  (`DUPLICATE_VERSION`), descending declarations (`OUT_OF_ORDER`) and versions
  not contiguous from 1 (`VERSION_GAP`).
- **Idempotent** — running at the target version is a no-op with no client calls.
- **Ledger** — each applied step appends `{ id, version, checksum, appliedAt,
  durationMs, attempts }`; `checksum` covers the step's id and description.
  Rollback removes the entry.
- **Drift** — before any run the ledger is compared with the registry
  (`missing_step`, `id_mismatch`, `checksum_mismatch`, `missing_entry`,
  `unexpected_entry`). Drift returns `{ ok: false, error: LEDGER_DRIFT }`
  without touching Google.
- **No partial state** — every attempt works on a deep copy of the last good
  state. On failure the result carries that last good state and stops.
- **Timeouts** — per-step (`step.timeoutMs`, else `stepTimeoutMs`, default
  30s). A timed-out step is *not* retried by default because it may still be
  running remotely.
- **Retries** — only errors classified `transient` are retried, up to
  `retry.maxAttempts` (default 3) with exponential backoff
  (`baseDelayMs` 200, capped at `maxDelayMs` 5000). The default classifier
  treats 408/429/500/502/503/504, rate-limit 403s and network resets
  (`ETIMEDOUT`, `ECONNRESET`, ...) as transient. Override with `classifyError`.
- **Rollback** — `rollback` reverts steps in reverse order via `down`. If
  any step in range has no `down`, it returns `ROLLBACK_UNSUPPORTED` before
  doing anything.

Input errors (malformed state `INVALID_STATE`, bad target `INVALID_TARGET`,
bad options `INVALID_OPTIONS`) throw. Runtime failures resolve to
`{ ok: false, error }`, where `error.code` is stable and `error.retryable` is set.

## Observability

Everything is injected and defaults to a no-op:

- **Metrics** (`increment` / `observe`): `google_calendar_push.steps_applied`,
  `.steps_failed`, `.steps_retried`, `.run_duration_ms`, `.drift_detected`,
  tagged with `step`, `direction` and `outcome`.
- **Logs**: `google_calendar_push.step.applied|retry|failed`,
  `google_calendar_push.run.completed|failed`, `google_calendar_push.drift_detected`.
- **Traces**: one `google_calendar_push.run` span with a child
  `google_calendar_push.step` span per step.
- **Clock / sleep**: `now` and `sleep` are injectable, which keeps tests deterministic.

## Job manifest

`GOOGLE_CALENDAR_PUSH_MANIFEST` is declared with `defineJob` from
`workers/src/manifest.ts`. `runGoogleCalendarPushJob(payload, deps)` checks the
payload against it (throws `ManifestError`), then runs. The manifest sets
`retries: 0` because the runner already retries per step, and replaying a
whole run at the queue level would double up those retries.

## Adding a step

1. Append a `defineStep({ id, version: latest + 1, description, up, down })`
   to `GOOGLE_CALENDAR_PUSH_MIGRATIONS`.
2. Make `up` re-entrant: it may be retried after a partial remote effect.
3. Never edit the id or description of a shipped step. The ledger checksum
   would flag every user as drifted. Add a new step instead.

## CLI

```bash
npx ts-node scripts/Google_Calendar_push.ts --state state.json            # plan
npx ts-node scripts/Google_Calendar_push.ts --state state.json --dry-run
npx ts-node scripts/Google_Calendar_push.ts --state state.json --apply --sandbox --out next.json
npx ts-node scripts/Google_Calendar_push.ts --state next.json --rollback --target 1 --sandbox
```

Exit codes: `0` ok, `1` run failure or drift, `2` usage/input error. Real
`--apply`/`--rollback` need a Google client from the worker runtime. Without
one, use `--sandbox` to rehearse against the in-memory client.

## Tests

```bash
npx jest --config jest.backend.config.js workers/src/jobs/Google_Calendar_push scripts/__tests__/Google_Calendar_push.test.ts
```
