/**
 * backend/src/services/audit.ts
 *
 * Append-only audit log writer service with tamper-evident SHA-256 hash
 * chaining (`../lib/tamperChain`) and configurable batched persistence flush
 * (issues #2273, #2263).
 *
 * Design guarantees:
 *  - Strictly append-only: callers never mutate or delete entries, and the
 *    service owns the monotonic sequence counter and chain head hash.
 *  - Zero sequence gaps under backpressure: buffer capacity and writer lifecycle
 *    checks run BEFORE sealing an event into the hash chain.
 *  - Durable ordering across retries: entries sealed into the pending buffer
 *    flush in exact `seq` order via `store.appendBatch` (or sequential
 *    `store.append`), and unpersisted entries remain queued on transient I/O
 *    errors so retries preserve chain continuity.
 *  - Every append, buffer enqueue, batch flush, integrity check, and failure
 *    emits structured logs, metrics, and optional trace spans.
 */

import {
  type AuditEventInput,
  type ChainVerificationReport,
  type SealedAuditEntry,
  type TamperChainConfig,
  createTamperChain,
  verifyChain,
} from '../lib/tamperChain.ts';

export type AuditAction =
  | 'role.grant'
  | 'role.revoke'
  | 'key.rotate'
  | 'user.suspend'
  | 'user.delete'
  | 'settings.update'
  | 'permission.change'
  | 'export.create'
  | 'webhook.rotate'
  | 'billing.override';

export type AuditWriterErrorCode =
  | 'INVALID_BATCH_CONFIG'
  | 'INVALID_AUDIT_EVENT'
  | 'BUFFER_OVERFLOW'
  | 'WRITER_CLOSED'
  | 'FLUSH_FAILED';

export class AuditWriterError extends Error {
  readonly code: AuditWriterErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: AuditWriterErrorCode,
    message: string,
    details: Readonly<Record<string, unknown>> = {},
    cause?: unknown
  ) {
    super(message);
    this.name = 'AuditWriterError';
    this.code = code;
    this.details = details;
    if (cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = cause;
    }
    Object.setPrototypeOf(this, AuditWriterError.prototype);
  }
}

export interface AuditRecordInput extends AuditEventInput {
  /** Strongly typed admin action. Overrides free-form `action` when provided. */
  kind?: AuditAction;
}

/** Minimal append-only persistence adapter with optional native batch write. */
export interface AuditStore {
  /** Persist a single sealed entry atomically. */
  append(entry: SealedAuditEntry): Promise<void>;
  /** Optional atomic batch append for high-throughput buffered flushes. */
  appendBatch?(entries: readonly SealedAuditEntry[]): Promise<void>;
  /** Load all sealed entries in append order for verification or hydration. */
  loadAll(): Promise<readonly SealedAuditEntry[]>;
  /** Load the last N sealed entries (for head checkpointing). Optional. */
  loadLast?(n: number): Promise<readonly SealedAuditEntry[]>;
}

export interface AuditMetrics {
  increment?(name: string, labels?: Record<string, string>): void;
  observe?(name: string, value: number, labels?: Record<string, string>): void;
}

export interface AuditLogger {
  info?(message: string, fields?: Record<string, unknown>): void;
  warn?(message: string, fields?: Record<string, unknown>): void;
  error?(message: string, fields?: Record<string, unknown>): void;
}

export interface AuditTraceSpan {
  setAttribute?(key: string, value: string | number | boolean): void;
  recordException?(error: unknown): void;
  end(): void;
}

export interface AuditTracer {
  startSpan(name: string, attributes?: Record<string, string | number | boolean>): AuditTraceSpan;
}

export interface AuditBatchConfig {
  /**
   * Auto-flush threshold for `record()`. Defaults to `1` (immediate write-through)
   * so existing synchronous callers remain durable by default; set `> 1` to
   * coalesce writes into batched flushes.
   */
  batchSize?: number;
  /** Maximum entries written per store batch call during `flush()`. */
  maxFlushChunkSize?: number;
  /** Hard cap on unpersisted buffered entries before rejecting with BUFFER_OVERFLOW. */
  maxBufferSize?: number;
  /** Optional periodic background flush interval in milliseconds (`0` disables timer). */
  flushIntervalMs?: number;
  /** Flush pending buffered entries automatically before `verifyIntegrity()` runs. */
  flushOnVerify?: boolean;
}

export interface AuditServiceConfig {
  store: AuditStore;
  chain?: TamperChainConfig;
  batch?: AuditBatchConfig;
  metrics?: AuditMetrics;
  logger?: AuditLogger;
  tracer?: AuditTracer;
  /** Optional deterministic clock (ms) for flush latency metrics. */
  nowMs?: () => number;
  /** When true, `verifyIntegrity` throws on tampering instead of returning a report. */
  strict?: boolean;
}

