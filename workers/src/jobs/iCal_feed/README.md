# iCal subscription feed

`packages/subscriptions/iCal_feed.ts` builds RFC 5545 calendars for upcoming
subscription renewals. `workers/src/jobs/iCal_feed/` refreshes published feeds
in the background and skips writes when the ETag has not changed.

## Feed builder

```ts
import { buildSubscriptionFeed, validateICalFeed } from '../../packages/subscriptions';

const feed = buildSubscriptionFeed(subscriptions, {
  calendarName: 'My renewals',
  now: new Date(),
  alarmMinutesBefore: 1440,
});
if (!validateICalFeed(feed.ical).valid) {
  throw new Error('Invalid calendar');
}
```

- Text is escaped (`\`, `;`, `,` and newlines), lines are folded at 75 octets,
  and all timestamps are emitted as UTC.
- UID values are stable SHA-256 prefixes of `calendarName:id`, so calendar apps
  update an existing event instead of creating duplicates.
- `etag` is the SHA-256 of the full calendar; cancelled subscriptions are
  excluded and a missing/invalid renewal date fails fast.
- `VALIDARM` entries are optional and configured per feed.

## Worker

```ts
import { ICalFeedWorker, InMemoryFeedStore } from './workers/src/jobs/iCal_feed';

const worker = new ICalFeedWorker({
  source: { list: async (feed) => loadSubscriptions(feed) },
  store: new InMemoryFeedStore(),
  feeds: [
    { id: 'user-1', calendarName: 'User 1 renewals', subscriptionIds: ['sub-1'] },
  ],
  onEvent: (event) => logger.info('ical feed', event),
  onMetrics: (metrics) => metricsClient.gauge('ical_feed.published', metrics.published),
});
worker.start();
```

`tick()` is idempotent and safe against overlapping runs. Each feed is isolated:
a failing source or store records a `failed` event and a structured failure in
the tick result, while the remaining feeds still publish. `getMetrics()` reports
ticks, built, unchanged, published and failed counters plus the last duration;
`resetMetrics()` clears them. `stop()` cancels the polling timer.

## Repo-wide type check

The main `npx tsc --noEmit` command historically covers the Expo app only. This
feature is included in the broader scope check:

```bash
npm run typecheck:repo
npx tsc --noEmit -p tsconfig.repo.json
```

`tsconfig.repo.json` includes every issue scope path (workers, packages,
backend, ml-service, apps/web and apps/mobile) while reusing the strict app
compiler options.

## Testing

```bash
npx jest --testMatch '**/workers/src/jobs/iCal_feed/__tests__/**/*.test.ts' --runInBand
```
