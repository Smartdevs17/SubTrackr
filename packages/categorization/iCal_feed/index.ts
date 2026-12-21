/**
 * iCal feed categorization with abuse-report intake.
 *
 * Receives abuse reports for iCal feed consumers (e.g. a subscription calendar
 * shared with a hostile aggregator) and blocks further feed delivery to
 * reporters above the configured threshold.
 */

import { createHash } from 'crypto';

// ─── Types ───────────────────────────────────────────────────────────────────

export type AbuseCategory =
  | 'spam'
  | 'phishing'
  | 'malware'
  | 'unauthorized_access'
  | 'data_scraping'
  | 'other';

export type AbuseReportStatus = 'open' | 'reviewed' | 'dismissed' | 'actioned';

export interface AbuseReport {
  id: string;
  feedId: string;
  reporterId: string;
  category: AbuseCategory;
  details?: string;
  status: AbuseReportStatus;
  reportedAt: number;
  reviewedAt?: number;
}

export interface SubmitAbuseReportInput {
  id: string;
  feedId: string;
  reporterId: string;
  category: AbuseCategory;
  details?: string;
}

export interface AbuseIntakePolicy {
  /** Max open reports per reporter before the feed is auto-blocked (default: 3). */
  maxOpenReportsBeforeBlock: number;
  /** Allowed abuse categories. */
  allowedCategories: AbuseCategory[];
  /** Max detail length in characters (default: 1000). */
  maxDetailLength: number;
}

export const DEFAULT_ABUSE_INTAKE_POLICY: AbuseIntakePolicy = {
  maxOpenReportsBeforeBlock: 3,
  allowedCategories: ['spam', 'phishing', 'malware', 'unauthorized_access', 'data_scraping', 'other'],
  maxDetailLength: 1000,
};

export type AbuseIntakeErrorCode =
  | 'INVALID_INPUT'
  | 'DUPLICATE_REPORT'
  | 'FEED_BLOCKED'
  | 'POLICY_VIOLATION'
  | 'REPORT_NOT_FOUND';

export class AbuseIntakeError extends Error {
  readonly code: AbuseIntakeErrorCode;

  constructor(code: AbuseIntakeErrorCode, message: string) {
    super(message);
    this.name = 'AbuseIntakeError';
    this.code = code;
  }
}

export interface AbuseIntakeEvent {
  type: 'reported' | 'blocked' | 'reviewed' | 'dismissed';
  feedId: string;
  reportId: string;
  reporterId: string;
  at: string;
  code?: string;
}

export interface AbuseIntakeMetrics {
  reported: number;
  blocked: number;
  reviewed: number;
  dismissed: number;
}

export interface AbuseIntakeLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function assertNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new AbuseIntakeError('INVALID_INPUT', `${field} must be a non-empty string`);
  }
  return value.trim();
}

function reportHash(feedId: string, reporterId: string, category: AbuseCategory): string {
  return createHash('sha256')
    .update(`${feedId}|${reporterId}|${category}`)
    .digest('hex')
    .slice(0, 16);
}

// ─── In-memory store (exportable for tests) ──────────────────────────────────

export class InMemoryAbuseStore {
  private reports = new Map<string, AbuseReport>();
  private blockedFeeds = new Set<string>();

  addReport(report: AbuseReport): void {
    this.reports.set(report.id, report);
  }

  getReport(id: string): AbuseReport | null {
    return this.reports.get(id) ?? null;
  }

  updateReport(report: AbuseReport): void {
    if (!this.reports.has(report.id)) {
      throw new AbuseIntakeError('REPORT_NOT_FOUND', `report ${report.id} not found`);
    }
    this.reports.set(report.id, report);
  }

  listByFeed(feedId: string): AbuseReport[] {
    return [...this.reports.values()].filter((r) => r.feedId === feedId);
  }

  listOpenByReporter(reporterId: string): AbuseReport[] {
    return [...this.reports.values()].filter(
      (r) => r.reporterId === reporterId && r.status === 'open',
    );
  }

  blockFeed(feedId: string): void {
    this.blockedFeeds.add(feedId);
  }

  isFeedBlocked(feedId: string): boolean {
    return this.blockedFeeds.has(feedId);
  }

  size(): number {
    return this.reports.size;
  }

  clear(): void {
    this.reports.clear();
    this.blockedFeeds.clear();
  }
}

// ─── Service ─────────────────────────────────────────────────────────────────

export interface AbuseIntakeServiceOptions {
  store?: InMemoryAbuseStore;
  policy?: AbuseIntakePolicy;
  now?: () => number;
  onEvent?: (event: AbuseIntakeEvent) => void;
  onMetrics?: (metrics: AbuseIntakeMetrics) => void;
  logger?: AbuseIntakeLogger;
}

