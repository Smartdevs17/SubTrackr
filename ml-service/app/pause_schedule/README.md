# Pause schedule restrictions

`ml-service/app/pause_schedule/` is the shared policy and tamper-evident decision
log used before a subscription pause is offered or scheduled.
`apps/mobile/src/features/pause_schedule.ts` is the client adapter, so the app
and the churn service apply identical rules.

## Policy

| Check | Code |
| ----- | ---- |
| Complete request with parseable dates | `INVALID_INPUT` |
| Whole number of days between 7 and 90 | `INVALID_DURATION` |
| Actor is an owner or admin | `INVALID_ROLE` |
| Reason is `financial`, `travel` or `temporary` | `INVALID_REASON` |
| Start date is in the future | `PAST_START` |
| At least 7 days before the next renewal | `TOO_CLOSE_TO_RENEWAL` |
| Fewer than 2 pauses used or active this year | `PAUSE_LIMIT_REACHED` |
| No overlapping pause | `OVERLAPPING_PAUSE` |

All applicable violations are returned, so the UI can show more than one
message at a time. `evaluatePauseSchedule` is pure and takes an explicit clock.

## Decision log

Each decision is appended to a SHA-256 hash chain. The hash binds the event
type, subscription, user, decision, reason codes, timestamp and previous hash
as canonical JSON. `verify()` returns the first index whose hash or link was
modified.

```ts
import { createPauseScheduleService } from './ml-service/app/pause_schedule';

const service = createPauseScheduleService({
  now: Date.now,
  onEvent: (event) => logger.info('pause decision', event),
});
const { decision, entry } = service.evaluateAndRecord(request);
console.log(decision.codes, entry.hash, service.getLog().verify());
```

Telemetry hooks receive `allowed`/`denied` events and counters only; no personal
data is emitted.

## Mobile usage

```ts
import { buildPauseScheduleRequest, validatePauseScheduleInput } from './pause_schedule';

const request = buildPauseScheduleRequest(formValues, user.id);
const result = validatePauseScheduleInput(request);
if (!result.allowed) {
  showError(result.message);
}
```

## Testing

```bash
npx jest --testMatch '**/ml-service/app/pause_schedule/__tests__/**/*.test.ts' --runInBand
npx jest --testMatch '**/apps/mobile/src/features/__tests__/**/*.test.ts' --runInBand
```
