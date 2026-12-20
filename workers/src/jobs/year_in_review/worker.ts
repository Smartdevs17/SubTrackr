import {
  buildYearInReview,
  YearInReviewError,
  type YearInReviewInput,
  type YearInReviewReport,
} from '../../../../ml-service/app/year_in_review';
import {
  DEFAULT_YEAR_IN_REVIEW_MAX_ATTEMPTS,
  DEFAULT_YEAR_IN_REVIEW_MAX_JOBS_PER_TICK,
  DEFAULT_YEAR_IN_REVIEW_POLL_INTERVAL_MS,
  DEFAULT_YEAR_IN_REVIEW_RETRY_BASE_MS,
  DEFAULT_YEAR_IN_REVIEW_RETRY_MAX_MS,
  YearInReviewError as WorkerYearInReviewError,
  toYearInReviewError,
  type YearInReviewEvent,
  type YearInReviewEventType,
  type YearInReviewJobHandle,
  type YearInReviewJobPayload,
  type YearInReviewLogger,
  type YearInReviewMetrics,
  type YearInReviewQueue,
  type YearInReviewSource,
  type YearInReviewStore,
} from './types';
import { enqueueYearInReview, InMemoryYearInReviewQueue } from './queue';
import { validateYearInReviewPayload, yearInReviewJobId } from './keys';

export interface YearInReviewWorkerOptions {
  source: YearInReviewSource;
  store: YearInReviewStore;
  queue?: YearInReviewQueue;
  pollIntervalMs?: number;
  maxJobsPerTick?: number;
  maxAttempts?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  logger?: YearInReviewLogger;
  onEvent?: (event: YearInReviewEvent) => void;
  onMetrics?: (metrics: YearInReviewMetrics) => void;
  onDeadLetter?: (payload: YearInReviewJobPayload, error: WorkerYearInReviewError) => void;
  now?: () => number;
}

const defaultLogger: YearInReviewLogger = {
  debug: () => undefined,
  warn: (message, meta) => console.warn(message, meta ?? ''),
  error: (message, meta) => console.error(message, meta ?? ''),
};

function freshMetrics(): YearInReviewMetrics {
  return {
    ticks: 0,
    jobsDequeued: 0,
    generated: 0,
    alreadyPresent: 0,
    retries: 0,
    deadLettered: 0,
    failures: 0,
    lastTickAt: null,
    lastError: null,
  };
}

function finiteAtLeast(value: number | undefined, fallback: number, minimum: number): number {
  return value !== undefined && Number.isFinite(value) ? Math.max(minimum, value) : fallback;
}

export function yearInReviewRetryDelay(
  attempt: number,
  baseMs = DEFAULT_YEAR_IN_REVIEW_RETRY_BASE_MS,
  maxMs = DEFAULT_YEAR_IN_REVIEW_RETRY_MAX_MS
): number {
  return Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
}

export class YearInReviewWorker {
  private readonly source: YearInReviewSource;
  private readonly store: YearInReviewStore;
  private readonly queue: YearInReviewQueue;
  private readonly pollIntervalMs: number;
  private readonly maxJobsPerTick: number;
  private readonly maxAttempts: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly logger: YearInReviewLogger;
  private readonly onEvent?: (event: YearInReviewEvent) => void;
  private readonly onMetrics?: (metrics: YearInReviewMetrics) => void;
  private readonly onDeadLetter?: (
    payload: YearInReviewJobPayload,
    error: WorkerYearInReviewError
  ) => void;
  private readonly now: () => number;
  private readonly metrics = freshMetrics();
  private timer: ReturnType<typeof setInterval> | null = null;
  private isTicking = false;

  constructor(options: YearInReviewWorkerOptions) {
    this.source = options.source;
    this.store = options.store;
    this.queue = options.queue ?? new InMemoryYearInReviewQueue();
    this.pollIntervalMs = finiteAtLeast(
      options.pollIntervalMs,
      DEFAULT_YEAR_IN_REVIEW_POLL_INTERVAL_MS,
      1
    );
    this.maxJobsPerTick = Math.floor(
      finiteAtLeast(
        options.maxJobsPerTick,
        DEFAULT_YEAR_IN_REVIEW_MAX_JOBS_PER_TICK,
        1
      )
    );
    this.maxAttempts = Math.floor(
      finiteAtLeast(options.maxAttempts, DEFAULT_YEAR_IN_REVIEW_MAX_ATTEMPTS, 1)
    );
    this.retryBaseMs = finiteAtLeast(
      options.retryBaseMs,
      DEFAULT_YEAR_IN_REVIEW_RETRY_BASE_MS,
      0
    );
    this.retryMaxMs = Math.max(
      this.retryBaseMs,
      finiteAtLeast(options.retryMaxMs, DEFAULT_YEAR_IN_REVIEW_RETRY_MAX_MS, 0)
    );
    this.logger = options.logger ?? defaultLogger;
    this.onEvent = options.onEvent;
    this.onMetrics = options.onMetrics;
    this.onDeadLetter = options.onDeadLetter;
    this.now = options.now ?? Date.now;
  }

  getMetrics(): YearInReviewMetrics {
    return { ...this.metrics };
  }

