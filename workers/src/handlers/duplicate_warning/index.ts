import {
  decodeDuplicateWarningBatch,
  detectDuplicateWarningsBatch,
  DuplicateWarningSchemaError,
  encodeDuplicateWarningBatch,
  type DuplicateWarning,
  type DuplicateWarningBatchV1,
  type SubscriptionCandidate,
} from '../../../../ml-service/app/duplicate_warning';

export {
  decodeDuplicateWarningBatch,
  detectDuplicateWarningsBatch,
  DuplicateWarningSchemaError,
  encodeDuplicateWarningBatch,
  type DuplicateWarning,
  type DuplicateWarningBatchV1,
  type SubscriptionCandidate,
};

export interface DuplicateWarningObservability {
  logger?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
    error: (msg: string, meta?: Record<string, unknown>) => void;
  };
  metrics?: {
    increment: (name: string, value?: number, tags?: Record<string, string>) => void;
    histogram: (name: string, value: number, tags?: Record<string, string>) => void;
  };
  tracer?: {
    startSpan: (
      name: string,
      attributes?: Record<string, unknown>,
    ) => { end: (attributes?: Record<string, unknown>) => void };
  };
}

export interface DuplicateWarningBatchJob {
  jobId: string;
  candidates?: SubscriptionCandidate[];
  encodedBatch?: DuplicateWarningBatchV1;
  nowMs?: number;
}

export interface DuplicateWarningHandlerContext {
  readonly warningsEmitted: DuplicateWarning[];
  readonly seenWarningKeys: Set<string>;
  readonly failedWarningKeys: string[];
}

export interface DuplicateWarningBatchDeps extends DuplicateWarningObservability {
  context?: DuplicateWarningHandlerContext;
  emitWarning?: (warning: DuplicateWarning) => Promise<void> | void;
  maxBatchSize?: number;
  continueOnSinkError?: boolean;
}

export interface DuplicateWarningBatchResult {
  jobId: string;
  candidatesScanned: number;
  warningsDecoded: number;
  emitted: number;
  deduplicated: number;
  failed: number;
  chunks: number;
  rawBytes: number;
  encodedBytes: number;
  bytesSaved: number;
  durationMs: number;
}

const DEFAULT_MAX_BATCH_SIZE = 500;

export function createDuplicateWarningContext(): DuplicateWarningHandlerContext {
  return {
    warningsEmitted: [],
    seenWarningKeys: new Set<string>(),
    failedWarningKeys: [],
  };
}

export function duplicateWarningKey(warning: DuplicateWarning): string {
  return `${warning.userId}::${warning.primarySubscriptionId}::${warning.duplicateSubscriptionId}`;
}

export async function handleDuplicateWarningBatch(
  job: DuplicateWarningBatchJob,
  deps: DuplicateWarningBatchDeps = {},
): Promise<DuplicateWarningBatchResult> {
  const startedAt = Date.now();
  const context = deps.context ?? createDuplicateWarningContext();
  const maxBatchSize = Math.max(1, Math.floor(deps.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE));
  const continueOnSinkError = deps.continueOnSinkError ?? true;

  const span = deps.tracer?.startSpan('duplicate_warning.worker.batch', {
    jobId: job.jobId,
    hasEncodedBatch: Boolean(job.encodedBatch),
    candidateCount: job.candidates?.length ?? 0,
  });

  try {
    let warnings: DuplicateWarning[] = [];
    let candidatesScanned = 0;
    let rawBytes = 0;
    let encodedBytes = 0;

    if (job.encodedBatch) {
      warnings = decodeDuplicateWarningBatch(job.encodedBatch);
      rawBytes = Buffer.byteLength(JSON.stringify(warnings), 'utf8');
      encodedBytes = Buffer.byteLength(JSON.stringify(job.encodedBatch), 'utf8');
    } else if (job.candidates && job.candidates.length > 0) {
      const detected = detectDuplicateWarningsBatch(job.candidates, { nowMs: job.nowMs });
      warnings = detected.warnings;
      candidatesScanned = detected.stats.inputCount;
      rawBytes = detected.stats.rawBytes;
      encodedBytes = detected.stats.encodedBytes;
    }

    let emitted = 0;
    let deduplicated = 0;
    let failed = 0;
    let chunks = 0;

    for (let offset = 0; offset < warnings.length; offset += maxBatchSize) {
      const chunk = warnings.slice(offset, offset + maxBatchSize);
      chunks += 1;

      for (const warning of chunk) {
        const key = duplicateWarningKey(warning);
        if (context.seenWarningKeys.has(key)) {
          deduplicated += 1;
          continue;
        }

        try {
          if (deps.emitWarning) {
            await deps.emitWarning(warning);
          }
          context.seenWarningKeys.add(key);
          context.warningsEmitted.push(warning);
          emitted += 1;
        } catch (error) {
          failed += 1;
          context.failedWarningKeys.push(key);
          deps.metrics?.increment('duplicate_warning.worker.sink_failed', 1);
          deps.logger?.warn('duplicate_warning.worker.sink_failed', {
            jobId: job.jobId,
            key,
            error: error instanceof Error ? error.message : String(error),
          });
          if (!continueOnSinkError) {
            throw error;
          }
        }
      }
    }

    const bytesSaved = Math.max(0, rawBytes - encodedBytes);
    const durationMs = Date.now() - startedAt;

    deps.metrics?.increment('duplicate_warning.worker.candidates_scanned', candidatesScanned);
    deps.metrics?.increment('duplicate_warning.worker.warnings_emitted', emitted);
    deps.metrics?.increment('duplicate_warning.worker.warnings_deduplicated', deduplicated);
    deps.metrics?.histogram('duplicate_warning.worker.encoded_bytes', encodedBytes);
    deps.metrics?.histogram('duplicate_warning.worker.bytes_saved', bytesSaved);
    deps.metrics?.histogram('duplicate_warning.worker.batch_duration_ms', durationMs);

    deps.logger?.info('duplicate_warning.worker.batch_processed', {
      jobId: job.jobId,
      candidatesScanned,
      warningsDecoded: warnings.length,
      emitted,
      deduplicated,
      failed,
      chunks,
      rawBytes,
      encodedBytes,
      bytesSaved,
      durationMs,
    });

    span?.end({
      status: failed > 0 ? 'partial' : 'ok',
      emitted,
      deduplicated,
      failed,
      durationMs,
    });

    return {
      jobId: job.jobId,
      candidatesScanned,
      warningsDecoded: warnings.length,
      emitted,
      deduplicated,
      failed,
      chunks,
      rawBytes,
      encodedBytes,
      bytesSaved,
      durationMs,
    };
  } catch (error) {
    const durationMs = Date.now() - startedAt;
    if (error instanceof DuplicateWarningSchemaError) {
      deps.metrics?.increment('duplicate_warning.worker.schema_error', 1);
      deps.logger?.error('duplicate_warning.worker.schema_error', {
        jobId: job.jobId,
        durationMs,
        error: error.message,
      });
    } else {
      deps.metrics?.increment('duplicate_warning.worker.batch_failed', 1);
      deps.logger?.error('duplicate_warning.worker.batch_failed', {
        jobId: job.jobId,
        durationMs,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    span?.end({ status: 'error', durationMs });
    throw error;
  }
}
