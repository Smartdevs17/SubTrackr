import {
  DEFAULT_SUBSCRIPTION_WARNING_SCHEMA,
  DuplicateWarningError,
  DuplicateWarningErrorCode,
  computeRecordFingerprint,
  evaluateDuplicateWarningBatch,
  validateSchema,
  type BatchDuplicateWarningResult,
  type DuplicateWarning,
  type DuplicateWarningRecord,
  type DuplicateWarningSchema,
  type EncodedDuplicateWarningBatch,
} from '../../../../ml-service/app/duplicate_warning';

/**
 * Worker handler for batched duplicate-warning evaluation with schema-aware
 * encoding (issue #2478).
 *
 * Bounds CPU, memory, and downstream round-trips by:
 *  - Buffering or chunking incoming records into fixed-size batches.
 *  - Encoding each chunk with `ml-service/app/duplicate_warning` (columnar +
 *    dictionary interning) before evaluation/dispatch.
 *  - Carrying seen key fingerprints across chunks within a `processBatch` call
 *    so cross-chunk duplicates are detected in O(N) time.
 *  - Isolating invalid records and emitting structured logs, metrics, and traces.
 */

export const DEFAULT_WORKER_BATCH_SIZE = 250;
export const DEFAULT_WORKER_MAX_QUEUE_SIZE = 5000;

export const DuplicateWarningHandlerErrorCode = {
  INVALID_CONFIG: 'DUPLICATE_WARNING_HANDLER_INVALID_CONFIG',
  QUEUE_FULL: 'DUPLICATE_WARNING_HANDLER_QUEUE_FULL',
  INVALID_RECORD: 'DUPLICATE_WARNING_HANDLER_INVALID_RECORD',
  DISPATCH_FAILED: 'DUPLICATE_WARNING_HANDLER_DISPATCH_FAILED',
} as const;

export type DuplicateWarningHandlerErrorCode =
  (typeof DuplicateWarningHandlerErrorCode)[keyof typeof DuplicateWarningHandlerErrorCode];

export class DuplicateWarningHandlerError extends Error {
  readonly code: DuplicateWarningHandlerErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: DuplicateWarningHandlerErrorCode,
    message: string,
    details: Readonly<Record<string, unknown>> = {}
  ) {
    super(message);
    this.name = 'DuplicateWarningHandlerError';
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, DuplicateWarningHandlerError.prototype);
  }
}

export interface DuplicateWarningLogger {
  debug?(message: string, meta?: Readonly<Record<string, unknown>>): void;
  info(message: string, meta?: Readonly<Record<string, unknown>>): void;
  warn(message: string, meta?: Readonly<Record<string, unknown>>): void;
  error(message: string, meta?: Readonly<Record<string, unknown>>): void;
}

export interface DuplicateWarningMetricsRecorder {
  increment(name: string, value?: number, tags?: Readonly<Record<string, string>>): void;
  observe?(name: string, value: number, tags?: Readonly<Record<string, string>>): void;
}

export interface DuplicateWarningTraceSpan {
  readonly traceId: string;
  readonly batchId: string;
  readonly chunkIndex: number;
  readonly chunkCount: number;
  readonly schemaId: string;
  readonly recordCount: number;
  readonly warningCount: number;
  readonly rawBytes: number;
  readonly encodedBytes: number;
  readonly durationMs: number;
  readonly status: 'ok' | 'error';
  readonly errorMessage?: string;
}

export interface DuplicateWarningInvalidRecord {
  readonly index: number;
  readonly record: unknown;
  readonly code: string;
  readonly message: string;
}

export interface DuplicateWarningHandlerMetrics {
  readonly batchesProcessed: number;
  readonly chunksProcessed: number;
  readonly recordsProcessed: number;
  readonly warningsEmitted: number;
  readonly invalidRecords: number;
  readonly bytesSaved: number;
  readonly failures: number;
  readonly lastDurationMs: number;
}

export interface DuplicateWarningDispatchPayload {
  readonly batchId: string;
  readonly chunkIndex: number;
  readonly schemaId: string;
  readonly schemaVersion: number;
  readonly warnings: readonly DuplicateWarning[];
  readonly encodedBatch: EncodedDuplicateWarningBatch;
}