  start(): void {
    if (this.timer) return;
    void this.tick();
    const timer = setInterval(() => void this.tick(), this.pollIntervalMs);
    if (typeof timer === 'object' && 'unref' in timer) timer.unref();
    this.timer = timer;
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  async tick(): Promise<void> {
    if (this.isTicking) return;
    this.isTicking = true;
    this.metrics.lastError = null;
    try {
      for (let index = 0; index < this.maxJobsPerTick; index += 1) {
        const job = await this.queue.dequeue();
        if (!job) break;
        await this.process(job);
      }
      this.metrics.ticks += 1;
      this.metrics.lastTickAt = this.now();
    } catch (error) {
      const failure = toYearInReviewError(error);
      this.metrics.failures += 1;
      this.metrics.lastError = failure.message;
      this.logger.error('[year-in-review] tick failed', {
        code: failure.code,
        error: failure.message,
      });
    } finally {
      this.isTicking = false;
      this.onMetrics?.(this.getMetrics());
    }
  }

  async process(job: YearInReviewJobHandle): Promise<void> {
    let payload: YearInReviewJobPayload | undefined = job?.data;
    const startedAt = this.now();
    this.metrics.jobsDequeued += 1;

    try {
      validateYearInReviewPayload(payload);
      payload = { ...payload, userId: payload.userId.trim() };
      let existing: YearInReviewReport | null;
      try {
        existing = await this.store.get(payload.userId, payload.year);
      } catch (error) {
        throw new WorkerYearInReviewError(
          error instanceof Error ? error.message : 'Year-in-review store failed',
          'STORE_FAILED'
        );
      }
      if (existing) {
        this.emit('already-present', payload, startedAt);
        return;
      }

      let input: YearInReviewInput;
      try {
        input = await this.source.load(payload.userId, payload.year);
      } catch (error) {
        throw new WorkerYearInReviewError(
          error instanceof Error ? error.message : 'Year-in-review source failed',
          'SOURCE_FAILED'
        );
      }
      if (!input || typeof input !== 'object') {
        throw new WorkerYearInReviewError(
          'Year-in-review source returned invalid data',
          'INVALID_INPUT',
          false
        );
      }
      if (input.userId !== payload.userId || input.year !== payload.year) {
        throw new WorkerYearInReviewError(
          'Year-in-review source returned data for a different user or year',
          'INVALID_INPUT',
          false
        );
      }

      let report: YearInReviewReport;
      try {
        report = buildYearInReview(input);
      } catch (error) {
        if (error instanceof YearInReviewError) {
          throw new WorkerYearInReviewError(error.message, 'INVALID_INPUT', false);
        }
        throw error;
      }

      try {
        await this.store.put(report);
      } catch (error) {
        throw new WorkerYearInReviewError(
          error instanceof Error ? error.message : 'Year-in-review store failed',
          'STORE_FAILED'
        );
      }
      this.emit('generated', payload, startedAt);
    } catch (error) {
      await this.handleFailure(payload, toYearInReviewError(error), startedAt);
    }
  }

  private async handleFailure(
    payload: YearInReviewJobPayload | undefined,
    originalFailure: WorkerYearInReviewError,
    startedAt: number
  ): Promise<void> {
    let failure = originalFailure;
    this.metrics.failures += 1;
    this.metrics.lastError = failure.message;
    this.logger.warn('[year-in-review] job failed', {
      year: payload?.year,
      code: failure.code,
      error: failure.message,
      attempt: (payload?.attempt ?? 0) + 1,
    });

    const nextAttempt = (payload?.attempt ?? 0) + 1;
    if (failure.retryable && nextAttempt < this.maxAttempts && payload) {
      try {
        await enqueueYearInReview(
          this.queue,
          { ...payload, attempt: nextAttempt },
          {
            jobId: yearInReviewJobId(payload),
            delay: yearInReviewRetryDelay(nextAttempt, this.retryBaseMs, this.retryMaxMs),
          }
        );
        this.metrics.retries += 1;
        this.emit('retry-scheduled', { ...payload, attempt: nextAttempt }, startedAt, failure);
        return;
      } catch (queueError) {
        failure = new WorkerYearInReviewError(
          `Failed to schedule year-in-review retry: ${toYearInReviewError(queueError).message}`,
          'QUEUE_FAILED',
          false
        );
      }
    }

    this.metrics.deadLettered += 1;
    if (payload) this.onDeadLetter?.(payload, failure);
    const type: YearInReviewEventType =
      failure.code === 'INVALID_PAYLOAD' ? 'invalid-payload' : 'dead-letter';
    this.emit(type, payload, startedAt, failure);
  }

  private emit(
    type: YearInReviewEventType,
    payload: YearInReviewJobPayload | undefined,
    startedAt: number,
    error?: WorkerYearInReviewError
  ): void {
    const event: YearInReviewEvent = {
      type,
      year: payload?.year,
      attempt: (payload?.attempt ?? 0) + 1,
      durationMs: Math.max(0, this.now() - startedAt),
      error: error?.message,
    };
    if (type === 'generated') this.metrics.generated += 1;
    if (type === 'already-present') this.metrics.alreadyPresent += 1;
    this.logger.debug('[year-in-review] job result', {
      type: event.type,
      year: event.year,
      attempt: event.attempt,
      durationMs: event.durationMs,
      error: event.error,
    });
    this.onEvent?.(event);
    this.onMetrics?.(this.getMetrics());
  }
}
