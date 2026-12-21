import { performance } from 'node:perf_hooks';
import {
  assertFiniteProrationResult,
  assertUpgradeProrationResponseSize,
  decodeUpgradeProrationBatch,
  UpgradeProrationBatchError,
  upgradeProrationUtf8ByteLength,
} from '../../../../src/types/upgradeProrationBatch';
import {
  calculateExactProration,
  ProrationValidationError,
  type ExactProrationResult,
} from '../../../services/billing/prorationEngine';
import { logger as defaultLogger } from '../../utils/logger';
import type { Logger } from '../../utils/logger';

const METRIC_PREFIX = 'subtrackr.upgradeProration.batch';
const NOOP_METRICS: UpgradeProrationBatchMetrics = Object.freeze({});

export interface UpgradeProrationBatchMetrics {
  increment?(name: string, value?: number, tags?: Record<string, string>): void;
  timing?(name: string, milliseconds: number, tags?: Record<string, string>): void;
}

export interface UpgradeProrationBatchDependencies {
  metrics?: UpgradeProrationBatchMetrics;
  logger?: Pick<Logger, 'warn' | 'error'>;
}

function metricTags(outcome: string): Record<string, string> {
  return { outcome, schema_version: '1' };
}

function recordDuration(
  metrics: UpgradeProrationBatchMetrics,
  logger: Pick<Logger, 'warn' | 'error'>,
  outcome: string,
  startedAt: number,
): void {
  emitObservability(
    () =>
      metrics.timing?.(
        `${METRIC_PREFIX}.duration_ms`,
        performance.now() - startedAt,
        metricTags(outcome),
      ),
    logger,
  );
}

function emitObservability(
  action: () => void,
  logger: Pick<Logger, 'warn' | 'error'>,
): void {
  try {
    action();
  } catch (error) {
    try {
      logger.warn('Upgrade proration observability hook failed', {
        errorType: error instanceof Error ? error.name : typeof error,
      });
    } catch {
      // Telemetry must not change the result of a preview.
    }
  }
}

function isValidationFailure(error: unknown): boolean {
  if (error instanceof ProrationValidationError) return true;
  return error instanceof UpgradeProrationBatchError && error.code !== 'CALCULATION_FAILED';
}

function normalizeError(error: unknown): UpgradeProrationBatchError {
  if (error instanceof UpgradeProrationBatchError) return error;
  if (error instanceof ProrationValidationError) {
    return new UpgradeProrationBatchError(
      'INVALID_PRORATION_REQUEST',
      error.message,
      undefined,
      error,
    );
  }
  return new UpgradeProrationBatchError(
    'CALCULATION_FAILED',
    'Unable to calculate the requested proration previews',
    undefined,
    error,
  );
}

/**
 * Calculate independent, preview-only proration results from a versioned
 * request. Validation and calculation are all-or-nothing; no input is stored
 * and no billing side effects are performed.
 */
export function calculateUpgradeProrationBatch(
  encodedRequest: unknown,
  dependencies: UpgradeProrationBatchDependencies = {},
): ExactProrationResult[] {
  const startedAt = performance.now();
  const metrics = dependencies.metrics ?? NOOP_METRICS;
  const logger = dependencies.logger ?? defaultLogger;
  const requestBytes =
    typeof encodedRequest === 'string' ? upgradeProrationUtf8ByteLength(encodedRequest) : 0;
  let batchSize = 0;

  try {
    const requests = decodeUpgradeProrationBatch(encodedRequest);
    batchSize = requests.length;
    const results = requests.map((request) => calculateExactProration(request));

    for (const result of results) assertFiniteProrationResult(result);
    const responseBytes = assertUpgradeProrationResponseSize(results);

    for (const [name, value] of [
      [`${METRIC_PREFIX}.success_total`, 1],
      [`${METRIC_PREFIX}.items_total`, batchSize],
      [`${METRIC_PREFIX}.request_bytes_total`, requestBytes],
      [`${METRIC_PREFIX}.response_bytes_total`, responseBytes],
    ] as const) {
      emitObservability(
        () => metrics.increment?.(name, value, metricTags('success')),
        logger,
      );
    }
    recordDuration(metrics, logger, 'success', startedAt);
    return results;
  } catch (cause) {
    const error = normalizeError(cause);
    const category = isValidationFailure(cause) ? 'validation' : 'processing';
    const outcome = category === 'validation' ? 'rejected' : 'failed';
    const tags = { ...metricTags(outcome), category };

    emitObservability(
      () =>
        metrics.increment?.(
          `${METRIC_PREFIX}.${category === 'validation' ? 'rejected_total' : 'processing_failures_total'}`,
          1,
          tags,
        ),
      logger,
    );
    emitObservability(
      () => metrics.increment?.(`${METRIC_PREFIX}.request_bytes_total`, requestBytes, tags),
      logger,
    );
    if (category === 'validation') {
      emitObservability(
        () =>
          logger.warn('Upgrade proration batch rejected', {
            code: error.code,
            batchSize,
            requestBytes,
          }),
        logger,
      );
    } else {
      emitObservability(
        () =>
          logger.error('Upgrade proration batch failed', {
            code: error.code,
            batchSize,
            requestBytes,
          }),
        logger,
      );
    }
    recordDuration(metrics, logger, outcome, startedAt);
    throw error;
  }
}
