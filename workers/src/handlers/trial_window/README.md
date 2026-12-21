# Trial window handler

`workers/src/handlers/trial_window/index.ts` is the single source of truth for trial
transitions. `TRIAL_WINDOW_TRANSITIONS` is the only allowed-state table; terminal
states (`active`, `converted`, `expired`, `cancelled`) have no exits. Guards run in a
fixed order: input shape → subscription match → allowed transition → time window.

```ts
import { createTrialWindowHandler } from './workers/src/handlers/trial_window';

const handler = createTrialWindowHandler(store, { logger, metrics, onEvent });
const started = handler.dispatch({
  type: 'START',
  subscriptionId: 'sub_1',
  userId: 'user_1',
  planId: 'plan_1',
  durationDays: 14,
  at: Date.now(),
});
```

`apps/mobile/src/features/trial_window.ts` re-exports the same table, command and
guard functions so the mobile form and the worker cannot diverge. It only adds
form-value mapping and user-facing denial messages.

- Every command carries `at`; there is no ambient clock read in the decision path.
- Start requires a real user/plan id and a duration of 1–90 whole days.
- `CONVERT` is legal only inside `[startedAt, endsAt)`; `EXPIRE` only at/after
  `endsAt`; `CANCEL` is legal while the trial is `trialing`.
- Each result emits one `transition` or `rejected` event plus a log line and a
  metric counter through the injected sinks.

Tests: `npx jest --config jest.backend.config.js --testMatch '**/trialWindow.test.ts' --runInBand`
