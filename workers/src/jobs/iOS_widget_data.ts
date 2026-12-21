/**
 * workers/src/jobs/iOS_widget_data.ts
 *
 * Issue #2487 — job entry point for the iOS widget data precompute worker.
 *
 * The handler in `workers/src/handlers/iOS_widget_data/` owns the incremental
 * row cache and snapshot building; this job turn-keyes the caller interaction:
 * it validates a job payload, delegates to the handler, decides whether to
 * write (skipping unchanged snapshots to avoid redundant store writes), and
 * returns a typed, frozen `WidgetJobResult`. No I/O is performed here — the
 * caller owns the data store and injects the write sink.
 *
 * Design rules:
 *  - Stateless: the handler (with its cache) is injected per-job run.
 *  - Typed `WidgetJobError` codes; every failure is observable.
 *  - `unchanged` snapshots are never written — the skip is explicit in the
 *    result so callers can record it in their metrics.
 */

import {
  createWidgetDataHandler,
  WidgetDataError,
  type BuildWidgetSnapshotResult,
  type WidgetDataHandler,
  type WidgetDataHandlerConfig,
  type WidgetDataLogger,
  type WidgetDataMetrics,
  type WidgetSnapshot,
  type WidgetSubscriptionInput,
} from '../handlers/iOS_widget_data';

export type {
  WidgetSnapshot,
  WidgetSubscriptionInput,
  WidgetDataHandler,
  WidgetDataHandlerConfig,
  WidgetDataMetrics,
  WidgetDataLogger,
};

export { WidgetDataError, createWidgetDataHandler };

// ---------------------------------------------------------------------------
// Job contracts
// ---------------------------------------------------------------------------

export interface WidgetDataJobInput {
  readonly subscriptions: readonly WidgetSubscriptionInput[];
  readonly userId?: string;
  /** If true, force a full rebuild even when the snapshot is still fresh. */
  readonly forceRebuild?: boolean;
}

export type WidgetDataJobStatus = 'built' | 'unchanged' | 'skipped' | 'failed';

export interface WidgetDataJobResult {
  readonly status: WidgetDataJobStatus;
  readonly snapshot: WidgetSnapshot | null;
  readonly cacheHits: number;
  readonly cacheMisses: number;
  readonly durationMs: number;
  readonly userId?: string;
}

export interface WidgetDataWriter {
  write(snapshot: WidgetSnapshot, userId?: string): Promise<void> | void;
}

export type WidgetJobErrorCode = 'INVALID_JOB_INPUT' | 'HANDLER_ERROR' | 'WRITE_ERROR';

export class WidgetJobError extends Error {
  readonly code: WidgetJobErrorCode;

  constructor(code: WidgetJobErrorCode, message: string, public readonly cause?: unknown) {
    super(message);
    this.name = 'WidgetJobError';
    this.code = code;
  }
}

export interface WidgetDataJobOptions {
  readonly handler: WidgetDataHandler;
  readonly writer: WidgetDataWriter;
  readonly logger?: Partial<WidgetDataLogger>;
  readonly now?: () => number;
}

// ---------------------------------------------------------------------------
// Job runner
// ---------------------------------------------------------------------------

/**
 * Run one precompute cycle for the iOS widget data.
 *
 * Returns `status: 'unchanged'` if the snapshot hash matches the last build;
 * the writer is not called in that case. Returns `status: 'skipped'` if the
 * handler's last snapshot is still fresh and `forceRebuild` is false.
 */
export async function runWidgetDataJob(
  input: WidgetDataJobInput,
  options: WidgetDataJobOptions
): Promise<WidgetDataJobResult> {
  const startMs = typeof options.now === 'function' ? options.now() : Date.now();
  const logger = { ...{ info(): void {}, warn(): void {} }, ...options.logger };

  if (!input || typeof input !== 'object' || !Array.isArray(input.subscriptions)) {
    throw new WidgetJobError('INVALID_JOB_INPUT', 'subscriptions must be an array');
  }

  if (!input.forceRebuild && options.handler.isFresh(startMs)) {
    logger.info('widget snapshot is still fresh — skipping rebuild', { userId: input.userId });
    return Object.freeze({
      status: 'skipped',
      snapshot: null,
      cacheHits: 0,
      cacheMisses: 0,
      durationMs: 0,
      ...(input.userId !== undefined ? { userId: input.userId } : {}),
    });
  }

  let buildResult: BuildWidgetSnapshotResult;
  try {
    buildResult = options.handler.build(input.subscriptions, startMs);
  } catch (error) {
    throw new WidgetJobError(
      'HANDLER_ERROR',
      `widget data handler failed: ${error instanceof Error ? error.message : String(error)}`,
      error
    );
  }

  const { snapshot, unchanged } = buildResult;
  if (unchanged) {
    logger.info('widget snapshot unchanged — skipping write', { hash: snapshot.snapshotHash });
    const endMs = typeof options.now === 'function' ? options.now() : Date.now();
    return Object.freeze({
      status: 'unchanged',
      snapshot,
      cacheHits: snapshot.cacheHits,
      cacheMisses: snapshot.cacheMisses,
      durationMs: endMs - startMs,
      ...(input.userId !== undefined ? { userId: input.userId } : {}),
    });
  }

  try {
    await options.writer.write(snapshot, input.userId);
  } catch (error) {
    throw new WidgetJobError(
      'WRITE_ERROR',
      `widget data write failed: ${error instanceof Error ? error.message : String(error)}`,
      error
    );
  }

  const endMs = typeof options.now === 'function' ? options.now() : Date.now();
  logger.info('widget snapshot written', {
    hash: snapshot.snapshotHash,
    subscriptions: snapshot.subscriptions.length,
  });
  return Object.freeze({
    status: 'built',
    snapshot,
    cacheHits: snapshot.cacheHits,
    cacheMisses: snapshot.cacheMisses,
    durationMs: endMs - startMs,
    ...(input.userId !== undefined ? { userId: input.userId } : {}),
  });
}

/**
 * Factory: create a job runner bound to a shared handler (and its cache),
 * so successive calls within the same worker process reuse the warm cache.
 */
export function createWidgetDataJob(
  options: Omit<WidgetDataJobOptions, 'handler'> & {
    handlerConfig?: Partial<WidgetDataHandlerConfig>;
    handlerMetrics?: Partial<WidgetDataMetrics>;
  }
): {
  run(input: WidgetDataJobInput): Promise<WidgetDataJobResult>;
  readonly handler: WidgetDataHandler;
} {
  const handler = createWidgetDataHandler(
    options.handlerConfig,
    options.handlerMetrics,
    options.logger
  );
  async function run(input: WidgetDataJobInput): Promise<WidgetDataJobResult> {
    return runWidgetDataJob(input, { ...options, handler });
  }
  return Object.freeze({ run, handler });
}
