/**
 * packages/categorization/renewal_notice/index.ts
 *
 * Issue #2488 — debounce renewal notices with coalesced server writes.
 *
 * Categorisation passes re-classify the same renewals every tick, which used to
 * fan out one server write per intent and produced visible notice lag plus
 * write amplification. This module is the single debounce point: intents are
 * keyed idempotently per subscription/kind/renewal-day, identical revisions
 * collapse into the pending entry, and a flush emits at most one coalesced
 * write per key — batched into a bounded number of writer calls.
 *
 * Design rules:
 *  - Pure scheduling: the clock, writer, metrics and logger are injected.
 *  - No data loss: entries whose writer call fails stay pending for the next
 *    flush instead of being dropped.
 *  - Deterministic: `noticeWriteKey` and `planRenewalNoticeFlush` are pure so
 *    unit tests and replay tooling share the exact scheduling decisions.
 *  - Typed failures: every rejection is a `RenewalNoticeError` with a stable
 *    code; observability hooks default to no-ops.
 */

// ---------------------------------------------------------------------------
// Contracts
// ---------------------------------------------------------------------------

export type RenewalNoticeKind = 'upcoming' | 'price_change' | 'final_reminder';

export const RENEWAL_NOTICE_KINDS: readonly RenewalNoticeKind[] = [
  'upcoming',
  'price_change',
  'final_reminder',
];

/** One categorised renewal-notice intent awaiting a coalesced write. */
export interface RenewalNoticeInput {
  readonly subscriptionId: string;
  readonly kind: RenewalNoticeKind;
  /** Renewal day the notice refers to (ISO-8601); buckets the write key. */
  readonly scheduledFor: string;
  /** Content revision; identical revisions coalesce instead of re-writing. */
  readonly payloadRevision: string | number;
  readonly userId?: string;
}

/** A pending, coalesced server write produced by the debouncer. */
export interface RenewalNoticeWrite {
  readonly key: string;
  readonly subscriptionId: string;
  readonly kind: RenewalNoticeKind;
  readonly scheduledFor: string;
  readonly payloadRevision: string;
  readonly userId?: string;
  readonly dueAt: number;
  readonly enqueuedAt: number;
  readonly coalescedCount: number;
}

/** Stable error codes for this module. */
export type RenewalNoticeErrorCode =
  | 'INVALID_CONFIG'
  | 'INVALID_INPUT'
  | 'INVALID_KIND'
  | 'INVALID_SUBSCRIPTION'
  | 'INVALID_SCHEDULED_FOR'
  | 'INVALID_REVISION';

export class RenewalNoticeError extends Error {
  readonly code: RenewalNoticeErrorCode;
  readonly field?: string;

  constructor(code: RenewalNoticeErrorCode, message: string, field?: string) {
    super(message);
    this.name = 'RenewalNoticeError';
    this.code = code;
    this.field = field;
  }
}

export interface RenewalNoticeDebouncerConfig {
  /** Quiet window before a queued write becomes due (default 60s). */
  readonly windowMs: number;
  /** Maximum writes handed to the writer in one call (default 500). */
  readonly maxBatchSize: number;
}

export const DEFAULT_RENEWAL_NOTICE_CONFIG: Readonly<RenewalNoticeDebouncerConfig> = Object.freeze({
  windowMs: 60_000,
  maxBatchSize: 500,
});

/** Sink receiving coalesced batches; callers own persistence. */
export interface RenewalNoticeWriter {
  write(writes: readonly RenewalNoticeWrite[]): Promise<{ written: number }> | { written: number };
}

export interface RenewalNoticeMetrics {
  recordEnqueued(key: string): void;
  recordCoalesced(key: string, count: number): void;
  recordFlushed(batchCount: number, writeCount: number): void;
  recordWriteFailed(key: string, reason: string): void;
}

export interface RenewalNoticeLogger {
  info(message: string, details?: Readonly<Record<string, unknown>>): void;
  warn(message: string, details?: Readonly<Record<string, unknown>>): void;
}

export const noopRenewalNoticeMetrics: Readonly<RenewalNoticeMetrics> = Object.freeze({
  recordEnqueued(): void {},
  recordCoalesced(): void {},
  recordFlushed(): void {},
  recordWriteFailed(): void {},
});

export const noopRenewalNoticeLogger: Readonly<RenewalNoticeLogger> = Object.freeze({
  info(): void {},
  warn(): void {},
});

export interface RenewalNoticeDebouncerOptions {
  readonly config?: Partial<RenewalNoticeDebouncerConfig>;
  readonly writer: RenewalNoticeWriter;
  readonly now?: () => number;
  readonly metrics?: Partial<RenewalNoticeMetrics>;
  readonly logger?: Partial<RenewalNoticeLogger>;
}

export interface RenewalNoticeEnqueueResult {
  readonly queued: boolean;
  readonly coalesced: boolean;
  readonly pending: number;
}

