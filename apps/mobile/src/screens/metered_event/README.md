# Metered event screen

`apps/mobile/src/screens/metered_event.ts` shares the route's single
`MeteredEventClock` and the ledger's input validation. It adds only form mapping
(`buildMeteredEventInput`), an immutable submission state machine
(`reduceMeteredEventScreenState`), display formatting and a default window.

```ts
import {
  buildMeteredEventInput,
  createMeteredEventClock,
  createInitialMeteredEventScreenState,
  reduceMeteredEventScreenState,
} from './screens/metered_event';

const clock = createMeteredEventClock();
const event = buildMeteredEventInput(formValues, clock);
const submitting = reduceMeteredEventScreenState(
  createInitialMeteredEventScreenState(),
  { type: 'submit', event },
);
```

`backend/src/routes/metered_event.ts` uses the same clock for ledger timestamps,
response metadata and logs. `createMeteredEventDependencies` builds the clock and
ledger from one source, so tests can advance time with a single injected value.
