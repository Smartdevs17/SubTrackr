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
