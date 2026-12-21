# Goal tracker persistence boundary

Issue #2448. `index.ts` is the single persistence-aware goal tracker. Every
goal read/write and every command receipt goes through one injected
`GoalBoundary`; the CLI (`cli.ts`) and the web adapter
(`apps/web/app/goal_tracker.ts`) never talk to storage directly.

## Boundary contract

```ts
interface GoalBoundary {
  readGoal(goalId): Promise<GoalRecord | null>;
  readGoalsByUser(userId): Promise<readonly GoalRecord[]>;
  writeGoal(goal: GoalRecord, expectedUpdatedAt?: string): Promise<void>;
  readReceipt(commandId): Promise<GoalCommandReceipt | undefined>;
  writeReceipt(receipt: GoalCommandReceipt): Promise<void>;
}
```

`createInMemoryGoalBoundary()` is the reference implementation used by the CLI
check and tests. Production callers inject their own adapter. Writes pass the
loaded `updatedAt` so the adapter can reject stale updates with a `CONFLICT`.
Receipts make every mutating command idempotent: replaying a `commandId`
returns the original result without writing again.

## Commands and results

- `create`, `contribute` and `archive` require a caller-supplied `commandId`.
- Every command resolves with `GoalResult<T>` (`ok`, `value` or typed
  `GoalPersistenceError`, `at`, `replayed`, `commandId`).
- Error codes: `INVALID_INPUT`, `NOT_FOUND`, `CONFLICT`,
  `UNSUPPORTED_STRATEGY`, `STORE_LOAD_FAILED`, `STORE_SAVE_FAILED`, `INTERNAL`.

Contribution rules come from the strategy catalogue in
`packages/subscriptions/goal_tracker.ts`; this module never duplicates them.

## Web adapter

`createWebGoalTracker(boundary, options)` captures the boundary and exposes
UI-friendly methods plus an immutable `WebGoalTrackerState`. Components call
`getState()`/`subscribe()` and never receive the boundary itself.

## Observability

Telemetry hooks receive `goal_tracker.command.received`, `command.completed`,
`command.rejected` and `boundary.failed` logs; `goal_tracker.commands`,
`goal_tracker.replays` and `goal_tracker.boundary.failures` metrics; and
completion/rejection traces carrying the command id, goal id and timestamp.

## Check and tests

```bash
npm run goal-tracker:check
npx jest --config jest.backend.config.js scripts/goal_tracker/__tests__/goalTracker.test.ts --runInBand
```
