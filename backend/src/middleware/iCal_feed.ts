/**
 * iCal feed abuse-report intake middleware.
 *
 * Mounts on two routes:
 *  - POST  /feeds/:feedId/abuse-reports  - submit a new report
 *  - PATCH /feeds/:feedId/abuse-reports/:reportId - review a report (admin)
 *
 * Also exports `createFeedBlockGuard`, an Express middleware that short-circuits
 * feed-serving requests when the feed is blocked.
 *
 * Performance (issue #2471): `createLazyICalFeedLoader` lazily renders feed
 * documents on first access and coalesces concurrent miss loads per feed
 * (singleflight). `createCoalescedFeedWriter` batches rapid server writes into a
 * single flush window to cut write amplification under bursty report traffic.
 */

import type { NextFunction, Request, Response } from 'express';
import {
  AbuseIntakeError,
  createAbuseIntakeService,
  DEFAULT_ABUSE_INTAKE_POLICY,
  InMemoryAbuseStore,
  type AbuseCategory,
  type AbuseIntakeMetrics,
  type AbuseIntakePolicy,
  type AbuseIntakeServiceOptions,
  type AbuseReport,
} from '../../../packages/categorization/iCal_feed';

export {
  AbuseIntakeError,
  DEFAULT_ABUSE_INTAKE_POLICY,
  InMemoryAbuseStore,
};

export type { AbuseCategory, AbuseIntakeMetrics, AbuseIntakePolicy, AbuseReport };

// --- Error-to-HTTP mapping ----------------------------------------------------

function statusForCode(code: AbuseIntakeError['code']): number {
  switch (code) {
    case 'INVALID_INPUT':      return 400;
    case 'POLICY_VIOLATION':   return 422;
    case 'DUPLICATE_REPORT':   return 409;
    case 'FEED_BLOCKED':       return 403;
    case 'REPORT_NOT_FOUND':   return 404;
    default:                   return 400;
  }
}

function sendError(
  _req: Request,
  res: Response,
  status: number,
  message: string,
  options: { code?: string } = {},
): void {
  res.status(status).json({ success: false, error: { code: options.code ?? 'ERROR', message } });
}

// --- Lazy feed loader (coalesced reads) ---------------------------------------

export interface ICalFeedDocument {
  feedId: string;
  body: string;
  contentType: string;
  generatedAt: number;
}

export interface LazyFeedLoaderMetrics {
  hits: number;
  misses: number;
  coalescedLoads: number;
  invalidations: number;
}

export interface LazyFeedLoaderOptions {
  /** Render the feed document for a feed id. Called only on cache miss. */
  render: (feedId: string) => Promise<ICalFeedDocument> | ICalFeedDocument;
  /** Clock used for observability; defaults to Date.now. */
  now?: () => number;
  /** Optional logger hook. */
  logger?: { info?: (msg: string, meta?: Record<string, unknown>) => void };
  onMetrics?: (metrics: LazyFeedLoaderMetrics) => void;
}

/**
 * Lazily renders iCal feed documents and coalesces concurrent loads per feed.
 * A cache miss triggers exactly one render; concurrent callers await the same
 * in-flight promise (singleflight). Cached entries are served until invalidated.
 */
export function createLazyICalFeedLoader(options: LazyFeedLoaderOptions) {
  const now = options.now ?? (() => Date.now());
  const cache = new Map<string, ICalFeedDocument>();
  const inflight = new Map<string, Promise<ICalFeedDocument>>();
  let metrics: LazyFeedLoaderMetrics = { hits: 0, misses: 0, coalescedLoads: 0, invalidations: 0 };

  function emit(): void {
    options.onMetrics?.({ ...metrics });
  }

  return {
    /** Get a feed document, rendering lazily on miss. Coalesces concurrent misses. */
    async get(feedId: string): Promise<ICalFeedDocument> {
      const id = String(feedId ?? '').trim();
      if (!id) throw new Error('feedId must be a non-empty string');
      const cached = cache.get(id);
      if (cached) {
        metrics = { ...metrics, hits: metrics.hits + 1 };
        emit();
        return cached;
      }

      const pending = inflight.get(id);
      if (pending) {
        metrics = { ...metrics, coalescedLoads: metrics.coalescedLoads + 1 };
        emit();
        return pending;
      }

      metrics = { ...metrics, misses: metrics.misses + 1 };
      emit();
      const work = Promise.resolve()
        .then(() => options.render(id))
        .then((doc) => {
          const normalized: ICalFeedDocument = {
            feedId: id,
            body: doc.body,
            contentType: doc.contentType || 'text/calendar; charset=utf-8',
            generatedAt: typeof doc.generatedAt === 'number' ? doc.generatedAt : now(),
          };
          cache.set(id, normalized);
          options.logger?.info?.('ical_feed.rendered', { feedId: id, at: normalized.generatedAt });
          return normalized;
        })
        .finally(() => {
          inflight.delete(id);
        });

      inflight.set(id, work);
      return work;
    },

    /** Drop a cached feed so the next read re-renders. */
    invalidate(feedId: string): void {
      const id = String(feedId ?? '').trim();
      if (!id) return;
      if (cache.delete(id)) {
        metrics = { ...metrics, invalidations: metrics.invalidations + 1 };
        emit();
      }
    },

    /** Whether a rendered document is currently cached. */
    has(feedId: string): boolean {
      return cache.has(String(feedId ?? '').trim());
    },

    getMetrics(): LazyFeedLoaderMetrics {
      return { ...metrics };
    },

    resetMetrics(): void {
      metrics = { hits: 0, misses: 0, coalescedLoads: 0, invalidations: 0 };
    },

    clear(): void {
      cache.clear();
      inflight.clear();
    },
  };
}

