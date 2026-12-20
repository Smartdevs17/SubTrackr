import {
  decodeCompactRetryWrite,
  encodeCompactRetryWrite,
  mergePaymentRetryRecords,
  retryCoalesceKey,
  type CompactPaymentRetryWrite,
  type PaymentRetryObservability,
  type PaymentRetryRecord,
  type PaymentRetryWriteIntent,
  type PaymentRetryWriteStatus,
} from '../../../../../backend/prisma/payment_retry';
import {
  decideRetry,
  normalizeFailureReason,
  type PaymentFailureReason,
  type RetryDecision,
} from '../../../../../backend/src/services/payment_retry/index';

export {
  decideRetry,
  decodeCompactRetryWrite,
  encodeCompactRetryWrite,
  normalizeFailureReason,
  retryCoalesceKey,
  type CompactPaymentRetryWrite,
  type PaymentFailureReason,
  type PaymentRetryObservability,
  type PaymentRetryRecord,
  type PaymentRetryWriteIntent,
  type PaymentRetryWriteStatus,
  type RetryDecision,
};

export interface PaymentRetryTracerSpan {
  end: (attributes?: Record<string, unknown>) => void;
}

export interface MobilePaymentRetryObservability extends PaymentRetryObservability {
  tracer?: {
    startSpan: (name: string, attributes?: Record<string, unknown>) => PaymentRetryTracerSpan;
  };
}

export type CoalescedBatchTransport = (
  batch: CompactPaymentRetryWrite[],
) => Promise<void> | void;

export interface PaymentRetryCoalescerOptions extends MobilePaymentRetryObservability {
  transport: CoalescedBatchTransport;
  maxBatchSize?: number;
  maxPendingWrites?: number;
  flushIntervalMs?: number;
  maxFlushRetries?: number;
  onDrop?: (record: PaymentRetryRecord, error: unknown) => void;
}

export interface PaymentRetryCoalescerStats {
  enqueued: number;
  coalesced: number;
  flushed: number;
  batchesSent: number;
  writesSaved: number;
  failedBatches: number;
  droppedWrites: number;
  rejectedWrites: number;
  bytesRaw: number;
  bytesSent: number;
  bytesSaved: number;
  pendingCount: number;
}

export class PaymentRetryQueueFullError extends Error {
  readonly maxPendingWrites: number;

  constructor(maxPendingWrites: number) {
    super(`Payment retry write queue is full (maxPendingWrites=${maxPendingWrites})`);
    this.name = 'PaymentRetryQueueFullError';
    this.maxPendingWrites = maxPendingWrites;
  }
}

interface PendingEntry {
  record: PaymentRetryRecord;
  flushFailures: number;
}

const DEFAULT_MAX_BATCH_SIZE = 25;
const DEFAULT_MAX_PENDING_WRITES = 100;
const DEFAULT_FLUSH_INTERVAL_MS = 150;
const DEFAULT_MAX_FLUSH_RETRIES = 3;

export function measureRetryPayloadSavings(intent: PaymentRetryWriteIntent): {
  compact: CompactPaymentRetryWrite;
  rawBytes: number;
  compactBytes: number;
  bytesSaved: number;
} {
  const compact = encodeCompactRetryWrite(intent);
  const rawBytes = Buffer.byteLength(JSON.stringify(intent), 'utf8');
  const compactBytes = Buffer.byteLength(JSON.stringify(compact), 'utf8');
  return {
    compact,
    rawBytes,
    compactBytes,
    bytesSaved: Math.max(0, rawBytes - compactBytes),
  };
}

export class PaymentRetryWriteCoalescer {
  private readonly transport: CoalescedBatchTransport;
  private readonly maxBatchSize: number;
  private readonly maxPendingWrites: number;
  private readonly flushIntervalMs: number;
  private readonly maxFlushRetries: number;
  private readonly observability: MobilePaymentRetryObservability;
  private readonly onDrop?: (record: PaymentRetryRecord, error: unknown) => void;

