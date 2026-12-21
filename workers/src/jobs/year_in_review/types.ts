import type {
  YearInReviewInput,
  YearInReviewReport,
} from '../../../../ml-service/app/year_in_review';

export const YEAR_IN_REVIEW_QUEUE_NAME = 'subtrackr:year-in-review';
export const YEAR_IN_REVIEW_JOB_NAME = 'year-in-review:generate';

export const DEFAULT_YEAR_IN_REVIEW_MAX_ATTEMPTS = 3;
export const DEFAULT_YEAR_IN_REVIEW_RETRY_BASE_MS = 1_000;
export const DEFAULT_YEAR_IN_REVIEW_RETRY_MAX_MS = 30_000;
export const DEFAULT_YEAR_IN_REVIEW_POLL_INTERVAL_MS = 5_000;
export const DEFAULT_YEAR_IN_REVIEW_MAX_JOBS_PER_TICK = 10;

export interface YearInReviewJobPayload {
  userId: string;
  year: number;
  /** 0-based attempt counter managed by the worker. */
  attempt?: number;
}

export interface YearInReviewEnqueueOptions {
  jobId?: string;
  delay?: number;
}

export interface YearInReviewJobHandle {
  id?: string;
  data: YearInReviewJobPayload;
}

export interface YearInReviewQueue {
  add(
    name: string,
    data: YearInReviewJobPayload,
    options?: YearInReviewEnqueueOptions
  ): Promise<YearInReviewJobHandle | void>;
  dequeue(): Promise<YearInReviewJobHandle | undefined>;
}

export interface YearInReviewSource {
  load(userId: string, year: number): Promise<YearInReviewInput>;
}

export interface YearInReviewStore {
  get(userId: string, year: number): Promise<YearInReviewReport | null>;
  put(report: YearInReviewReport): Promise<void>;
}

export type YearInReviewEventType =
  | 'generated'
  | 'already-present'
  | 'retry-scheduled'
  | 'dead-letter'
  | 'invalid-payload';

export interface YearInReviewEvent {
  type: YearInReviewEventType;
  year?: number;
  attempt: number;
  durationMs: number;
  error?: string;
}

export interface YearInReviewMetrics {
  ticks: number;
  jobsDequeued: number;
  generated: number;
  alreadyPresent: number;
  retries: number;
  deadLettered: number;
  failures: number;
  lastTickAt: number | null;
  lastError: string | null;
}

export interface YearInReviewLogger {
  debug(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export type YearInReviewErrorCode =
  | 'INVALID_PAYLOAD'
  | 'INVALID_INPUT'
  | 'SOURCE_FAILED'
  | 'STORE_FAILED'
  | 'QUEUE_FAILED';

export class YearInReviewError extends Error {
  readonly code: YearInReviewErrorCode;
  readonly retryable: boolean;

  constructor(
    message: string,
    code: YearInReviewErrorCode = 'SOURCE_FAILED',
    retryable = true
  ) {
    super(message);
    this.name = 'YearInReviewError';
    this.code = code;
    this.retryable = retryable;
  }
}

export function toYearInReviewError(error: unknown): YearInReviewError {
  if (error instanceof YearInReviewError) return error;
  return new YearInReviewError(error instanceof Error ? error.message : String(error));
}