// --- Coalesced server writes --------------------------------------------------

export interface CoalescedWriterMetrics {
  writes: number;
  coalescedWrites: number;
  flushedBatches: number;
  errors: number;
}

export interface CoalescedFeedWriterOptions<TState> {
  /** Persist the latest coalesced state for a feed. */
  persist: (feedId: string, state: TState) => Promise<void> | void;
  /** Merge a new mutation into the pending state (default: last write wins). */
  merge?: (pending: TState | undefined, next: TState) => TState;
  /** Flush delay in ms. Mutations within the window coalesce. Default: 25ms. */
  flushDelayMs?: number;
  logger?: {
    info?: (msg: string, meta?: Record<string, unknown>) => void;
    error?: (msg: string, meta?: Record<string, unknown>) => void;
  };
  onMetrics?: (metrics: CoalescedWriterMetrics) => void;
}

/**
 * Coalesces rapid server writes per feed into a single flush. Each mutation
 * schedules a flush; mutations arriving before the flush window closes merge
 * into the pending state so only one persist call is issued per window.
 */
export function createCoalescedFeedWriter<TState>(options: CoalescedFeedWriterOptions<TState>) {
  const flushDelayMs = Math.max(0, options.flushDelayMs ?? 25);
  const merge = options.merge ?? ((_pending: TState | undefined, next: TState) => next);
  const pending = new Map<string, { state: TState; timer: ReturnType<typeof setTimeout> | null; waiters: Array<{ resolve: () => void; reject: (e: unknown) => void }> }>();
  let metrics: CoalescedWriterMetrics = { writes: 0, coalescedWrites: 0, flushedBatches: 0, errors: 0 };

  function emit(): void {
    options.onMetrics?.({ ...metrics });
  }

  async function flush(feedId: string): Promise<void> {
    const entry = pending.get(feedId);
    if (!entry) return;
    pending.delete(feedId);
    try {
      await options.persist(feedId, entry.state);
      metrics = { ...metrics, flushedBatches: metrics.flushedBatches + 1, writes: metrics.writes + 1 };
      options.logger?.info?.('ical_feed.write_flushed', { feedId });
      emit();
      entry.waiters.forEach((w) => w.resolve());
    } catch (error) {
      metrics = { ...metrics, errors: metrics.errors + 1 };
      options.logger?.error?.('ical_feed.write_failed', { feedId, message: error instanceof Error ? error.message : String(error) });
      emit();
      entry.waiters.forEach((w) => w.reject(error));
    }
  }

  return {
    /**
     * Schedule a coalesced write. Returns a promise that resolves when the
     * coalesced batch containing this mutation is flushed.
     */
    schedule(feedId: string, state: TState): Promise<void> {
      const id = String(feedId ?? '').trim();
      if (!id) return Promise.reject(new Error('feedId must be a non-empty string'));

      const existing = pending.get(id);
      if (existing) {
        existing.state = merge(existing.state, state);
        metrics = { ...metrics, coalescedWrites: metrics.coalescedWrites + 1 };
        emit();
        return new Promise<void>((resolve, reject) => {
          existing.waiters.push({ resolve, reject });
        });
      }

      return new Promise<void>((resolve, reject) => {
        const timer = flushDelayMs === 0 ? null : setTimeout(() => { void flush(id); }, flushDelayMs);
        pending.set(id, { state, timer, waiters: [{ resolve, reject }] });
        if (flushDelayMs === 0) {
          // Flush on next microtask so synchronous bursts still coalesce.
          queueMicrotask(() => { void flush(id); });
        }
      });
    },

    /** Flush all pending writes immediately (useful for shutdown/tests). */
    async flushAll(): Promise<void> {
      const ids = [...pending.keys()];
      for (const id of ids) {
        const entry = pending.get(id);
        if (entry?.timer) clearTimeout(entry.timer);
        await flush(id);
      }
    },

    pendingCount(): number {
      return pending.size;
    },

    getMetrics(): CoalescedWriterMetrics {
      return { ...metrics };
    },

    resetMetrics(): void {
      metrics = { writes: 0, coalescedWrites: 0, flushedBatches: 0, errors: 0 };
    },
  };
}

// --- Middleware factory --------------------------------------------------------

