/**
 * iCal feed abuse-report intake middleware.
 *
 * Mounts on two routes:
 *  - POST  /feeds/:feedId/abuse-reports  — submit a new report
 *  - PATCH /feeds/:feedId/abuse-reports/:reportId — review a report (admin)
 *
 * Also exports `createFeedBlockGuard`, an Express middleware that short-circuits
 * feed-serving requests when the feed is blocked.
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

// ─── Error-to-HTTP mapping ────────────────────────────────────────────────────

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

// ─── Middleware factory ───────────────────────────────────────────────────────

export interface ICalFeedAbuseMiddlewareOptions extends AbuseIntakeServiceOptions {
  /** Store instance shared across all handlers; defaults to a fresh InMemoryAbuseStore. */
  store?: InMemoryAbuseStore;
  policy?: AbuseIntakePolicy;
  onMetrics?: (metrics: AbuseIntakeMetrics) => void;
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
    feedBlockGuard,
    getMetrics: () => service.getMetrics(),
    resetMetrics: () => service.resetMetrics(),
  };
}
