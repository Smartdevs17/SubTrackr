# Goal tracker (strategy dispatch)

Issue #2440. The goal tracker now has exactly one place that decides how a
contribution changes a goal: the strategy catalogue in
`packages/subscriptions/goal_tracker.ts`. This service owns the goal lifecycle,
timestamps, in-memory storage and observability; it never duplicates progress
math or contribution rules.

## Strategies

| Name | Behaviour | Failure mode |
| --- | --- | --- |
| `standard` (default) | Credits the full contribution and completes the goal at/above target. | Invalid amount, inactive goal. |
| `deadline` | Credits in full only on or before the goal deadline. | Missing deadline, invalid `occurredAt`, `DEADLINE_PASSED`. |
| `capped` | Credits at most the remaining amount; overfunding is discarded. | Invalid amount, inactive goal. |

All strategies are pure. The caller passes the current time in
`GoalStrategyContext`, so a test clock makes dispatch deterministic. Supported
strategy names are exported as `GOAL_STRATEGY_KINDS`, and the versioned
catalogue is `GOAL_TRACKER_SCHEMA_VERSION`.

## Usage

```ts
import { createGoalTracker } from './index';

const tracker = createGoalTracker({
  now: () => new Date('2026-01-01T00:00:00.000Z'),
  metrics: { increment: jest.fn() },
  logger: { info: jest.fn(), warn: jest.fn() },
  trace: jest.fn(),
});

tracker.createGoal({
  id: 'goal_1',
  userId: 'user_1',
  name: 'Emergency fund',
  targetAmountCents: 100_000,
  strategy: 'capped',
});

tracker.contribute({ goalId: 'goal_1', amountCents: 10_000 });
```

`GoalTrackerError` maps strategy failures into stable codes:
`INVALID_INPUT`, `INVALID_STATE`, `NOT_FOUND` and `UNSUPPORTED_STRATEGY`.

## Observability

- `goal_tracker.created_total`, `goal_tracker.dispatch_total`,
  `goal_tracker.contribution_total` and `goal_tracker.completed_total` metrics.
- `goal_tracker.created`, `goal_tracker.contribution`,
  `goal_tracker.completed` and `goal_tracker.contribution.rejected` logs.
- `goal_tracker.strategy.dispatched` and `goal_tracker.contribution.rejected`
  trace events carrying the strategy, timestamp and decision reason.

## Tests

```bash
npx jest --config jest.backend.config.js \
  ml-service/app/goal_tracker/__tests__/goal_tracker.test.ts \
  packages/subscriptions/__tests__/goal_tracker.test.ts --runInBand
```
