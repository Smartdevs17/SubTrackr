# iOS widget data migration runner

`index.ts` folds the three historical iOS widget payload shapes into one typed
migration chain (`v1 -> v2 -> v3`). The job loads a persisted snapshot, migrates
it in memory, and writes it back only when the schema changed.

```ts
import { createWidgetDataMigrationRunner, runIOSWidgetDataJob } from './workers/src/jobs/iOS_widget_data';

const runner = createWidgetDataMigrationRunner({ now: () => new Date(), logger, metrics });
const result = runner.migrate(storedPayload);
await runIOSWidgetDataJob({ userId: 'user-1' }, { source, store, runner, logger, metrics });
```

- `inspect(raw)` returns the detected schema version, `null` when no version
  marker exists, and throws `WidgetDataError` for a malformed known version.
- `migrate(raw)` is idempotent for v3, validates every version, and throws
  `WidgetDataError` (`INVALID_PAYLOAD`, `UNSUPPORTED_VERSION`, `MIGRATION_FAILED`)
  with structured logs and counters on rejection.
- `runIOSWidgetDataJob` maps source/store failures to `SOURCE_FAILED` /
  `STORE_FAILED` and emits one `job_completed` or `job_failed` event per run.
- The decision record lives in `docs/adr/iOS_widget_data.ts`.

Tests: `npx jest --config jest.backend.config.js --testMatch '**/iOS_widget_data/__tests__/index.test.ts' --runInBand`