export interface RecordResult {
  entry: SealedAuditEntry;
  /** True when the entry has been durably written to the backing store. */
  persisted: boolean;
  /** True when the entry remains buffered in memory awaiting batched flush. */
  buffered: boolean;
  /** Current depth of the in-memory pending buffer after this operation. */
  pendingCount: number;
}

export interface AuditFlushOptions {
  /** Optional cap on the number of chunks flushed in a single `flush()` call. */
  maxBatches?: number;
}

export interface AuditFlushResult {
  readonly flushed: number;
  readonly batches: number;
  readonly pending: number;
  readonly headHash: string;
  readonly durationMs: number;
}

export interface AuditLogService {
  /** Seal an action and auto-flush once `batchSize` buffered entries accumulate. */
  record(input: AuditRecordInput): Promise<RecordResult>;
  /** Seal and append an action strictly to the in-memory batch queue without auto-flushing. */
  enqueue(input: AuditRecordInput): Promise<RecordResult>;
  /** Drain buffered entries to the backing store in bounded ordered batches. */
  flush(options?: AuditFlushOptions): Promise<AuditFlushResult>;
  /** Flush remaining entries and close the writer against further appends. */
  close(): Promise<AuditFlushResult>;
  /** Verify the persisted log chain in full (flushing pending entries first by default). */
  verifyIntegrity(): Promise<ChainVerificationReport>;
  /** Current in-memory chain head hash. */
  head(): string;
  /** Total entries sealed across hydrated + active session records. */
  sealedCount(): number;
  /** Number of sealed entries currently buffered in memory awaiting flush. */
  pendingCount(): number;
  /** Number of sealed entries confirmed persisted in the store. */
  persistedCount(): number;
  /** Whether `close()` has completed. */
  isClosed(): boolean;
}

interface NormalizedBatchConfig {
  readonly batchSize: number;
  readonly maxFlushChunkSize: number;
  readonly maxBufferSize: number;
  readonly flushIntervalMs: number;
  readonly flushOnVerify: boolean;
}

function normalizeBatchConfig(batch?: AuditBatchConfig): NormalizedBatchConfig {
  const batchSize = batch?.batchSize ?? 1;
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new AuditWriterError('INVALID_BATCH_CONFIG', 'batchSize must be a positive integer', {
      batchSize,
    });
  }
  const maxFlushChunkSize = batch?.maxFlushChunkSize ?? (batchSize > 1 ? batchSize : 100);
  if (!Number.isInteger(maxFlushChunkSize) || maxFlushChunkSize < 1) {
    throw new AuditWriterError(
      'INVALID_BATCH_CONFIG',
      'maxFlushChunkSize must be a positive integer',
      { maxFlushChunkSize }
    );
  }
  const maxBufferSize = batch?.maxBufferSize ?? Math.max(1000, batchSize * 10);
  if (!Number.isInteger(maxBufferSize) || maxBufferSize < batchSize) {
    throw new AuditWriterError(
      'INVALID_BATCH_CONFIG',
      'maxBufferSize must be an integer >= batchSize',
      { maxBufferSize, batchSize }
    );
  }
  const flushIntervalMs = batch?.flushIntervalMs ?? 0;
  if (!Number.isInteger(flushIntervalMs) || flushIntervalMs < 0) {
    throw new AuditWriterError(
      'INVALID_BATCH_CONFIG',
      'flushIntervalMs must be a non-negative integer',
      { flushIntervalMs }
    );
  }
  return Object.freeze({
    batchSize,
    maxFlushChunkSize,
    maxBufferSize,
    flushIntervalMs,
    flushOnVerify: batch?.flushOnVerify ?? true,
  });
}

function validateEventInput(input: AuditRecordInput): AuditEventInput {
  const action = (input.kind ?? input.action ?? '').trim();
  const actor = (input.actor ?? '').trim();
  const timestamp = (input.timestamp ?? '').trim();
  if (!actor) {
    throw new AuditWriterError('INVALID_AUDIT_EVENT', 'actor must be a non-empty string');
  }
  if (!action) {
    throw new AuditWriterError('INVALID_AUDIT_EVENT', 'action must be a non-empty string');
  }
  if (!timestamp) {
    throw new AuditWriterError('INVALID_AUDIT_EVENT', 'timestamp must be a non-empty string');
  }
  return {
    actor,
    action,
    resource: input.resource,
    timestamp,
    metadata: input.metadata,
  };
}

