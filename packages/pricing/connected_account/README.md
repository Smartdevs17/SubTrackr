# connected_account

Connected accounting-provider accounts (QuickBooks, FreshBooks) folded behind a
single clock abstraction (issue #2456).

## Design

- `packages/pricing/connected_account/index.ts` owns the domain:
  - `Clock` (`now(): Date`) is the one time abstraction. `systemClock` is the
    only ambient clock read in the connected-account modules; `createFixedClock`
    and `createManualClock` provide deterministic clocks for tests. Every
    operation accepts an optional `clock` and reads it exactly once via
    `readClock`, so one instant governs the whole decision.
  - `createConnectedAccount` creates a `pending` account stamped by the clock.
  - `transitionConnectedAccount` applies guarded events (`connected`,
    `sync_completed`, `token_refreshed`, `reauth_required`, `disconnected`)
    against an explicit transition table. Illegal transitions and invalid
    events throw a typed `ConnectedAccountError` and emit rejection logs/metrics.
  - `evaluateConnectedAccount` derives `syncDue`, `syncStale`, `tokenExpired`,
    `tokenRefreshDue`, `nextSyncAt` and `tokenRefreshAt` from a single clock
    reading. Expired tokens or `needs_reauth` downgrade the effective status to
    `needs_reauth`.
- `packages/subscriptions/connected_account.ts` exposes
  `ConnectedAccountBillingAdapter`: the clock is captured at construction and
  every method routes through it. `assessRenewalReadiness` reports blockers
  (`not_connected`, `needs_reauth`, `disconnected`, `sync_stale`) for
  subscription renewals, and `planSync` evaluates a whole batch against one
  pinned instant, isolating malformed accounts into `invalidAccountIds`.

## Tests

```bash
npx jest --config jest.backend.config.js --runTestsByPath \
  packages/pricing/connected_account/__tests__/connected_account.test.ts
```
