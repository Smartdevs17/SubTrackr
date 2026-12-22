# Split billing allocation screen

Implements split billing allocation with scheduled retries (issue #2419).

## Allocation engine

- `buildAllocation` computes per-payer shares from a total amount.
- Supports `percentage` and `fixed` split strategies.
- Percentage splits distribute remainder cents to the first payer.
- Fixed splits reject allocations exceeding the total.

## Scheduled retries

- `computeRetryDelayMs` returns exponential backoff with jitter.
- `computeNextRetryAt` computes the next retry timestamp.
- Default max attempts: 5; base delay: 1s; max delay: 60s.

## Screen state machine

- `createInitialSplitScreenState` / `reduceSplitScreenState` drive the UI.
- Actions: `build`, `submitting`, `allocated`, `failed`, `error`, `reset`.

## Tests

Run with the backend Jest config:

```bash
npx jest --config jest.backend.config.js --testMatch '**/apps/mobile/src/screens/split_billing_allocation/**/*.test.ts'
```
