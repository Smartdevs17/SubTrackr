/**
 * CSV importer worker handler with signed intent verification.
 *
 * Before enqueuing or executing a bulk-import job this handler verifies the
 * caller's import-intent token, binding it to the actual file bytes.  Any
 * replay, tampered file, or stale token is rejected before rows are processed.
 */

import {
  computeFileHash,
  createImportIntentService,
  DEFAULT_INTENT_POLICY,
  ImportIntentError,
  InMemoryIntentStore,
  type ImportIntentClaims,
  type ImportIntentServiceOptions,
  type ImportIntentToken,
  type IntentErrorCode,
  type IntentEvent,
  type IntentMetrics,
} from '../../../packages/pricing/CSV_importer';

export {
  computeFileHash,
  DEFAULT_INTENT_POLICY,
  ImportIntentError,
  InMemoryIntentStore,
};
export type { ImportIntentClaims, IntentErrorCode, IntentEvent, IntentMetrics };

// ─── Types ───────────────────────────────────────────────────────────────────

export interface CsvImportRow {
  [field: string]: string;
}

export interface CsvImportJob {
  jobId: string;
  token: ImportIntentToken;
  /** Raw CSV content (string) or pre-computed file hash. */
  fileContent: string;
  rows: CsvImportRow[];
}

export interface CsvImportResult {
  jobId: string;
  accepted: boolean;
  intentId: string;
  userId: string;
  rowCount: number;
  rejectedAt?: string;
  code?: IntentErrorCode;
  message?: string;
}

export interface CsvImportHandlerEvent {
  type: 'accepted' | 'rejected';
  jobId: string;
  intentId: string;
  userId: string;
  at: string;
  code?: string;
}

export interface CsvImportHandlerMetrics {
  accepted: number;
  rejected: number;
}

export interface CsvImportHandlerLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

// ─── Handler factory ─────────────────────────────────────────────────────────

export interface CsvImportHandlerOptions extends ImportIntentServiceOptions {
  now?: () => number;
  onEvent?: (event: CsvImportHandlerEvent) => void;
  onMetrics?: (metrics: CsvImportHandlerMetrics) => void;
  logger?: CsvImportHandlerLogger;
}

/**
 * Creates a CSV-import worker handler that enforces signed-intent verification
 * before processing any rows.
 */
export function createCsvImportHandler(options: CsvImportHandlerOptions) {
  const intentService = createImportIntentService({
    store: options.store,
    secret: options.secret,
    policy: options.policy,
    now: options.now,
    logger: options.logger
      ? {
          info: options.logger.info.bind(options.logger),
          warn: options.logger.warn.bind(options.logger),
        }
      : undefined,
  });

  const now = options.now ?? (() => Date.now());
  let metrics: CsvImportHandlerMetrics = { accepted: 0, rejected: 0 };

  function emitMetrics(): void {
    options.onMetrics?.({ ...metrics });
  }

  function emit(event: CsvImportHandlerEvent): void {
    options.onEvent?.(event);
    emitMetrics();
  }

  return {
    /**
     * Pre-registers an import intent (issued by a trusted orchestrator).
     * Returns the signed token to be presented at import time.
     */
    issueIntent(
      intentId: string,
      userId: string,
      fileHash: string,
      rowCount: number,
    ): ImportIntentToken {
      return intentService.issue({ intentId, userId, fileHash, rowCount });
    },

    /**
     * Handle a CSV import job: verify the signed intent, then accept or reject.
     * On acceptance, returns the validated claims alongside the job id; callers
     * can then proceed to row-level processing.
     */
    handle(job: CsvImportJob): CsvImportResult {
      const fileHash = computeFileHash(job.fileContent);
      const currentTime = now();

      try {
        const claims = intentService.verify(
          {
            token: job.token,
            actualFileHash: fileHash,
            expectedUserId: job.token.claims?.userId,
          },
          true, // consume on success (one-time use)
        );

        metrics = { ...metrics, accepted: metrics.accepted + 1 };
        options.logger?.info('csv_import_handler.accepted', {
          jobId: job.jobId,
          intentId: claims.intentId,
          rowCount: job.rows.length,
        });
        emit({
          type: 'accepted',
          jobId: job.jobId,
          intentId: claims.intentId,
          userId: claims.userId,
          at: new Date(currentTime).toISOString(),
        });

        return {
          jobId: job.jobId,
          accepted: true,
          intentId: claims.intentId,
          userId: claims.userId,
          rowCount: job.rows.length,
        };
      } catch (error) {
        const code: IntentErrorCode =
          error instanceof ImportIntentError ? error.code : 'INVALID_INPUT';
        const message = error instanceof Error ? error.message : String(error);

        metrics = { ...metrics, rejected: metrics.rejected + 1 };
        options.logger?.warn('csv_import_handler.rejected', {
          jobId: job.jobId,
          code,
          message,
        });
        emit({
          type: 'rejected',
          jobId: job.jobId,
          intentId: job.token?.claims?.intentId ?? 'unknown',
          userId: job.token?.claims?.userId ?? 'unknown',
          at: new Date(currentTime).toISOString(),
          code,
        });

        return {
          jobId: job.jobId,
          accepted: false,
          intentId: job.token?.claims?.intentId ?? 'unknown',
          userId: job.token?.claims?.userId ?? 'unknown',
          rowCount: 0,
          rejectedAt: new Date(currentTime).toISOString(),
          code,
          message,
        };
      }
    },

    getMetrics(): CsvImportHandlerMetrics {
      return { ...metrics };
    },

    resetMetrics(): void {
      metrics = { accepted: 0, rejected: 0 };
    },
  };
}