export interface RenewalNoticeFlushResult {
  readonly written: number;
  readonly batches: number;
  readonly deferred: number;
  readonly failed: number;
}

export interface RenewalNoticeDebouncer {
  enqueue(input: RenewalNoticeInput, atMs?: number): RenewalNoticeEnqueueResult;
  flush(nowMs?: number): Promise<RenewalNoticeFlushResult>;
  pendingCount(): number;
  snapshot(): readonly RenewalNoticeWrite[];
}

// ---------------------------------------------------------------------------
// Validation and pure scheduling
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validate an intent, returning its normalised fields. */
export function validateRenewalNoticeInput(
  input: RenewalNoticeInput
): { subscriptionId: string; kind: RenewalNoticeKind; scheduledFor: string; payloadRevision: string; userId?: string } {
  if (!isRecord(input)) {
    throw new RenewalNoticeError('INVALID_INPUT', 'a renewal notice input object is required');
  }
  const subscriptionId =
    typeof input.subscriptionId === 'string' ? input.subscriptionId.trim() : '';
  if (subscriptionId.length === 0 || subscriptionId.length > 128) {
    throw new RenewalNoticeError(
      'INVALID_SUBSCRIPTION',
      'subscriptionId must be a non-empty string of at most 128 characters',
      'subscriptionId'
    );
  }
  const kind = input.kind;
  if (!(RENEWAL_NOTICE_KINDS as readonly string[]).includes(kind)) {
    throw new RenewalNoticeError(
      'INVALID_KIND',
      `kind must be one of ${RENEWAL_NOTICE_KINDS.join(', ')}`,
      'kind'
    );
  }
  const scheduledFor =
    typeof input.scheduledFor === 'string' ? input.scheduledFor.trim() : '';
  if (scheduledFor.length === 0 || Number.isNaN(Date.parse(scheduledFor))) {
    throw new RenewalNoticeError(
      'INVALID_SCHEDULED_FOR',
      'scheduledFor must be a parseable ISO-8601 date',
      'scheduledFor'
    );
  }
  const revision =
    typeof input.payloadRevision === 'number' && Number.isFinite(input.payloadRevision)
      ? String(input.payloadRevision)
      : input.payloadRevision;
  if (typeof revision !== 'string' || revision.trim().length === 0 || revision.length > 256) {
    throw new RenewalNoticeError(
      'INVALID_REVISION',
      'payloadRevision must be a non-empty string or finite number',
      'payloadRevision'
    );
  }
  if (input.userId !== undefined && (typeof input.userId !== 'string' || input.userId.trim().length === 0)) {
    throw new RenewalNoticeError('INVALID_INPUT', 'userId must be a non-empty string when present', 'userId');
  }
  return {
    subscriptionId,
    kind,
    scheduledFor,
    payloadRevision: revision,
    ...(input.userId === undefined ? {} : { userId: input.userId }),
  };
}

/** Idempotency key: one coalesced write per subscription, kind and renewal day. */
export function noticeWriteKey(input: RenewalNoticeInput): string {
  const normalized = validateRenewalNoticeInput(input);
  const day = normalized.scheduledFor.slice(0, 10);
  return `renewal-notice:${normalized.subscriptionId}:${normalized.kind}:${day}`;
}

/** Validate and freeze debouncer configuration. */
export function validateRenewalNoticeConfig(
  config: Partial<RenewalNoticeDebouncerConfig> = {}
): RenewalNoticeDebouncerConfig {
  if (!isRecord(config)) {
    throw new RenewalNoticeError('INVALID_CONFIG', 'config must be an object');
  }
  const merged: RenewalNoticeDebouncerConfig = { ...DEFAULT_RENEWAL_NOTICE_CONFIG, ...config };
  if (!Number.isSafeInteger(merged.windowMs) || merged.windowMs < 0 || merged.windowMs > 3_600_000) {
    throw new RenewalNoticeError('INVALID_CONFIG', 'windowMs must be an integer between 0 and 3600000');
  }
  if (!Number.isSafeInteger(merged.maxBatchSize) || merged.maxBatchSize < 1 || merged.maxBatchSize > 1000) {
    throw new RenewalNoticeError('INVALID_CONFIG', 'maxBatchSize must be an integer between 1 and 1000');
  }
  return Object.freeze(merged);
}

export interface RenewalNoticeFlushPlan {
  readonly due: readonly RenewalNoticeWrite[];
  readonly deferred: readonly RenewalNoticeWrite[];
  readonly batches: readonly (readonly RenewalNoticeWrite[])[];
}

/**
 * Pure flush planner: splits pending writes into those due at `nowMs` and
 * those still inside their debounce window, then chunks the due writes into
 * writer-sized batches (stable key order for determinism).
 */
