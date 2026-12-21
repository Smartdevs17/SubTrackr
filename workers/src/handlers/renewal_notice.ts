/**
 * workers/src/handlers/renewal_notice.ts
 *
 * Issue #2477 — Worker handler for renewal notices with boot-time cache warming.
 *
 * At worker boot, `bootRenewalNoticeWorker` pre-warms an in-memory bounded
 * `RenewalNoticeCache` from the injected `RenewalNoticeSource`. Subsequent job
 * executions resolve notices from the warm cache in O(1) without hitting the
 * primary store, falling back to single-flight `loadOne` only on cache misses
 * or expired entries.
 */

import {
  noopRenewalNoticeCacheLogger,
  noopRenewalNoticeCacheMetrics,
  noopRenewalNoticeCacheTracer,
  RenewalNoticeCache,
  RenewalNoticeCacheError,
  renewalNoticeCacheKey,
  type BootWarmupReport,
  type RenewalNoticeCacheConfig,
  type RenewalNoticeCacheLogger,
  type RenewalNoticeCacheMetrics,
  type RenewalNoticeCacheStats,
  type RenewalNoticeCacheTracer,
  type RenewalNoticeKind,
  type RenewalNoticeRecord,
  type RenewalNoticeSource,
} from '../../../packages/subscriptions/renewal_notice';

export {
  RenewalNoticeCache,
  RenewalNoticeCacheError,
  renewalNoticeCacheKey,
  type BootWarmupReport,
  type RenewalNoticeCacheConfig,
  type RenewalNoticeCacheLogger,
  type RenewalNoticeCacheMetrics,
  type RenewalNoticeCacheStats,
  type RenewalNoticeCacheTracer,
  type RenewalNoticeKind,
  type RenewalNoticeRecord,
  type RenewalNoticeSource,
};

// ---------------------------------------------------------------------------
// Worker Contracts
// ---------------------------------------------------------------------------

export interface RenewalNoticeDeliverySink {
  send(notice: RenewalNoticeRecord, job: RenewalNoticeJob): Promise<{ messageId: string } | void>;
}

export interface RenewalNoticeJob {
  readonly jobId: string;
  readonly subscriptionId: string;
  readonly kind: RenewalNoticeKind;
  readonly renewalDate: string;
  readonly recipientEmail: string;
  readonly dryRun?: boolean;
}

export type RenewalNoticeJobStatus = 'delivered' | 'dry_run' | 'skipped';

export interface RenewalNoticeJobResult {
  readonly jobId: string;
  readonly key: string;
  readonly status: RenewalNoticeJobStatus;
  readonly cacheHit: boolean;
  readonly delivered: boolean;
  readonly messageId?: string;
  readonly reason?: 'not_found' | 'dry_run';
  readonly durationMs: number;
}

export interface RenewalNoticeWorkerDeps {
  readonly source: RenewalNoticeSource;
  readonly delivery: RenewalNoticeDeliverySink;
  readonly cacheConfig?: Partial<RenewalNoticeCacheConfig>;
  readonly now?: () => number;
  readonly metrics?: RenewalNoticeCacheMetrics;
  readonly logger?: RenewalNoticeCacheLogger;
  readonly tracer?: RenewalNoticeCacheTracer;
  readonly onJobCompleted?: (result: RenewalNoticeJobResult) => void;
}

export class RenewalNoticeHandlerError extends Error {
  readonly code: 'INVALID_JOB' | 'SOURCE_FAILED' | 'DELIVERY_FAILED';
  readonly retryable: boolean;

  constructor(code: RenewalNoticeHandlerError['code'], message: string, retryable = false) {
    super(message);
    this.name = 'RenewalNoticeHandlerError';
    this.code = code;
    this.retryable = retryable;
    Object.setPrototypeOf(this, RenewalNoticeHandlerError.prototype);
  }
}

