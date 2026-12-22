/**
 * packages/subscriptions/cancel_reason/index.ts
 *
 * Debounced cancel-reason stream (issue #2466).
 *
 * The cancel flow emits a reason update on every keystroke / toggle. This
 * module collapses a burst of updates for one (subscriptionId, userId) key into
 * a single trailing emission after `waitMs` of quiet, capped by `maxWaitMs` so
 * continuous edits still flush. Terminal updates, `flush()`, `flushAll()` and
 * `dispose()` flush immediately.
 *
 * Design rules:
 *  - Pure and framework-free: no I/O, no ambient timers. The scheduler, clock
 *    and publish sink are injected so tests are fully deterministic.
 *  - Reason validation reuses the cancel-flow schema
 *    (`validateCancelReasonPayload`): known codes only, comment trimmed and
 *    capped at 280 characters.
 *  - Every rejection is a typed `CancelReasonDebounceError` with a stable code.
 *  - Failure modes: publish failures keep the latest value and re-arm a bounded
 *    retry (a newer value supersedes it); out-of-order sequences are dropped;
 *    the number of pending keys is bounded (oldest key is flushed first).
 *  - Metrics, logger and tracer hooks are optional and default to no-ops.
 */

import {
  CancelReasonCodecError,
  validateCancelReasonPayload,
  type CancelReasonPayload,
} from '../../../apps/mobile/src/screens/cancel_reason';

export type { CancelReasonPayload };

// ---------------------------------------------------------------------------
// Contracts
// ---------------------------------------------------------------------------

/** Event type emitted on the pub-sub stream for a debounced reason update. */
export const CANCEL_REASON_UPDATED_EVENT = 'subscription.cancel_reason.updated' as const;

/** Stable metric names emitted by the debouncer. */
export const CANCEL_REASON_DEBOUNCE_METRICS = Object.freeze({
  RECEIVED: 'cancel_reason.debounce.received',
  COALESCED: 'cancel_reason.debounce.coalesced',
  EMITTED: 'cancel_reason.debounce.emitted',
  DROPPED_STALE: 'cancel_reason.debounce.dropped_stale',
  REJECTED: 'cancel_reason.debounce.rejected',
  PUBLISH_FAILURES: 'cancel_reason.debounce.publish_failures',
  DROPPED_EXHAUSTED: 'cancel_reason.debounce.dropped_exhausted',
  PENDING_KEYS: 'cancel_reason.debounce.pending_keys',
});

export const DEFAULT_CANCEL_REASON_DEBOUNCE = Object.freeze({
  waitMs: 750,
  maxWaitMs: 5_000,
  maxPendingKeys: 10_000,
  maxTrackedKeys: 50_000,
  maxRetries: 3,
  retryDelayMs: 1_000,
});

export type CancelReasonDebounceErrorCode =
  | 'INVALID_CONFIG'
  | 'INVALID_UPDATE'
  | 'INVALID_REASON'
  | 'DISPOSED';

export class CancelReasonDebounceError extends Error {
  readonly code: CancelReasonDebounceErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: CancelReasonDebounceErrorCode,
    message: string,
    details: Readonly<Record<string, unknown>> = {}
  ) {
    super(message);
    this.name = 'CancelReasonDebounceError';
    this.code = code;
    this.details = details;
  }
}

export type CancelReasonFlushCause =
  | 'quiet'
  | 'max_wait'
  | 'terminal'
  | 'manual'
  | 'flush_all'
  | 'dispose'
  | 'backpressure'
  | 'retry';

/** Raw reason as sent by the client: a bare code or a cancel-flow payload. */
export type CancelReasonInput =
  | string
  | { reason: string; planId?: string; comment?: string; rating?: number };

/** One client-side edit of the cancellation reason. */
export interface CancelReasonUpdate {
  readonly subscriptionId: string;
  readonly userId: string;
  /** Client-assigned, strictly increasing per key. Older or equal values are dropped. */
  readonly sequence: number;
  readonly reason: CancelReasonInput;
  /** Cancel confirmed: flush immediately instead of debouncing. */
  readonly terminal?: boolean;
}

export interface CancelReasonUpdatedPayload {
  readonly subscriptionId: string;
  readonly userId: string;
  readonly sequence: number;
  readonly reason: CancelReasonPayload;
  /** Number of client updates collapsed into this emission. */
  readonly coalescedCount: number;
  readonly firstReceivedAt: string;
  readonly cause: CancelReasonFlushCause;
  /** 1 for the first publish attempt, incremented on each retry. */
  readonly attempt: number;
}

/** Envelope-compatible with `DomainEvent` in backend/src/events/bus.ts. */
export interface CancelReasonUpdatedEvent {
  readonly id: string;
  readonly type: typeof CANCEL_REASON_UPDATED_EVENT;
  readonly occurredAt: string;
  readonly aggregateId: string;
  readonly payload: CancelReasonUpdatedPayload;
}

