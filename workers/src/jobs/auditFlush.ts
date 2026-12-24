/**
 * workers/src/jobs/auditFlush.ts
 *
 * Issue #2263 — worker job for draining the append-only audit writer's
 * in-memory buffer to durable storage in bounded, retry-resilient batches.
 *
 * Features:
 *  - Optional distributed lease acquisition so concurrent worker ticks do not
 *    contend on the same writer buffer.
 *  - Bounded `maxBatchesPerRun` drain loop to prevent worker starvation under
 *    heavy audit bursts while reporting remaining backlog accurately.
 *  - Deterministic exponential backoff retries on transient persistence errors,
 *    with optional dead-letter notification when retries are exhausted.
 *  - Full observability hooks (metrics + structured logs).
 */

import type {
  AuditFlushResult,
  AuditLogService,
  AuditLogger,
  AuditMetrics,
} from '../../../backend/src/services/audit';

export type AuditFlushJobStatus =
  'idle' | 'flushed' | 'backlog_remaining' | 'lease_skipped' | 'failed';

export interface AuditFlushLeaseStore {
  acquire(key: string, ownerId: string, ttlMs: number): Promise<boolean>;
  release(key: string, ownerId: string): Promise<void>;
}

export interface AuditFlushDeadLetterContext {
  readonly jobName: string;
  readonly attempts: number;
  readonly pendingRemaining: number;
  readonly flushedBeforeFailure: number;
  readonly errorMessage: string;
}

export interface AuditFlushJobConfig {
  /** Bounded chunks flushed per worker invocation (default: 10). */
  maxBatchesPerRun?: number;
  /** Maximum retry attempts on transient store failure (default: 3). */
  maxRetries?: number;
  /** Base exponential backoff delay in milliseconds (default: 100). */
  baseBackoffMs?: number;
  /** Cap on computed retry delay in milliseconds (default: 2000). */
  maxBackoffMs?: number;
  /** Distributed lease key (default: 'audit-flush:global'). */
  leaseKey?: string;
  /** Worker owner identifier for lease acquisition. */
  workerId?: string;
  /** Lease TTL in milliseconds (default: 15000). */
  leaseTtlMs?: number;
  /** Optional lease store for single-active flush coordination. */
  leaseStore?: AuditFlushLeaseStore;
  /** Optional deterministic sleeper for retry backoff. */
  sleep?: (ms: number) => Promise<void>;
  /** Optional dead-letter callback fired when all retries fail. */
  onDeadLetter?: (ctx: AuditFlushDeadLetterContext) => Promise<void> | void;
}

export interface AuditFlushJobResult {
  readonly status: AuditFlushJobStatus;
  readonly flushedEntries: number;
  readonly batchesExecuted: number;
  readonly pendingRemaining: number;
  readonly attempts: number;
  readonly headHash: string;
  readonly lastError?: string;
}

export interface AuditFlushJob {
  run(): Promise<AuditFlushJobResult>;
  readonly config: Readonly<{
    maxBatchesPerRun: number;
    maxRetries: number;
    baseBackoffMs: number;
    maxBackoffMs: number;
    leaseKey: string;
    workerId: string;
    leaseTtlMs: number;
  }>;
}

/** Deterministic exponential backoff calculator for retryable flush failures. */
export function computeFlushBackoffMs(
  attempt: number,
  baseBackoffMs = 100,
  maxBackoffMs = 2000
): number {
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const raw = baseBackoffMs * Math.pow(2, safeAttempt - 1);
  return Math.min(maxBackoffMs, Math.max(0, Math.floor(raw)));
}