export interface ICalFeedAbuseMiddlewareOptions extends AbuseIntakeServiceOptions {
  /** Store instance shared across all handlers; defaults to a fresh InMemoryAbuseStore. */
  store?: InMemoryAbuseStore;
  policy?: AbuseIntakePolicy;
  onMetrics?: (metrics: AbuseIntakeMetrics) => void;
  /** Optional lazy loader; when provided, `serveFeed` can serve cached docs. */
  feedLoader?: ReturnType<typeof createLazyICalFeedLoader>;
  /**
   * Optional coalesced writer invoked after a successful report mutation so
   * server-side feed projections are updated without per-request write storms.
   */
  feedWriter?: ReturnType<typeof createCoalescedFeedWriter<AbuseReport>>;
}

/**
 * Creates all iCal-feed abuse-intake route handlers and a feed-block guard,
 * sharing one `createAbuseIntakeService` instance.
 */
export function createICalFeedAbuseHandlers(options: ICalFeedAbuseMiddlewareOptions = {}) {
  const store = options.store ?? new InMemoryAbuseStore();
  const service = createAbuseIntakeService({
    ...options,
    store,
  });
  const feedLoader = options.feedLoader;
  const feedWriter = options.feedWriter;

  /**
   * POST /feeds/:feedId/abuse-reports
   *
   * Body: { id, reporterId, category, details? }
   */
  async function submitAbuseReport(req: Request, res: Response): Promise<void> {
    const feedId: string = req.params?.feedId ?? '';
    const { id, reporterId, category, details } = req.body ?? {};
    try {
      const report = service.report({ id, feedId, reporterId, category, details });
      // A new report can affect feed availability; invalidate lazy cache and
      // coalesce any downstream projection write.
      feedLoader?.invalidate(feedId);
      if (feedWriter) {
        await feedWriter.schedule(feedId, report);
      }
      res.status(201).json({ report });
    } catch (error) {
      if (error instanceof AbuseIntakeError) {
        sendError(req, res, statusForCode(error.code), error.message, { code: error.code });
        return;
      }
      sendError(req, res, 500, 'Internal error', { code: 'INTERNAL_ERROR' });
    }
  }

  /**
   * PATCH /feeds/:feedId/abuse-reports/:reportId
   *
   * Body: { action: 'actioned' | 'dismissed' }
   */
  async function reviewAbuseReport(req: Request, res: Response): Promise<void> {
    const { reportId } = req.params ?? {};
    const { action } = req.body ?? {};
    if (action !== 'actioned' && action !== 'dismissed') {
      sendError(req, res, 400, "action must be 'actioned' or 'dismissed'", {
        code: 'INVALID_INPUT',
      });
      return;
    }
    try {
      const report = service.review(reportId, action);
      const feedId: string = req.params?.feedId ?? report.feedId;
      feedLoader?.invalidate(feedId);
      if (feedWriter) {
        await feedWriter.schedule(feedId, report);
      }
      res.status(200).json({ report });
    } catch (error) {
      if (error instanceof AbuseIntakeError) {
        sendError(req, res, statusForCode(error.code), error.message, { code: error.code });
        return;
      }
      sendError(req, res, 500, 'Internal error', { code: 'INTERNAL_ERROR' });
    }
  }

  /**
   * GET /feeds/:feedId
   *
   * Serves the iCal document. When a lazy loader is configured the document is
   * rendered at most once per invalidation and concurrent misses are coalesced.
   * Without a loader this handler is not registered by callers; it returns 404
   * to avoid silently serving an empty feed.
   */
  async function serveFeed(req: Request, res: Response): Promise<void> {
    const feedId: string = req.params?.feedId ?? '';
    if (!feedId) {
      sendError(req, res, 400, 'feedId is required', { code: 'INVALID_INPUT' });
      return;
    }
    if (service.isFeedBlocked(feedId)) {
      sendError(req, res, 403, `Feed ${feedId} is blocked due to abuse reports`, { code: 'FEED_BLOCKED' });
      return;
    }
    if (!feedLoader) {
      sendError(req, res, 404, 'Feed renderer not configured', { code: 'NOT_FOUND' });
      return;
    }
    try {
      const doc = await feedLoader.get(feedId);
      res.status(200);
      res.setHeader('Content-Type', doc.contentType);
      res.setHeader('X-Feed-Generated-At', String(doc.generatedAt));
      res.send(doc.body);
    } catch (error) {
      sendError(req, res, 500, 'Failed to render feed', { code: 'INTERNAL_ERROR' });
    }
  }

  /**
   * Express middleware: blocks downstream handlers when the requested feed is
   * blocked.  Attach this before feed-serving handlers.
   *
   * Expects `req.params.feedId` to be set by the router.
   */
  function feedBlockGuard(req: Request, res: Response, next: NextFunction): void {
    const feedId: string = req.params?.feedId ?? '';
    if (feedId && service.isFeedBlocked(feedId)) {
      sendError(req, res, 403, `Feed ${feedId} is blocked due to abuse reports`, {
        code: 'FEED_BLOCKED',
      });
      return;
    }
    next();
  }

  return {
    submitAbuseReport,
    reviewAbuseReport,
    serveFeed,
    feedBlockGuard,
    getMetrics: () => service.getMetrics(),
    resetMetrics: () => service.resetMetrics(),
  };
}