export interface RenewalNoticeWorkerHandler {
  readonly cache: RenewalNoticeCache;
  boot(): Promise<BootWarmupReport>;
  getBootReport(): BootWarmupReport | null;
  process(job: RenewalNoticeJob): Promise<RenewalNoticeJobResult>;
  invalidateSubscription(subscriptionId: string): number;
  invalidateNotice(subscriptionId: string, kind: RenewalNoticeKind, renewalDate: string): boolean;
  getStats(): RenewalNoticeCacheStats;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function validateJob(job: RenewalNoticeJob): void {
  if (job === null || typeof job !== 'object' || Array.isArray(job)) {
    throw new RenewalNoticeHandlerError('INVALID_JOB', 'job must be an object');
  }
  if (typeof job.jobId !== 'string' || job.jobId.trim().length === 0) {
    throw new RenewalNoticeHandlerError('INVALID_JOB', 'jobId must be a non-empty string');
  }
  if (typeof job.subscriptionId !== 'string' || job.subscriptionId.trim().length === 0) {
    throw new RenewalNoticeHandlerError('INVALID_JOB', 'subscriptionId must be a non-empty string');
  }
  if (typeof job.recipientEmail !== 'string' || !job.recipientEmail.includes('@')) {
    throw new RenewalNoticeHandlerError(
      'INVALID_JOB',
      'recipientEmail must be a valid email address'
    );
  }
  try {
    renewalNoticeCacheKey(job.subscriptionId, job.kind, job.renewalDate);
  } catch (err) {
    throw new RenewalNoticeHandlerError(
      'INVALID_JOB',
      err instanceof Error ? err.message : 'invalid renewal notice key'
    );
  }
}

// ---------------------------------------------------------------------------
// Factory & Boot Helper
// ---------------------------------------------------------------------------

/**
 * Create a renewal-notice worker handler with an un-warmed `RenewalNoticeCache`.
 * Call `handler.boot()` during worker startup, or use `bootRenewalNoticeWorker`
 * to construct and warm in one step.
 */
export function createRenewalNoticeWorkerHandler(
  deps: RenewalNoticeWorkerDeps
): RenewalNoticeWorkerHandler {
  const now = deps.now ?? (() => Date.now());
  const metrics = deps.metrics ?? noopRenewalNoticeCacheMetrics;
  const logger = deps.logger ?? noopRenewalNoticeCacheLogger;
  const tracer = deps.tracer ?? noopRenewalNoticeCacheTracer;

  const cache = new RenewalNoticeCache({
    config: deps.cacheConfig,
    now,
    metrics,
    logger,
    tracer,
  });

  let bootReport: BootWarmupReport | null = null;

  return {
    cache,

    async boot(): Promise<BootWarmupReport> {
      bootReport = await cache.warmAtBoot(deps.source);
      return bootReport;
    },

    getBootReport(): BootWarmupReport | null {
      return bootReport;
    },

    async process(job: RenewalNoticeJob): Promise<RenewalNoticeJobResult> {
      validateJob(job);
      const startedAt = now();
      const key = renewalNoticeCacheKey(job.subscriptionId, job.kind, job.renewalDate);
      const span = tracer.startSpan('renewal_notice.worker.process', {
        jobId: job.jobId,
        key,
        dryRun: Boolean(job.dryRun),
      });

      try {
        let lookup: { record: RenewalNoticeRecord | undefined; cacheHit: boolean };
        try {
          lookup = await cache.getOrLoad(
            deps.source,
            job.subscriptionId,
            job.kind,
            job.renewalDate
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new RenewalNoticeHandlerError('SOURCE_FAILED', msg, true);
        }

        if (!lookup.record) {
          const result: RenewalNoticeJobResult = {
            jobId: job.jobId,
            key,
            status: 'skipped',
            cacheHit: false,
            delivered: false,
            reason: 'not_found',
            durationMs: Math.max(0, now() - startedAt),
          };
          logger.info('renewal_notice.worker.skipped', {
            jobId: job.jobId,
            key,
            reason: 'not_found',
          });
          span.end('ok', { status: 'skipped', cacheHit: false });
          deps.onJobCompleted?.(result);
          return result;
        }

        if (job.dryRun) {
          const result: RenewalNoticeJobResult = {
            jobId: job.jobId,
            key,
            status: 'dry_run',
            cacheHit: lookup.cacheHit,
            delivered: false,
            reason: 'dry_run',
            durationMs: Math.max(0, now() - startedAt),
          };
          span.end('ok', { status: 'dry_run', cacheHit: lookup.cacheHit });
          deps.onJobCompleted?.(result);
          return result;
        }

        let deliveryResponse: { messageId: string } | void;
        try {
          deliveryResponse = await deps.delivery.send(lookup.record, job);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          logger.error('renewal_notice.worker.delivery_failed', {
            jobId: job.jobId,
            key,
            error: msg,
          });
          throw new RenewalNoticeHandlerError(
            'DELIVERY_FAILED',
            `delivery failed for ${key}: ${msg}`,
            true
          );
        }

        const result: RenewalNoticeJobResult = {
          jobId: job.jobId,
          key,
          status: 'delivered',
          cacheHit: lookup.cacheHit,
          delivered: true,
          ...(deliveryResponse && deliveryResponse.messageId
            ? { messageId: deliveryResponse.messageId }
            : {}),
          durationMs: Math.max(0, now() - startedAt),
        };
        logger.info('renewal_notice.worker.delivered', {
          jobId: job.jobId,
          key,
          cacheHit: lookup.cacheHit,
          durationMs: result.durationMs,
        });
        span.end('ok', { status: 'delivered', cacheHit: lookup.cacheHit });
        deps.onJobCompleted?.(result);
        return result;
      } catch (err) {
        span.end('error', {
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
    },

    invalidateSubscription(subscriptionId: string): number {
      return cache.invalidateBySubscription(subscriptionId);
    },

    invalidateNotice(
      subscriptionId: string,
      kind: RenewalNoticeKind,
      renewalDate: string
    ): boolean {
      const key = renewalNoticeCacheKey(subscriptionId, kind, renewalDate);
      return cache.invalidate(key);
    },

    getStats(): RenewalNoticeCacheStats {
      return cache.stats();
    },
  };
}

/**
 * Construct and warm the renewal-notice worker handler at boot time.
 */
export async function bootRenewalNoticeWorker(
  deps: RenewalNoticeWorkerDeps
): Promise<{ handler: RenewalNoticeWorkerHandler; bootReport: BootWarmupReport }> {
  const handler = createRenewalNoticeWorkerHandler(deps);
  const bootReport = await handler.boot();
  return { handler, bootReport };
}