export type CancelReasonPublish = (event: CancelReasonUpdatedEvent) => void | Promise<void>;

/** setTimeout/clearTimeout-like scheduler. */
export interface DebounceScheduler {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemDebounceScheduler: DebounceScheduler = Object.freeze({
  setTimeout: (callback: () => void, ms: number): unknown => setTimeout(callback, ms),
  clearTimeout: (handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>),
});

export interface CancelReasonDebounceMetrics {
  increment(name: string, value?: number, tags?: Record<string, string>): void;
  gauge(name: string, value: number, tags?: Record<string, string>): void;
}

export interface CancelReasonDebounceLogger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface CancelReasonFlushSpan {
  readonly key: string;
  readonly cause: CancelReasonFlushCause;
  readonly coalescedCount: number;
  readonly attempt: number;
  readonly durationMs: number;
  readonly status: 'ok' | 'error';
  readonly error?: string;
}

export interface CancelReasonDebounceTracer {
  onFlush?(span: CancelReasonFlushSpan): void;
}

export interface CancelReasonDebouncerOptions {
  readonly publish: CancelReasonPublish;
  readonly waitMs?: number;
  readonly maxWaitMs?: number;
  readonly maxPendingKeys?: number;
  /** Keys whose last sequence is remembered for stale detection (LRU). */
  readonly maxTrackedKeys?: number;
  readonly maxRetries?: number;
  readonly retryDelayMs?: number;
  readonly scheduler?: DebounceScheduler;
  readonly clock?: () => number;
  readonly eventId?: (payload: CancelReasonUpdatedPayload) => string;
  readonly validate?: (input: unknown) => CancelReasonPayload;
  readonly metrics?: Partial<CancelReasonDebounceMetrics>;
  readonly logger?: Partial<CancelReasonDebounceLogger>;
  readonly tracer?: CancelReasonDebounceTracer;
}

export interface CancelReasonSubmitResult {
  readonly key: string;
  readonly status: 'scheduled' | 'coalesced' | 'stale' | 'flushing';
}

export interface CancelReasonDebounceStats {
  readonly received: number;
  readonly coalesced: number;
  readonly emitted: number;
  readonly droppedStale: number;
  readonly rejected: number;
  readonly publishFailures: number;
  readonly droppedExhausted: number;
  readonly pendingKeys: number;
}

export interface CancelReasonDebouncer {
  submit(update: CancelReasonUpdate): CancelReasonSubmitResult;
  /** Flush one key, or every key of a subscription when `userId` is omitted. Resolves to emissions published. */
  flush(subscriptionId: string, userId?: string, cause?: CancelReasonFlushCause): Promise<number>;
  flushAll(): Promise<number>;
  /** Flush everything, cancel timers and reject further submits. */
  dispose(): Promise<number>;
  /** Resolve once no publish is in flight. */
  whenIdle(): Promise<void>;
  pendingCount(): number;
  stats(): CancelReasonDebounceStats;
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

interface PendingEntry {
  readonly key: string;
  readonly subscriptionId: string;
  readonly userId: string;
  payload: CancelReasonPayload;
  sequence: number;
  firstReceivedAt: number;
  count: number;
  retries: number;
  timer: unknown;
}

const noop = (): void => {};

/** Stable, collision-free key for a (subscriptionId, userId) pair. */
export function cancelReasonKey(subscriptionId: string, userId: string): string {
  return JSON.stringify([subscriptionId, userId]);
}

function assertInt(name: string, value: unknown, min: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw new CancelReasonDebounceError('INVALID_CONFIG', `${name} must be an integer >= ${min}`, {
      [name]: value,
    });
  }
  return value;
}

function isNonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function createCancelReasonDebouncer(
  options: CancelReasonDebouncerOptions
): CancelReasonDebouncer {
  if (!options || typeof options.publish !== 'function') {
    throw new CancelReasonDebounceError('INVALID_CONFIG', 'publish must be a function');
  }
  const d = DEFAULT_CANCEL_REASON_DEBOUNCE;
  const waitMs = assertInt('waitMs', options.waitMs ?? d.waitMs, 1);
  const maxWaitMs = assertInt('maxWaitMs', options.maxWaitMs ?? d.maxWaitMs, waitMs);
  const maxPendingKeys = assertInt('maxPendingKeys', options.maxPendingKeys ?? d.maxPendingKeys, 1);
  const maxTrackedKeys = assertInt(
    'maxTrackedKeys',
    options.maxTrackedKeys ?? Math.max(d.maxTrackedKeys, maxPendingKeys),
    maxPendingKeys
  );
  const maxRetries = assertInt('maxRetries', options.maxRetries ?? d.maxRetries, 0);
  const retryDelayMs = assertInt('retryDelayMs', options.retryDelayMs ?? d.retryDelayMs, 0);
  const publish = options.publish;
  const scheduler = options.scheduler ?? systemDebounceScheduler;
  const clock = options.clock ?? Date.now;
  const validate = options.validate ?? validateCancelReasonPayload;
  const eventId =
    options.eventId ??
    ((p: CancelReasonUpdatedPayload) => `cancel_reason:${p.subscriptionId}:${p.userId}:${p.sequence}`);
  const metrics: CancelReasonDebounceMetrics = { increment: noop, gauge: noop, ...options.metrics };
  const logger: CancelReasonDebounceLogger = {
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    ...options.logger,
  };
  const tracer: CancelReasonDebounceTracer = options.tracer ?? {};
  const M = CANCEL_REASON_DEBOUNCE_METRICS;

  const pending = new Map<string, PendingEntry>();
  const highWater = new Map<string, number>();
  const inflight = new Set<Promise<boolean>>();
  const counters = {
    received: 0,
    coalesced: 0,
    emitted: 0,
    droppedStale: 0,
    rejected: 0,
    publishFailures: 0,
    droppedExhausted: 0,
  };
  let disposed = false;

  function count(counter: keyof typeof counters, name: string, tags?: Record<string, string>): void {
    counters[counter] += 1;
    metrics.increment(name, 1, tags);
  }

  function reportPending(): void {
    metrics.gauge(M.PENDING_KEYS, pending.size);
  }

  function reject(
    code: CancelReasonDebounceErrorCode,
    message: string,
    details: Record<string, unknown> = {}
  ): never {
    count('rejected', M.REJECTED, { code });
    logger.warn('cancel_reason.update_rejected', { code, message, ...details });
    throw new CancelReasonDebounceError(code, message, details);
  }

  function track(promise: Promise<boolean>): Promise<boolean> {
    inflight.add(promise);
    const done = (): void => {
      inflight.delete(promise);
    };
    promise.then(done, done);
    return promise;
  }

  function arm(entry: PendingEntry, delay: number, cause: CancelReasonFlushCause): void {
    if (entry.timer !== undefined) scheduler.clearTimeout(entry.timer);
    entry.timer = scheduler.setTimeout(() => {
      entry.timer = undefined;
      track(emit(entry, cause));
    }, delay);
  }

  function schedule(entry: PendingEntry): void {
    const untilCap = entry.firstReceivedAt + maxWaitMs - clock();
    if (untilCap <= waitMs) arm(entry, Math.max(0, untilCap), 'max_wait');
    else arm(entry, waitMs, 'quiet');
  }

  /** Bound memory: flush the oldest pending key(s) before admitting a new one. */
  function makeRoom(): void {
    while (pending.size >= maxPendingKeys) {
      const oldest = pending.values().next().value as PendingEntry;
      logger.warn('cancel_reason.backpressure_flush', { key: oldest.key, pending: pending.size });
      track(emit(oldest, 'backpressure'));
    }
  }

  function remember(key: string, sequence: number): void {
    highWater.delete(key);
    highWater.set(key, sequence);
    if (highWater.size > maxTrackedKeys) {
      highWater.delete(highWater.keys().next().value as string);
    }
  }

  function retryOrDrop(entry: PendingEntry, message: string): void {
    if (pending.has(entry.key)) {
      logger.info('cancel_reason.publish_superseded', { key: entry.key, sequence: entry.sequence });
      return;
    }
    if (disposed || entry.retries >= maxRetries) {
      count('droppedExhausted', M.DROPPED_EXHAUSTED);
      logger.error('cancel_reason.publish_dropped', {
        key: entry.key,
        sequence: entry.sequence,
        retries: entry.retries,
        message,
      });
      return;
    }
    entry.retries += 1;
    makeRoom();
    pending.set(entry.key, entry);
    reportPending();
    arm(entry, retryDelayMs, 'retry');
  }

  /** Remove the entry synchronously, then publish. Never rejects. */
  async function emit(entry: PendingEntry, cause: CancelReasonFlushCause): Promise<boolean> {
    if (pending.get(entry.key) !== entry) return false;
    pending.delete(entry.key);
    if (entry.timer !== undefined) {
      scheduler.clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    reportPending();
    const started = clock();
    const payload: CancelReasonUpdatedPayload = Object.freeze({
      subscriptionId: entry.subscriptionId,
      userId: entry.userId,
      sequence: entry.sequence,
      reason: entry.payload,
      coalescedCount: entry.count,
      firstReceivedAt: new Date(entry.firstReceivedAt).toISOString(),
      cause,
      attempt: entry.retries + 1,
    });
    const event: CancelReasonUpdatedEvent = Object.freeze({
      id: eventId(payload),
      type: CANCEL_REASON_UPDATED_EVENT,
      occurredAt: new Date(started).toISOString(),
      aggregateId: entry.subscriptionId,
      payload,
    });
    const span = { key: entry.key, cause, coalescedCount: entry.count, attempt: payload.attempt };
    try {
      await publish(event);
      count('emitted', M.EMITTED, { cause });
      logger.debug('cancel_reason.emitted', { ...span, eventId: event.id });
      tracer.onFlush?.({ ...span, durationMs: Math.max(0, clock() - started), status: 'ok' });
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      count('publishFailures', M.PUBLISH_FAILURES, { cause });
      logger.error('cancel_reason.publish_failed', { ...span, eventId: event.id, message });
      tracer.onFlush?.({
        ...span,
        durationMs: Math.max(0, clock() - started),
        status: 'error',
        error: message,
      });
      retryOrDrop(entry, message);
      return false;
    }
  }

  function submit(update: CancelReasonUpdate): CancelReasonSubmitResult {
    if (disposed) throw new CancelReasonDebounceError('DISPOSED', 'debouncer has been disposed');
    count('received', M.RECEIVED);
    if (!update || typeof update !== 'object') reject('INVALID_UPDATE', 'update must be an object');
    const { subscriptionId, userId, sequence } = update;
    if (!isNonEmpty(subscriptionId)) reject('INVALID_UPDATE', 'subscriptionId is required');
    if (!isNonEmpty(userId)) reject('INVALID_UPDATE', 'userId is required');
    if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 0) {
      reject('INVALID_UPDATE', 'sequence must be a non-negative integer', { sequence });
    }
    let payload: CancelReasonPayload;
    try {
      const raw = update.reason;
      payload = validate(typeof raw === 'string' ? { reason: raw.trim() } : raw);
    } catch (error) {
      reject('INVALID_REASON', error instanceof Error ? error.message : String(error), {
        codecCode: error instanceof CancelReasonCodecError ? error.code : undefined,
      });
    }

    const key = cancelReasonKey(subscriptionId, userId);
    const last = highWater.get(key);
    if (last !== undefined && sequence <= last) {
      count('droppedStale', M.DROPPED_STALE);
      logger.warn('cancel_reason.stale_update_dropped', { key, sequence, last });
      // A late "cancel confirmed" still must not leave the newer value waiting.
      const current = pending.get(key);
      if (update.terminal === true && current) track(emit(current, 'terminal'));
      return { key, status: 'stale' };
    }
    remember(key, sequence);

    let entry = pending.get(key);
    let status: CancelReasonSubmitResult['status'];
    if (entry) {
      entry.payload = payload;
      entry.sequence = sequence;
      entry.count += 1;
      entry.retries = 0;
      count('coalesced', M.COALESCED);
      status = 'coalesced';
    } else {
      makeRoom();
      entry = {
        key,
        subscriptionId,
        userId,
        payload,
        sequence,
        firstReceivedAt: clock(),
        count: 1,
        retries: 0,
        timer: undefined,
      };
      pending.set(key, entry);
      reportPending();
      status = 'scheduled';
    }

    if (update.terminal === true) {
      track(emit(entry, 'terminal'));
      return { key, status: 'flushing' };
    }
    schedule(entry);
    return { key, status };
  }

  function flushEntries(entries: PendingEntry[], cause: CancelReasonFlushCause): Promise<number> {
    return Promise.all(entries.map((entry) => track(emit(entry, cause)))).then(
      (results) => results.filter(Boolean).length
    );
  }

  function flush(
    subscriptionId: string,
    userId?: string,
    cause: CancelReasonFlushCause = 'manual'
  ): Promise<number> {
    if (userId !== undefined) {
      const entry = pending.get(cancelReasonKey(subscriptionId, userId));
      return flushEntries(entry ? [entry] : [], cause);
    }
    const matches = [...pending.values()].filter((e) => e.subscriptionId === subscriptionId);
    return flushEntries(matches, cause);
  }

  async function whenIdle(): Promise<void> {
    while (inflight.size > 0) await Promise.all([...inflight]);
  }

  async function dispose(): Promise<number> {
    disposed = true;
    const flushed = await flushEntries([...pending.values()], 'dispose');
    await whenIdle();
    return flushed;
  }

  return Object.freeze({
    submit,
    flush,
    flushAll: () => flushEntries([...pending.values()], 'flush_all'),
    dispose,
    whenIdle,
    pendingCount: () => pending.size,
    stats: (): CancelReasonDebounceStats =>
      Object.freeze({ ...counters, pendingKeys: pending.size }),
  });
}
