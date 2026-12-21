/**
 * iOS widget data web-app adapter with partial-failure semantics (issue #2426).
 *
 * Wraps the ml-service widget data runner in discriminated results so page
 * components never need to catch raw errors. Batch operations use
 * partial-failure semantics: individual user failures are captured in the
 * report without aborting successful migrations.
 */

import {
  createWidgetDataMigrationRunner,
  InMemoryWidgetDataStore,
  runIOSWidgetDataJob,
  WidgetDataError,
  type WidgetDataJobDeps,
  type WidgetDataJobPayload,
  type WidgetDataJobResult,
  type WidgetDataMigrationRunner,
  type WidgetDataObservability,
  type WidgetSchemaVersion,
  type WidgetSnapshotV3,
} from '../../../../ml-service/app/iOS_widget_data';

export {
  WidgetDataError,
  InMemoryWidgetDataStore,
  createWidgetDataMigrationRunner,
  type WidgetDataJobDeps,
  type WidgetDataJobPayload,
  type WidgetDataJobResult,
  type WidgetSchemaVersion,
  type WidgetSnapshotV3,
};

// ---------------------------------------------------------------------------
// Discriminated result type
// ---------------------------------------------------------------------------

export interface IOSWidgetOkResult<T> {
  ok: true;
  data: T;
}

export interface IOSWidgetErrorResult {
  ok: false;
  error: string;
  code: string;
  partial?: boolean;
}

export type IOSWidgetResult<T> = IOSWidgetOkResult<T> | IOSWidgetErrorResult;

// ---------------------------------------------------------------------------
// Partial-failure report (batch operations)
// ---------------------------------------------------------------------------

export interface IOSWidgetBatchEntry {
  userId: string;
  result: WidgetDataJobResult;
}

export interface PartialFailureReport {
  total: number;
  succeeded: IOSWidgetBatchEntry[];
  failed: IOSWidgetBatchEntry[];
  partial: boolean;
}

// ---------------------------------------------------------------------------
// Controller options
// ---------------------------------------------------------------------------

export interface IOSWidgetDataControllerOptions extends WidgetDataObservability {
  runner?: WidgetDataMigrationRunner;
  store?: {
    save(userId: string, data: WidgetSnapshotV3): Promise<void>;
  };
}

// ---------------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------------

function wrapJobError(error: unknown): IOSWidgetErrorResult {
  if (error instanceof WidgetDataError) {
    return { ok: false, error: error.message, code: error.code };
  }
  return {
    ok: false,
    error: error instanceof Error ? error.message : String(error),
    code: 'UNKNOWN',
  };
}

/**
 * Creates a page-level controller for iOS widget data operations.
 */
export function createIOSWidgetDataController(
  options: IOSWidgetDataControllerOptions = {},
) {
  const runner =
    options.runner ??
    createWidgetDataMigrationRunner({
      now: options.now,
      logger: options.logger,
      metrics: options.metrics,
    });

  const store = options.store ?? new InMemoryWidgetDataStore();

  /**
   * Migrate a single user's widget payload. Returns the migrated snapshot on
   * success or a typed error result on failure.
   */
  async function migrateWidget(
    userId: string,
    rawPayload: unknown,
  ): Promise<IOSWidgetResult<WidgetDataJobResult>> {
    const payload: WidgetDataJobPayload = { userId };
    const deps: WidgetDataJobDeps = {
      source: { load: async () => rawPayload },
      store,
      runner,
      logger: options.logger,
      metrics: options.metrics,
      now: options.now,
    };

    try {
      const result = await runIOSWidgetDataJob(payload, deps);
      if (!result.ok) {
        return {
          ok: false,
          error: result.error ?? 'widget migration failed',
          code: result.code ?? 'MIGRATION_FAILED',
        };
      }
      return { ok: true, data: result };
    } catch (error) {
      return wrapJobError(error);
    }
  }

  /**
   * Migrate multiple users' widget payloads concurrently with partial-failure
   * semantics. All results are returned; `partial: true` when some succeed and
   * some fail.
   */
  async function migrateBatch(
    jobs: Array<{ userId: string; rawPayload: unknown }>,
  ): Promise<IOSWidgetResult<PartialFailureReport>> {
    const entries = await Promise.all(
      jobs.map(async ({ userId, rawPayload }) => {
        const result = await migrateWidget(userId, rawPayload);
        return { userId, result };
      }),
    );

    const succeeded: IOSWidgetBatchEntry[] = [];
    const failed: IOSWidgetBatchEntry[] = [];

    for (const { userId, result } of entries) {
      if (result.ok) {
        succeeded.push({ userId, result: result.data });
      } else {
        failed.push({
          userId,
          result: {
            ok: false,
            status: 'failed',
            steps: 0,
            error: result.error,
            code: result.code as import('../../../../ml-service/app/iOS_widget_data').WidgetDataErrorCode,
          },
        });
      }
    }

    const partial = succeeded.length > 0 && failed.length > 0;
    const allFailed = jobs.length > 0 && succeeded.length === 0;

    if (allFailed) {
      return {
        ok: false,
        error: `All ${failed.length} widget migration(s) failed`,
        code: 'ALL_FAILED',
        partial: false,
      };
    }

    return {
      ok: true,
      data: {
        total: jobs.length,
        succeeded,
        failed,
        partial,
      },
    };
  }

  /**
   * Inspect the schema version of a raw payload without migrating it.
   * Returns `null` when the payload is not a recognised widget snapshot.
   */
  function inspectSchema(rawPayload: unknown): WidgetSchemaVersion | null {
    return runner.inspect(rawPayload);
  }

  return Object.freeze({ migrateWidget, migrateBatch, inspectSchema });
}