/**
 * Create an append-only audit log writer backed by a tamper-evident hash chain
 * and configurable batched flush queue.
 */
export function createAuditLogService(config: AuditServiceConfig): AuditLogService {
  const { store, strict = false } = config;
  const batchCfg = normalizeBatchConfig(config.batch);
  const metrics = config.metrics;
  const logger = config.logger;
  const tracer = config.tracer;
  const nowMs = config.nowMs ?? (() => Date.now());
  const chain = createTamperChain(config.chain, { metrics, logger });

  const pendingBuffer: SealedAuditEntry[] = [];
  let hydrated = false;
  let persistedTotal = 0;
  let closed = false;
  let serialQueue: Promise<unknown> = Promise.resolve();
  let timer: ReturnType<typeof setInterval> | null = null;

  function enqueueSerial<T>(work: () => Promise<T>): Promise<T> {
    const next = serialQueue.then(work, work);
    serialQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  async function hydrateUnlocked(): Promise<void> {
    if (hydrated) return;
    const existing = await store.loadAll();
    if (existing.length > 0) {
      for (const e of existing) {
        chain.append({
          actor: e.actor,
          action: e.action,
          resource: e.resource,
          timestamp: e.timestamp,
          metadata: e.metadata,
        });
      }
      persistedTotal = existing.length;
    }
    hydrated = true;
  }

  async function flushChunk(chunk: readonly SealedAuditEntry[]): Promise<number> {
    if (typeof store.appendBatch === 'function') {
      await store.appendBatch(chunk);
      return chunk.length;
    }
    let count = 0;
    for (const entry of chunk) {
      try {
        await store.append(entry);
        count += 1;
      } catch (err) {
        if (count > 0) {
          pendingBuffer.splice(0, count);
          persistedTotal += count;
        }
        throw err;
      }
    }
    return count;
  }

  async function flushUnlocked(options?: AuditFlushOptions): Promise<AuditFlushResult> {
    await hydrateUnlocked();
    const startedAt = nowMs();
    const span = tracer?.startSpan('audit.flush', {
      pendingBefore: pendingBuffer.length,
      chunkSize: batchCfg.maxFlushChunkSize,
    });
    const maxBatches = options?.maxBatches ?? Number.POSITIVE_INFINITY;
    let flushed = 0;
    let batches = 0;

    try {
      while (pendingBuffer.length > 0 && batches < maxBatches) {
        const chunk = pendingBuffer.slice(0, batchCfg.maxFlushChunkSize);
        const committed = await flushChunk(chunk);
        pendingBuffer.splice(0, committed);
        persistedTotal += committed;
        flushed += committed;
        batches += 1;
        metrics?.increment?.('audit.flush.batch.total');
        metrics?.observe?.('audit.flush.batch.size', committed);
      }
      const durationMs = Math.max(0, nowMs() - startedAt);
      if (flushed > 0) {
        metrics?.increment?.('audit.flush.total');
        metrics?.observe?.('audit.flush.entries', flushed);
        metrics?.observe?.('audit.flush.duration_ms', durationMs);
        logger?.info?.('audit.flush.completed', {
          flushed,
          batches,
          pending: pendingBuffer.length,
          headHash: chain.head(),
          durationMs,
        });
      }
      metrics?.observe?.('audit.buffer.depth', pendingBuffer.length);
      span?.setAttribute?.('flushed', flushed);
      span?.setAttribute?.('pendingAfter', pendingBuffer.length);
      return Object.freeze({
        flushed,
        batches,
        pending: pendingBuffer.length,
        headHash: chain.head(),
        durationMs,
      });
    } catch (err) {
      metrics?.increment?.('audit.flush.failure');
      logger?.error?.('audit.flush.failed', {
        flushedBeforeError: flushed,
        pending: pendingBuffer.length,
        error: err instanceof Error ? err.message : String(err),
      });
      span?.recordException?.(err);
      throw new AuditWriterError(
        'FLUSH_FAILED',
        `audit batch flush failed: ${err instanceof Error ? err.message : String(err)}`,
        { flushedBeforeError: flushed, pending: pendingBuffer.length },
        err
      );
    } finally {
      span?.end();
    }
  }

  async function appendUnlocked(input: AuditRecordInput, autoFlush: boolean): Promise<RecordResult> {
    if (closed) {
      metrics?.increment?.('audit.writer.rejected_closed');
      throw new AuditWriterError('WRITER_CLOSED', 'cannot append to a closed audit log writer');
    }
    await hydrateUnlocked();
    const effective = validateEventInput(input);

    if (pendingBuffer.length >= batchCfg.maxBufferSize) {
      metrics?.increment?.('audit.buffer.overflow');
      logger?.warn?.('audit.buffer.overflow', {
        pending: pendingBuffer.length,
        maxBufferSize: batchCfg.maxBufferSize,
        action: effective.action,
      });
      throw new AuditWriterError(
        'BUFFER_OVERFLOW',
        `audit pending buffer full (${pendingBuffer.length}/${batchCfg.maxBufferSize})`,
        { pending: pendingBuffer.length, maxBufferSize: batchCfg.maxBufferSize }
      );
    }

    const entry = chain.append(effective);
    pendingBuffer.push(entry);
    metrics?.increment?.('audit.record.total', { action: entry.action });
    metrics?.increment?.('audit.buffer.enqueued', { action: entry.action });
    metrics?.observe?.('audit.buffer.depth', pendingBuffer.length);
    logger?.info?.('audit.record.sealed', {
      seq: entry.seq,
      actor: entry.actor,
      action: entry.action,
      buffered: true,
    });

    if (autoFlush && pendingBuffer.length >= batchCfg.batchSize) {
      await flushUnlocked();
      return {
        entry,
        persisted: !pendingBuffer.some((p) => p.seq === entry.seq),
        buffered: false,
        pendingCount: pendingBuffer.length,
      };
    }

    return {
      entry,
      persisted: false,
      buffered: true,
      pendingCount: pendingBuffer.length,
    };
  }

  if (batchCfg.flushIntervalMs > 0) {
    timer = setInterval(() => {
      if (!closed && pendingBuffer.length > 0) {
        void enqueueSerial(() => flushUnlocked()).catch(() => undefined);
      }
    }, batchCfg.flushIntervalMs);
    timer.unref?.();
  }

  return {
    record(input: AuditRecordInput): Promise<RecordResult> {
      return enqueueSerial(() => appendUnlocked(input, true));
    },

    enqueue(input: AuditRecordInput): Promise<RecordResult> {
      return enqueueSerial(() => appendUnlocked(input, false));
    },

    flush(options?: AuditFlushOptions): Promise<AuditFlushResult> {
      return enqueueSerial(() => flushUnlocked(options));
    },

    close(): Promise<AuditFlushResult> {
      return enqueueSerial(async () => {
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
        const res = await flushUnlocked();
        closed = true;
        metrics?.increment?.('audit.writer.closed');
        logger?.info?.('audit.writer.closed', {
          persistedTotal,
          headHash: chain.head(),
        });
        return res;
      });
    },

    verifyIntegrity(): Promise<ChainVerificationReport> {
      return enqueueSerial(async () => {
        await hydrateUnlocked();
        if (batchCfg.flushOnVerify && pendingBuffer.length > 0) {
          await flushUnlocked();
        }
        const persisted = await store.loadAll();
        const report = verifyChain(persisted, config.chain, { metrics, logger });
        metrics?.observe?.('audit.integrity.issues', report.issues.length);
        if (!report.valid) {
          logger?.warn?.('audit.integrity.violation', {
            issues: report.issues.length,
            headHash: report.headHash,
          });
          if (strict) {
            throw new Error(`audit log tampering detected: ${report.issues.length} issue(s)`);
          }
        } else {
          logger?.info?.('audit.integrity.ok', { entries: report.entriesChecked });
        }
        return report;
      });
    },

    head(): string {
      return chain.head();
    },

    sealedCount(): number {
      return chain.length();
    },

    pendingCount(): number {
      return pendingBuffer.length;
    },

    persistedCount(): number {
      return persistedTotal;
    },

    isClosed(): boolean {
      return closed;
    },
  };
}

export interface InMemoryAuditStore extends AuditStore {
  batchWriteCount(): number;
}

/** Convenience append-only in-memory store with native batch support for tests and dev. */
export function createInMemoryAuditStore(
  seed: readonly SealedAuditEntry[] = []
): InMemoryAuditStore {
  const rows: SealedAuditEntry[] = seed.map((e) => ({ ...e }));
  let batchCalls = 0;

  return {
    async append(entry: SealedAuditEntry): Promise<void> {
      rows.push({ ...entry });
    },
    async appendBatch(entries: readonly SealedAuditEntry[]): Promise<void> {
      batchCalls += 1;
      for (const entry of entries) {
        rows.push({ ...entry });
      }
    },
    async loadAll(): Promise<readonly SealedAuditEntry[]> {
      return rows.map((e) => ({ ...e }));
    },
    async loadLast(n: number): Promise<readonly SealedAuditEntry[]> {
      return rows.slice(-n).map((e) => ({ ...e }));
    },
    batchWriteCount(): number {
      return batchCalls;
    },
  };
}