/**
 * Stateful abuse-report intake service for iCal feed categorization.
 */
export function createAbuseIntakeService(options: AbuseIntakeServiceOptions = {}) {
  const store = options.store ?? new InMemoryAbuseStore();
  const policy = options.policy ?? DEFAULT_ABUSE_INTAKE_POLICY;
  const now = options.now ?? (() => Date.now());
  let metrics: AbuseIntakeMetrics = { reported: 0, blocked: 0, reviewed: 0, dismissed: 0 };

  function emitMetrics(): void {
    options.onMetrics?.({ ...metrics });
  }

  function emit(event: AbuseIntakeEvent): void {
    options.onEvent?.(event);
    emitMetrics();
  }

  return {
    /**
     * Submit an abuse report for a feed.  Auto-blocks the feed when the
     * reporter crosses the policy threshold.
     */
    report(input: SubmitAbuseReportInput): AbuseReport {
      const id = assertNonEmpty(input.id, 'id');
      const feedId = assertNonEmpty(input.feedId, 'feedId');
      const reporterId = assertNonEmpty(input.reporterId, 'reporterId');

      if (!policy.allowedCategories.includes(input.category)) {
        throw new AbuseIntakeError(
          'POLICY_VIOLATION',
          `category '${input.category}' is not allowed`,
        );
      }

      if (input.details && input.details.length > policy.maxDetailLength) {
        throw new AbuseIntakeError(
          'POLICY_VIOLATION',
          `details must not exceed ${policy.maxDetailLength} characters`,
        );
      }

      // Idempotency: same reporter+feed+category → same report
      const hash = reportHash(feedId, reporterId, input.category);
      const existing = store.getReport(`${id}-${hash}`) ?? store.getReport(id);
      if (existing) {
        throw new AbuseIntakeError('DUPLICATE_REPORT', `duplicate report for feed ${feedId}`);
      }

      const report: AbuseReport = {
        id,
        feedId,
        reporterId,
        category: input.category,
        details: input.details,
        status: 'open',
        reportedAt: now(),
      };
      store.addReport(report);

      metrics = { ...metrics, reported: metrics.reported + 1 };
      options.logger?.info('abuse_intake.reported', { feedId, reporterId, category: input.category });
      emit({
        type: 'reported',
        feedId,
        reportId: id,
        reporterId,
        at: new Date(report.reportedAt).toISOString(),
      });

      // Auto-block when threshold crossed
      const openCount = store.listOpenByReporter(reporterId).length;
      if (!store.isFeedBlocked(feedId) && openCount >= policy.maxOpenReportsBeforeBlock) {
        store.blockFeed(feedId);
        metrics = { ...metrics, blocked: metrics.blocked + 1 };
        options.logger?.warn('abuse_intake.feed_blocked', { feedId, openCount });
        emit({
          type: 'blocked',
          feedId,
          reportId: id,
          reporterId,
          at: new Date(now()).toISOString(),
        });
      }

      return { ...report };
    },

    /**
     * Check whether a feed is blocked from delivery.
     */
    isFeedBlocked(feedId: string): boolean {
      assertNonEmpty(feedId, 'feedId');
      return store.isFeedBlocked(feedId);
    },

    /**
     * Mark a report as reviewed and actioned.
     */
    review(reportId: string, action: 'actioned' | 'dismissed'): AbuseReport {
      assertNonEmpty(reportId, 'reportId');
      const report = store.getReport(reportId);
      if (!report) {
        throw new AbuseIntakeError('REPORT_NOT_FOUND', `report ${reportId} not found`);
      }

      const updated: AbuseReport = {
        ...report,
        status: action,
        reviewedAt: now(),
      };
      store.updateReport(updated);

      if (action === 'actioned') {
        metrics = { ...metrics, reviewed: metrics.reviewed + 1 };
        emit({ type: 'reviewed', feedId: report.feedId, reportId, reporterId: report.reporterId, at: new Date(now()).toISOString() });
      } else {
        metrics = { ...metrics, dismissed: metrics.dismissed + 1 };
        emit({ type: 'dismissed', feedId: report.feedId, reportId, reporterId: report.reporterId, at: new Date(now()).toISOString() });
      }

      return { ...updated };
    },

    listByFeed(feedId: string): AbuseReport[] {
      assertNonEmpty(feedId, 'feedId');
      return store.listByFeed(feedId).map((r) => ({ ...r }));
    },

    getMetrics(): AbuseIntakeMetrics {
      return { ...metrics };
    },

    resetMetrics(): void {
      metrics = { reported: 0, blocked: 0, reviewed: 0, dismissed: 0 };
    },
  };
}