  private readonly pending = new Map<string, PendingEntry>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlightFlush: Promise<number> | null = null;

  private enqueued = 0;
  private coalesced = 0;
  private flushed = 0;
  private batchesSent = 0;
  private failedBatches = 0;
  private droppedWrites = 0;
  private rejectedWrites = 0;
  private bytesRaw = 0;
  private bytesSent = 0;

  constructor(options: PaymentRetryCoalescerOptions) {
    this.transport = options.transport;
    this.maxBatchSize = Math.max(1, Math.floor(options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE));
    this.maxPendingWrites = Math.max(
      this.maxBatchSize,
      Math.floor(options.maxPendingWrites ?? DEFAULT_MAX_PENDING_WRITES),
    );
    this.flushIntervalMs = Math.max(0, Math.floor(options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS));
    this.maxFlushRetries = Math.max(0, Math.floor(options.maxFlushRetries ?? DEFAULT_MAX_FLUSH_RETRIES));
    this.observability = {
      logger: options.logger,
      metrics: options.metrics,
      tracer: options.tracer,
    };
    this.onDrop = options.onDrop;
  }

  enqueue(intent: PaymentRetryWriteIntent): { coalesced: boolean; pendingCount: number } {
    const incoming = decodeCompactRetryWrite(intent);
    const key = retryCoalesceKey(incoming.subscriptionId, incoming.invoiceId);
    const rawBytes = Buffer.byteLength(JSON.stringify(intent), 'utf8');
    const existing = this.pending.get(key);

    if (!existing && this.pending.size >= this.maxPendingWrites) {
      this.rejectedWrites += 1;
      this.observability.metrics?.increment('payment_retry.mobile.rejected', 1);
      this.observability.logger?.warn('payment_retry.mobile.queue_full', {
        maxPendingWrites: this.maxPendingWrites,
        subscriptionId: incoming.subscriptionId,
        invoiceId: incoming.invoiceId,
      });
      throw new PaymentRetryQueueFullError(this.maxPendingWrites);
    }

    this.enqueued += 1;
    this.bytesRaw += rawBytes;
    this.observability.metrics?.increment('payment_retry.mobile.enqueued', 1);

    if (existing) {
      this.coalesced += 1;
      this.observability.metrics?.increment('payment_retry.mobile.coalesced', 1);
      this.pending.set(key, {
        record: mergePaymentRetryRecords(existing.record, incoming),
        flushFailures: existing.flushFailures,
      });
    } else {
      this.pending.set(key, { record: incoming, flushFailures: 0 });
    }

    if (this.pending.size >= this.maxBatchSize) {
      this.clearTimer();
      void this.flush().catch(() => undefined);
    } else if (this.flushIntervalMs > 0 && !this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.flush().catch(() => undefined);
      }, this.flushIntervalMs);
    }

    return {
      coalesced: Boolean(existing),
      pendingCount: this.pending.size,
    };
  }

  async flush(): Promise<number> {
    if (this.inFlightFlush) {
      return this.inFlightFlush;
    }

    this.clearTimer();
    if (this.pending.size === 0) {
      return 0;
    }

    const run = this.executeFlush();
    this.inFlightFlush = run;
    try {
      return await run;
    } finally {
      this.inFlightFlush = null;
    }
  }

  async drain(): Promise<number> {
    let total = 0;
    while (this.pending.size > 0 || this.inFlightFlush) {
      if (this.inFlightFlush) {
        total += await this.inFlightFlush;
      } else {
        total += await this.flush();
      }
    }
    return total;
  }

  dispose(): void {
    this.clearTimer();
  }

  getStats(): PaymentRetryCoalescerStats {
    return {
      enqueued: this.enqueued,
      coalesced: this.coalesced,
      flushed: this.flushed,
      batchesSent: this.batchesSent,
      writesSaved: this.coalesced,
      failedBatches: this.failedBatches,
      droppedWrites: this.droppedWrites,
      rejectedWrites: this.rejectedWrites,
      bytesRaw: this.bytesRaw,
      bytesSent: this.bytesSent,
      bytesSaved: Math.max(0, this.bytesRaw - this.bytesSent),
      pendingCount: this.pending.size,
    };
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private async executeFlush(): Promise<number> {
    const batchEntries: Array<[string, PendingEntry]> = [];
    for (const entry of this.pending.entries()) {
      batchEntries.push(entry);
      if (batchEntries.length >= this.maxBatchSize) {
        break;
      }
    }

    if (batchEntries.length === 0) {
      return 0;
    }

    for (const [key] of batchEntries) {
      this.pending.delete(key);
    }

    const compactBatch = batchEntries.map(([, entry]) =>
      encodeCompactRetryWrite({
        subscriptionId: entry.record.subscriptionId,
        invoiceId: entry.record.invoiceId,
        idempotencyKey: entry.record.idempotencyKey,
        attempt: entry.record.attempt,
        reason: entry.record.reason,
        status: entry.record.status,
        amountCents: entry.record.amountCents ?? undefined,
        currency: entry.record.currency ?? undefined,
        nextRetryAtMs: entry.record.nextRetryAtMs ?? undefined,
        updatedAtMs: entry.record.updatedAtMs,
      }),
    );

    const payloadBytes = Buffer.byteLength(JSON.stringify(compactBatch), 'utf8');
    const startedAt = Date.now();
    const span = this.observability.tracer?.startSpan('payment_retry.mobile.flush', {
      batchSize: compactBatch.length,
      payloadBytes,
    });

    try {
      await this.transport(compactBatch);
      const latencyMs = Date.now() - startedAt;

      this.flushed += compactBatch.length;
      this.batchesSent += 1;
      this.bytesSent += payloadBytes;

      this.observability.metrics?.increment('payment_retry.mobile.flushed', compactBatch.length);
      this.observability.metrics?.increment('payment_retry.mobile.batches_sent', 1);
      this.observability.metrics?.histogram('payment_retry.mobile.flush_latency_ms', latencyMs);
      this.observability.metrics?.histogram('payment_retry.mobile.batch_bytes', payloadBytes);
      this.observability.logger?.info('payment_retry.mobile.flushed', {
        batchSize: compactBatch.length,
        payloadBytes,
        latencyMs,
        writesSaved: this.coalesced,
      });
      span?.end({ status: 'ok', batchSize: compactBatch.length, latencyMs });

      return compactBatch.length;
    } catch (error) {
      const latencyMs = Date.now() - startedAt;
      this.failedBatches += 1;
      this.observability.metrics?.increment('payment_retry.mobile.failed_batches', 1);

      let requeued = 0;
      let dropped = 0;

      for (const [key, entry] of batchEntries) {
        const nextFailures = entry.flushFailures + 1;
        if (nextFailures <= this.maxFlushRetries) {
          const newer = this.pending.get(key);
          this.pending.set(key, {
            record: newer ? mergePaymentRetryRecords(entry.record, newer.record) : entry.record,
            flushFailures: newer ? Math.max(nextFailures, newer.flushFailures) : nextFailures,
          });
          requeued += 1;
        } else {
          dropped += 1;
          this.droppedWrites += 1;
          this.onDrop?.(entry.record, error);
        }
      }

      if (dropped > 0) {
        this.observability.metrics?.increment('payment_retry.mobile.dropped', dropped);
      }

      this.observability.logger?.error('payment_retry.mobile.flush_failed', {
        batchSize: compactBatch.length,
        requeued,
        dropped,
        latencyMs,
        error: error instanceof Error ? error.message : String(error),
      });
      span?.end({ status: 'error', requeued, dropped, latencyMs });

      throw error;
    }
  }
}