export interface DuplicateWarningHandlerOptions {
  readonly schema?: DuplicateWarningSchema;
  readonly maxBatchSize?: number;
  readonly maxQueueSize?: number;
  readonly useDictionary?: boolean;
  readonly onInvalidRecord?: 'skip' | 'throw';
  readonly existingFingerprints?: ReadonlyMap<string, string>;
  readonly onWarnings?: (payload: DuplicateWarningDispatchPayload) => Promise<void> | void;
  readonly logger?: DuplicateWarningLogger;
  readonly metrics?: DuplicateWarningMetricsRecorder;
  readonly onTrace?: (span: DuplicateWarningTraceSpan) => void;
  readonly now?: () => number;
}

export interface ProcessBatchOptions {
  readonly traceId?: string;
  readonly batchId?: string;
  readonly existingFingerprints?: ReadonlyMap<string, string>;
}

export interface ProcessBatchResult {
  readonly batchId: string;
  readonly traceId: string;
  readonly chunksProcessed: number;
  readonly recordsProcessed: number;
  readonly warnings: readonly DuplicateWarning[];
  readonly invalidRecords: readonly DuplicateWarningInvalidRecord[];
  readonly encodedBatches: readonly EncodedDuplicateWarningBatch[];
  readonly rawBytes: number;
  readonly encodedBytes: number;
  readonly bytesSaved: number;
  readonly durationMs: number;
}

export interface DuplicateWarningBatchHandler {
  enqueue(record: DuplicateWarningRecord): Promise<ProcessBatchResult | null>;
  flush(options?: ProcessBatchOptions): Promise<ProcessBatchResult>;
  processBatch(
    records: readonly DuplicateWarningRecord[],
    options?: ProcessBatchOptions
  ): Promise<ProcessBatchResult>;
  queueSize(): number;
  getMetrics(): DuplicateWarningHandlerMetrics;
  resetMetrics(): void;
}

function validateConfig(options: DuplicateWarningHandlerOptions): {
  schema: DuplicateWarningSchema;
  maxBatchSize: number;
  maxQueueSize: number;
  useDictionary: boolean;
  onInvalidRecord: 'skip' | 'throw';
} {
  const schema = options.schema ?? DEFAULT_SUBSCRIPTION_WARNING_SCHEMA;
  try {
    validateSchema(schema);
  } catch (err) {
    throw new DuplicateWarningHandlerError(
      DuplicateWarningHandlerErrorCode.INVALID_CONFIG,
      err instanceof Error ? err.message : 'Invalid duplicate warning schema'
    );
  }

  const maxBatchSize = options.maxBatchSize ?? DEFAULT_WORKER_BATCH_SIZE;
  if (!Number.isInteger(maxBatchSize) || maxBatchSize <= 0) {
    throw new DuplicateWarningHandlerError(
      DuplicateWarningHandlerErrorCode.INVALID_CONFIG,
      'maxBatchSize must be a positive integer',
      { maxBatchSize }
    );
  }

  const maxQueueSize = options.maxQueueSize ?? DEFAULT_WORKER_MAX_QUEUE_SIZE;
  if (!Number.isInteger(maxQueueSize) || maxQueueSize < maxBatchSize) {
    throw new DuplicateWarningHandlerError(
      DuplicateWarningHandlerErrorCode.INVALID_CONFIG,
      'maxQueueSize must be an integer >= maxBatchSize',
      { maxQueueSize, maxBatchSize }
    );
  }

  const onInvalidRecord = options.onInvalidRecord ?? 'skip';
  if (onInvalidRecord !== 'skip' && onInvalidRecord !== 'throw') {
    throw new DuplicateWarningHandlerError(
      DuplicateWarningHandlerErrorCode.INVALID_CONFIG,
      'onInvalidRecord must be "skip" or "throw"',
      { onInvalidRecord }
    );
  }

  return {
    schema,
    maxBatchSize,
    maxQueueSize,
    useDictionary: options.useDictionary ?? true,
    onInvalidRecord,
  };
}

