# Trial Window Typed Migration Runner

Rebases trial window configuration and lifecycle normalization behind a typed, versioned,
idempotent migration runner under `packages/subscriptions/trial_window` backed by
`packages/pricing/trial_window.ts`.

## Design

- **Pricing policy boundary (`packages/pricing/trial_window.ts`)**: Validates duration bounds,
  grace period limits, feature access, and payment requirements, and computes ISO/epoch bounds.
- **Built-in migrations (`migrations.ts`)**:
  - `v1` (`2026_01_normalize_duration_and_bounds`): Converts legacy duration enums (`seven_days`,
    etc.) into explicit `durationDays` and `endDate`.
  - `v2` (`2026_02_attach_grace_period_and_auto_convert`): Attaches tier defaults and `graceEndDate`.
  - `v3` (`2026_03_enforce_payment_and_grace_status`): Normalizes payment requirements and promotes
    elapsed active trials inside grace into `grace` (or `expired` when past grace).
- **Typed runner (`runner.ts`)**: Enforces strictly monotonic step versions, clones inputs cleanly
  for `dryRun`, skips already-applied steps idempotently, supports `down()` rollbacks, and emits
  structured logger, metrics, and tracer events.
# Trial-window trait adapter

## Layout

- `packages/categorization/trial_window/index.ts` — canonical vocabulary,
  transition matrix, pure `deriveTrialWindow` reducer, source trait and
  observability contracts.
- `packages/subscriptions/trial_window.ts` — `TrialWindowAdapter`, the only
  component allowed to call a source's `load`/`commit`.

## Trait

A `TrialWindowSource` supplies persistence only:

```ts
interface TrialWindowSource {
  name: string;
  load(subscriptionId): Promise<TrialWindowRecord | undefined>;
  commit(record): Promise<TrialWindowRecord>;
}
```

State decisions are never implemented in a source. The adapter validates
records, applies the transition matrix, blocks stale/replayed events, records
metrics (`trial_window.events`, `trial_window.transitions`,
`trial_window.rejections`), logs events and emits trace spans for derive and
commit.

## Behaviour

- Illegal transitions resolve with `applied: false` and no commit.
- `SOURCE_FAILED` is a retryable `TrialWindowError`; malformed input and
  unsupported schema versions are not retryable.
- `applyAll` isolates source failures per event and reports them in `failed`.
- `preview` runs the reducer without I/O, e.g. for dry runs.

## Tests

```bash
npx jest --config jest.backend.config.js --testMatch '**/packages/subscriptions/__tests__/trial_window.test.ts'
```