export function createAuditFlushJob(
  writer: AuditLogService,
  config: AuditFlushJobConfig = {},
  metrics: AuditMetrics = {},
  logger: AuditLogger = {}
): AuditFlushJob {
  const maxBatchesPerRun = config.maxBatchesPerRun ?? 10;
  const maxRetries = config.maxRetries ?? 3;
  const baseBackoffMs = config.baseBackoffMs ?? 100;
  const maxBackoffMs = config.maxBackoffMs ?? 2000;
  const leaseKey = config.leaseKey ?? 'audit-flush:global';
  const workerId = config.workerId ?? 'worker:audit-flush';
  const leaseTtlMs = config.leaseTtlMs ?? 15000;

  if (!Number.isInteger(maxBatchesPerRun) || maxBatchesPerRun < 1) {
    throw new Error('maxBatchesPerRun must be a positive integer');
  }
  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new Error('maxRetries must be a non-negative integer');
  }

  const normalizedConfig = Object.freeze({
    maxBatchesPerRun,
    maxRetries,
    baseBackoffMs,
    maxBackoffMs,
    leaseKey,
    workerId,
    leaseTtlMs,
  });

  const sleep = config.sleep ?? (async (_ms: number) => Promise.resolve());

  async function run(): Promise<AuditFlushJobResult> {
    metrics.increment?.('worker.audit_flush.run');
    let leaseAcquired = false;

    if (config.leaseStore) {
      leaseAcquired = await config.leaseStore.acquire(leaseKey, workerId, leaseTtlMs);
      if (!leaseAcquired) {
        metrics.increment?.('worker.audit_flush.lease_skipped', { leaseKey });
        logger.info?.('worker.audit_flush.lease_skipped', { leaseKey, workerId });
        return Object.freeze({
          status: 'lease_skipped',
          flushedEntries: 0,
          batchesExecuted: 0,
          pendingRemaining: writer.pendingCount(),
          attempts: 0,
          headHash: writer.head(),
        });
      }
    }

    let attempts = 0;
    let totalFlushed = 0;
    let totalBatches = 0;

    try {
      if (writer.pendingCount() === 0) {
        logger.info?.('worker.audit_flush.idle', { headHash: writer.head() });
        return Object.freeze({
          status: 'idle',
          flushedEntries: 0,
          batchesExecuted: 0,
          pendingRemaining: 0,
          attempts: 1,
          headHash: writer.head(),
        });
      }

      while (true) {
        attempts += 1;
        try {
          const remainingBudget = Math.max(1, maxBatchesPerRun - totalBatches);
          const res: AuditFlushResult = await writer.flush({ maxBatches: remainingBudget });
          totalFlushed += res.flushed;
          totalBatches += res.batches;
          metrics.observe?.('worker.audit_flush.flushed_entries', totalFlushed);
          const status: AuditFlushJobStatus =
            res.pending > 0 ? 'backlog_remaining' : totalFlushed > 0 ? 'flushed' : 'idle';
          logger.info?.('worker.audit_flush.succeeded', {
            status,
            flushedEntries: totalFlushed,
            batchesExecuted: totalBatches,
            pendingRemaining: res.pending,
            attempts,
          });
          return Object.freeze({
            status,
            flushedEntries: totalFlushed,
            batchesExecuted: totalBatches,
            pendingRemaining: res.pending,
            attempts,
            headHash: res.headHash,
          });
        } catch (err) {
          const errorMessage = err instanceof Error ? err.message : String(err);
          if (attempts > maxRetries) {
            metrics.increment?.('worker.audit_flush.failed');
            logger.error?.('worker.audit_flush.exhausted', {
              attempts,
              pendingRemaining: writer.pendingCount(),
              error: errorMessage,
            });
            await config.onDeadLetter?.({
              jobName: 'audit-flush',
              attempts,
              pendingRemaining: writer.pendingCount(),
              flushedBeforeFailure: totalFlushed,
              errorMessage,
            });
            return Object.freeze({
              status: 'failed',
              flushedEntries: totalFlushed,
              batchesExecuted: totalBatches,
              pendingRemaining: writer.pendingCount(),
              attempts,
              headHash: writer.head(),
              lastError: errorMessage,
            });
          }
          const delayMs = computeFlushBackoffMs(attempts, baseBackoffMs, maxBackoffMs);
          metrics.increment?.('worker.audit_flush.retry', { attempt: String(attempts) });
          logger.warn?.('worker.audit_flush.retrying', {
            attempt: attempts,
            delayMs,
            error: errorMessage,
          });
          await sleep(delayMs);
        }
      }
    } finally {
      if (leaseAcquired && config.leaseStore) {
        await config.leaseStore.release(leaseKey, workerId);
      }
    }
  }

  return Object.freeze({ run, config: normalizedConfig });
}
