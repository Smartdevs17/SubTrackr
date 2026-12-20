# Goal Tracker

Tracks subscription savings/budget goals and contribution progress.

## Scope

- `ml-service/app/goal_tracker` — goal lifecycle, contributions, progress metrics.
- `packages/subscriptions/goal_tracker.ts` — subscription-side pure progress/transition helpers.

## Model

- Goal: `id`, `userId`, `name`, `targetAmountCents`, `currentAmountCents`, `currency`, `deadline?`, `status`.
- Status: `active -> completed` when contributions reach target. Contributions to non-active goals are rejected.

## Metrics / logs

- `goal_tracker.created_total`
- `goal_tracker.contribution_total`
- `goal_tracker.completed_total`
- logs: `goal_tracker.created`, `goal_tracker.contribution`, `goal_tracker.completed`

## Pre-push / CI validation

```bash
npx tsx --eval "import { createGoalTracker } from './ml-service/app/goal_tracker/index.ts'; const t=createGoalTracker(); t.createGoal({id:'g1',userId:'u1',name:'Trip',targetAmountCents:1000}); t.contribute({goalId:'g1',amountCents:250}); console.log(t.progress('g1').percentComplete)"
```

Focused tests live under `ml-service/app/goal_tracker/__tests__` and `packages/subscriptions/__tests__/goal_tracker.test.ts`.