export function createDuplicateWarningBatchHandler(
  options: DuplicateWarningHandlerOptions = {}
): DuplicateWarningBatchHandler {
  const config = validateConfig(options);
  const now = options.now ?? (() => Date.now());
  const queue: DuplicateWarningRecord[] = [];
  let sequence = 0;

  let stats = {
    batchesProcessed: 0,
    chunksProcessed: 0,
    recordsProcessed: 0,
    warningsEmitted: 0,
    invalidRecords: 0,
    bytesSaved: 0,
    failures: 0,
    lastDurationMs: 0,
  };

  function nextId(prefix: string): string {
    sequence += 1;
    return `${prefix}-${now()}-${sequence}`;
  }

  function partitionValidRecords(records: readonly DuplicateWarningRecord[]): {
    valid: DuplicateWarningRecord[];
    invalid: DuplicateWarningInvalidRecord[];
  } {
    const valid: DuplicateWarningRecord[] = [];
    const invalid: DuplicateWarningInvalidRecord[] = [];

    for (let i = 0; i < records.length; i++) {
      const record = records[i];
      try {
        computeRecordFingerprint(record, config.schema, i);
        valid.push(record);
      } catch (err) {
        if (config.onInvalidRecord === 'throw') {
          throw new DuplicateWarningHandlerError(
            DuplicateWarningHandlerErrorCode.INVALID_RECORD,
            err instanceof Error ? err.message : 'Invalid record in batch',
            {
              index: i,
              causeCode:
                err instanceof DuplicateWarningError
                  ? err.code
                  : DuplicateWarningErrorCode.INVALID_RECORD,
            }
          );
        }
        invalid.push({
          index: i,
          record,
          code:
            err instanceof DuplicateWarningError
              ? err.code
              : DuplicateWarningErrorCode.INVALID_RECORD,
          message: err instanceof Error ? err.message : 'Invalid record',
        });
      }
    }

    return { valid, invalid };
  }

  async function processBatch(
    records: readonly DuplicateWarningRecord[],
    batchOptions: ProcessBatchOptions = {}
  ): Promise<ProcessBatchResult> {
    if (!Array.isArray(records)) {
      throw new DuplicateWarningHandlerError(
        DuplicateWarningHandlerErrorCode.INVALID_RECORD,
        'records must be an array'
      );
    }

    const startedAt = now();
    const batchId = batchOptions.batchId ?? nextId('dup-batch');
    const traceId = batchOptions.traceId ?? nextId('dup-trace');

    const { valid, invalid } = partitionValidRecords(records);
    if (invalid.length > 0) {
      stats.invalidRecords += invalid.length;
      options.metrics?.increment('duplicate_warning.invalid_records', invalid.length, {
        schemaId: config.schema.id,
      });
      options.logger?.warn('Skipped invalid records in duplicate warning batch', {
        batchId,
        traceId,
        invalidCount: invalid.length,
        schemaId: config.schema.id,
      });
    }

    const seenAcrossChunks = new Map<string, string>();
    if (options.existingFingerprints) {
      for (const [fp, id] of options.existingFingerprints.entries()) {
        seenAcrossChunks.set(fp, id);
      }
    }
    if (batchOptions.existingFingerprints) {
      for (const [fp, id] of batchOptions.existingFingerprints.entries()) {
        seenAcrossChunks.set(fp, id);
      }
    }

    const chunks: DuplicateWarningRecord[][] = [];
    for (let i = 0; i < valid.length; i += config.maxBatchSize) {
      chunks.push(valid.slice(i, i + config.maxBatchSize));
    }

    const allWarnings: DuplicateWarning[] = [];
    const encodedBatches: EncodedDuplicateWarningBatch[] = [];
    let totalRawBytes = 0;
    let totalEncodedBytes = 0;

    for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
      const chunk = chunks[chunkIndex];
      const chunkStartedAt = now();
      let evalResult: BatchDuplicateWarningResult;

      try {
        evalResult = evaluateDuplicateWarningBatch(chunk, {
          schema: config.schema,
          existingFingerprints: seenAcrossChunks,
          useDictionary: config.useDictionary,
          maxBatchSize: config.maxBatchSize,
          now,
        });

        for (let r = 0; r < chunk.length; r++) {
          const rec = chunk[r];
          const fp = computeRecordFingerprint(rec, config.schema, r);
          if (!seenAcrossChunks.has(fp)) {
            seenAcrossChunks.set(fp, String(rec[config.schema.idField] ?? `row-${r}`));
          }
        }

        if (options.onWarnings && evalResult.warnings.length > 0) {
          await options.onWarnings({
            batchId,
            chunkIndex,
            schemaId: config.schema.id,
            schemaVersion: config.schema.version,
            warnings: evalResult.warnings,
            encodedBatch: evalResult.encodedBatch,
          });
        }
      } catch (err) {
        const chunkDurationMs = Math.max(0, now() - chunkStartedAt);
        stats.failures += 1;
        options.metrics?.increment('duplicate_warning.failures', 1, {
          schemaId: config.schema.id,
        });
        options.logger?.error('Duplicate warning batch chunk failed', {
          batchId,
          traceId,
          chunkIndex,
          error: err instanceof Error ? err.message : String(err),
        });
        options.onTrace?.({
          traceId,
          batchId,
          chunkIndex,
          chunkCount: chunks.length,
          schemaId: config.schema.id,
          recordCount: chunk.length,
          warningCount: 0,
          rawBytes: 0,
          encodedBytes: 0,
          durationMs: chunkDurationMs,
          status: 'error',
          errorMessage: err instanceof Error ? err.message : String(err),
        });

        if (err instanceof DuplicateWarningHandlerError) {
          throw err;
        }
        throw new DuplicateWarningHandlerError(
          DuplicateWarningHandlerErrorCode.DISPATCH_FAILED,
          `Failed to process duplicate warning chunk ${chunkIndex}: ${
            err instanceof Error ? err.message : String(err)
          }`,
          { batchId, traceId, chunkIndex }
        );
      }

      const chunkDurationMs = Math.max(0, now() - chunkStartedAt);
      encodedBatches.push(evalResult.encodedBatch);
      allWarnings.push(...evalResult.warnings);
      totalRawBytes += evalResult.metrics.rawBytes;
      totalEncodedBytes += evalResult.metrics.encodedBytes;

      options.onTrace?.({
        traceId,
        batchId,
        chunkIndex,
        chunkCount: chunks.length,
        schemaId: config.schema.id,
        recordCount: chunk.length,
        warningCount: evalResult.warnings.length,
        rawBytes: evalResult.metrics.rawBytes,
        encodedBytes: evalResult.metrics.encodedBytes,
        durationMs: chunkDurationMs,
        status: 'ok',
      });
    }

    const durationMs = Math.max(0, now() - startedAt);
    const bytesSaved = totalRawBytes - totalEncodedBytes;

    stats.batchesProcessed += 1;
    stats.chunksProcessed += chunks.length;
    stats.recordsProcessed += valid.length;
    stats.warningsEmitted += allWarnings.length;
    stats.bytesSaved += bytesSaved;
    stats.lastDurationMs = durationMs;

    options.metrics?.increment('duplicate_warning.batches_processed', 1, {
      schemaId: config.schema.id,
    });
    options.metrics?.increment('duplicate_warning.records_processed', valid.length, {
      schemaId: config.schema.id,
    });
    if (allWarnings.length > 0) {
      options.metrics?.increment('duplicate_warning.warnings_emitted', allWarnings.length, {
        schemaId: config.schema.id,
      });
    }
    options.metrics?.observe?.('duplicate_warning.batch_duration_ms', durationMs, {
      schemaId: config.schema.id,
    });
    options.metrics?.observe?.('duplicate_warning.bytes_saved', bytesSaved, {
      schemaId: config.schema.id,
    });

    options.logger?.info('Processed duplicate warning batch', {
      batchId,
      traceId,
      schemaId: config.schema.id,
      chunksProcessed: chunks.length,
      recordsProcessed: valid.length,
      warningsEmitted: allWarnings.length,
      invalidRecords: invalid.length,
      bytesSaved,
      durationMs,
    });

    return {
      batchId,
      traceId,
      chunksProcessed: chunks.length,
      recordsProcessed: valid.length,
      warnings: allWarnings,
      invalidRecords: invalid,
      encodedBatches,
      rawBytes: totalRawBytes,
      encodedBytes: totalEncodedBytes,
      bytesSaved,
      durationMs,
    };
  }

  async function enqueue(record: DuplicateWarningRecord): Promise<ProcessBatchResult | null> {
    if (queue.length >= config.maxQueueSize) {
      stats.failures += 1;
      options.metrics?.increment('duplicate_warning.queue_overflow', 1, {
        schemaId: config.schema.id,
      });
      throw new DuplicateWarningHandlerError(
        DuplicateWarningHandlerErrorCode.QUEUE_FULL,
        `Duplicate warning queue reached maxQueueSize (${config.maxQueueSize})`,
        { maxQueueSize: config.maxQueueSize }
      );
    }
    queue.push(record);
    if (queue.length >= config.maxBatchSize) {
      const batch = queue.splice(0, config.maxBatchSize);
      return processBatch(batch);
    }
    return null;
  }

  async function flush(batchOptions: ProcessBatchOptions = {}): Promise<ProcessBatchResult> {
    const pending = queue.splice(0, queue.length);
    return processBatch(pending, batchOptions);
  }

  return {
    enqueue,
    flush,
    processBatch,
    queueSize: () => queue.length,
    getMetrics: () => ({ ...stats }),
    resetMetrics: () => {
      stats = {
        batchesProcessed: 0,
        chunksProcessed: 0,
        recordsProcessed: 0,
        warningsEmitted: 0,
        invalidRecords: 0,
        bytesSaved: 0,
        failures: 0,
        lastDurationMs: 0,
      };
    },
  };
}