export function planRenewalNoticeFlush(
  pending: readonly RenewalNoticeWrite[],
  nowMs: number,
  config: RenewalNoticeDebouncerConfig = DEFAULT_RENEWAL_NOTICE_CONFIG
): RenewalNoticeFlushPlan {
  const due: RenewalNoticeWrite[] = [];
  const deferred: RenewalNoticeWrite[] = [];
  for (const write of pending) {
    if (write.dueAt <= nowMs) due.push(write);
    else deferred.push(write);
  }
  due.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const batches: (RenewalNoticeWrite[])[] = [];
  for (let index = 0; index < due.length; index += config.maxBatchSize) {
    batches.push(due.slice(index, index + config.maxBatchSize));
  }
  return Object.freeze({
    due: Object.freeze(due),
    deferred: Object.freeze(deferred),
    batches: Object.freeze(batches.map((batch) => Object.freeze(batch))),
  });
}

// ---------------------------------------------------------------------------
// Debouncer
// ---------------------------------------------------------------------------

/**
 * Create an isolated renewal-notice debouncer.
 *
 * `enqueue` never performs I/O; `flush` is the only side-effecting call and it
 * coalesces every pending intent into at most one write per idempotency key.
 */
export function createRenewalNoticeDebouncer(
  options: RenewalNoticeDebouncerOptions
): RenewalNoticeDebouncer {
  if (!isRecord(options) || typeof options.writer?.write !== 'function') {
    throw new RenewalNoticeError('INVALID_CONFIG', 'a writer with a write() function is required');
  }
  const config = validateRenewalNoticeConfig(options.config);
  const metrics: RenewalNoticeMetrics = { ...noopRenewalNoticeMetrics, ...options.metrics };
  const logger: RenewalNoticeLogger = { ...noopRenewalNoticeLogger, ...options.logger };
  const now = options.now ?? (() => Date.now());
  const pending = new Map<string, RenewalNoticeWrite>();

  function enqueue(input: RenewalNoticeInput, atMs?: number): RenewalNoticeEnqueueResult {
    const normalized = validateRenewalNoticeInput(input);
    const key = noticeWriteKey(input);
    const at = typeof atMs === 'number' && Number.isFinite(atMs) ? atMs : now();
    const existing = pending.get(key);
    if (existing !== undefined) {
      if (existing.payloadRevision === normalized.payloadRevision) {
        const updated: RenewalNoticeWrite = Object.freeze({
          ...existing,
          dueAt: Math.max(existing.dueAt, at + config.windowMs),
          coalescedCount: existing.coalescedCount + 1,
        });
        pending.set(key, updated);
        metrics.recordCoalesced(key, updated.coalescedCount);
        return { queued: false, coalesced: true, pending: pending.size };
      }
      const replaced: RenewalNoticeWrite = Object.freeze({
        ...existing,
        payloadRevision: normalized.payloadRevision,
        dueAt: at + config.windowMs,
        coalescedCount: existing.coalescedCount + 1,
      });
      pending.set(key, replaced);
      metrics.recordCoalesced(key, replaced.coalescedCount);
      logger.info('renewal notice revision superseded', { key });
      return { queued: true, coalesced: false, pending: pending.size };
    }
    const write: RenewalNoticeWrite = Object.freeze({
      key,
      subscriptionId: normalized.subscriptionId,
      kind: normalized.kind,
      scheduledFor: normalized.scheduledFor,
      payloadRevision: normalized.payloadRevision,
      ...(normalized.userId === undefined ? {} : { userId: normalized.userId }),
      dueAt: at + config.windowMs,
      enqueuedAt: at,
      coalescedCount: 1,
    });
    pending.set(key, write);
    metrics.recordEnqueued(key);
    return { queued: true, coalesced: false, pending: pending.size };
  }

  async function flush(nowMs?: number): Promise<RenewalNoticeFlushResult> {
    const at = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : now();
    const plan = planRenewalNoticeFlush(Array.from(pending.values()), at, config);
    let written = 0;
    let failed = 0;
    const flushedKeys: string[] = [];
    for (const batch of plan.batches) {
      try {
        const result = await options.writer.write(batch);
        written += typeof result?.written === 'number' ? result.written : batch.length;
        for (const item of batch) flushedKeys.push(item.key);
        metrics.recordFlushed(1, batch.length);
      } catch (error) {
        failed += batch.length;
        const reason = error instanceof Error ? error.message : String(error);
        logger.warn('renewal notice write failed; entries stay pending', { reason, batch: batch.length });
        for (const item of batch) metrics.recordWriteFailed(item.key, reason);
      }
    }
    for (const key of flushedKeys) pending.delete(key);
    return Object.freeze({
      written,
      batches: plan.batches.length,
      deferred: plan.deferred.length,
      failed,
    });
  }

  return Object.freeze({
    enqueue,
    flush,
    pendingCount(): number {
      return pending.size;
    },
    snapshot(): readonly RenewalNoticeWrite[] {
      return Object.freeze(Array.from(pending.values()));
    },
  });
}
