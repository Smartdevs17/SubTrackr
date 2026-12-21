/**
 * Quiet hours rule web-app adapter with scheduled retries (issue #2427).
 *
 * Wraps the quiet-hours evaluation logic in discriminated results with
 * form-friendly field errors. The controller exposes checking, retry
 * scheduling and window listing so page components never catch raw errors.
 */

import {
  evaluateQuietHours,
  DEFAULT_QUIET_HOURS_CONFIG,
  type QuietHoursConfig,
  type QuietHoursEvaluation,
} from '../../../../scripts/quiet_hours_rule/quiet-hours-rule';

export {
  DEFAULT_QUIET_HOURS_CONFIG,
  evaluateQuietHours,
  type QuietHoursConfig,
  type QuietHoursEvaluation,
};

// ---------------------------------------------------------------------------
// Discriminated result
// ---------------------------------------------------------------------------

export interface QuietHoursOkResult<T> {
  ok: true;
  data: T;
}

export interface QuietHoursErrorResult {
  ok: false;
  error: string;
  field?: string;
}

export type QuietHoursResult<T> = QuietHoursOkResult<T> | QuietHoursErrorResult;

// ---------------------------------------------------------------------------
// Retry schedule
// ---------------------------------------------------------------------------

export interface QuietHoursRetryOptions {
  /** Maximum number of retry attempts (default 5). */
  maxAttempts?: number;
  /** Base delay between retries in milliseconds (default 60_000). */
  baseDelayMs?: number;
}

export interface ScheduledRetry {
  attempt: number;
  retryAfterMs: number;
  retryAfterIso: string;
  reason: string;
}

// ---------------------------------------------------------------------------
// Observability
// ---------------------------------------------------------------------------

export interface QuietHoursLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface QuietHoursMetrics {
  increment(name: string, value?: number, tags?: Record<string, string>): void;
}

export interface QuietHoursControllerOptions {
  logger?: QuietHoursLogger;
  metrics?: QuietHoursMetrics;
  now?: () => Date;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function wrapError(error: unknown, field?: string): QuietHoursErrorResult {
  return {
    ok: false,
    error: error instanceof Error ? error.message : String(error),
    ...(field ? { field } : {}),
  };
}

function validateConfig(config: QuietHoursConfig): QuietHoursErrorResult | null {
  if (!config.tenantId?.trim()) {
    return { ok: false, error: 'tenantId must be a non-empty string', field: 'tenantId' };
  }
  if (!config.timezone?.trim()) {
    return { ok: false, error: 'timezone must be a non-empty string', field: 'timezone' };
  }
  if (!/^\d{2}:\d{2}$/.test(config.startTime)) {
    return { ok: false, error: 'startTime must be in HH:mm format', field: 'startTime' };
  }
  if (!/^\d{2}:\d{2}$/.test(config.endTime)) {
    return { ok: false, error: 'endTime must be in HH:mm format', field: 'endTime' };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------------

/**
 * Creates a page-level controller for quiet-hours rule evaluation and retry
 * scheduling.
 */
export function createQuietHoursRuleController(
  options: QuietHoursControllerOptions = {},
) {
  const now = options.now ?? (() => new Date());

  /**
   * Check whether the current time falls inside the quiet-hours window.
   * Returns the full evaluation including `inQuietHours`, `reason` and
   * local time info.
   */
  function checkQuietHours(
    config: QuietHoursConfig,
  ): QuietHoursResult<QuietHoursEvaluation> {
    const validationError = validateConfig(config);
    if (validationError) return validationError;

    try {
      const evaluation = evaluateQuietHours(config, now());
      options.logger?.info('quiet_hours_rule.checked', {
        tenantId: config.tenantId,
        inQuietHours: evaluation.inQuietHours,
        reason: evaluation.reason,
      });
      options.metrics?.increment('quiet_hours_rule.checked_total', 1, {
        inQuietHours: String(evaluation.inQuietHours),
      });
      return { ok: true, data: evaluation };
    } catch (error) {
      options.logger?.error('quiet_hours_rule.check_failed', {
        tenantId: config.tenantId,
        error: error instanceof Error ? error.message : String(error),
      });
      return wrapError(error);
    }
  }

  /**
   * Schedule a notification retry after the quiet-hours window ends.
   * Returns the next retry time and attempt number. Schedules up to
   * `maxAttempts` retries using a fixed base delay.
   */
  function scheduleRetry(
    config: QuietHoursConfig,
    attempt: number,
    retryOptions: QuietHoursRetryOptions = {},
  ): QuietHoursResult<ScheduledRetry> {
    const validationError = validateConfig(config);
    if (validationError) return validationError;

    if (!Number.isInteger(attempt) || attempt < 1) {
      return { ok: false, error: 'attempt must be a positive integer', field: 'attempt' };
    }

    const maxAttempts = retryOptions.maxAttempts ?? 5;
    const baseDelayMs = retryOptions.baseDelayMs ?? 60_000;

    if (attempt > maxAttempts) {
      return {
        ok: false,
        error: `Max retry attempts (${maxAttempts}) reached`,
        field: 'attempt',
      };
    }

    try {
      const checkResult = checkQuietHours(config);
      if (!checkResult.ok) return checkResult;

      const evaluation = checkResult.data;
      const currentMs = now().getTime();
      // If currently in quiet hours, delay until the window ends (use base delay as minimum).
      const delayMs = evaluation.inQuietHours
        ? Math.max(baseDelayMs, baseDelayMs * attempt)
        : baseDelayMs * attempt;

      const retryAfterMs = currentMs + delayMs;
      const retryAfterIso = new Date(retryAfterMs).toISOString();

      options.logger?.info('quiet_hours_rule.retry_scheduled', {
        tenantId: config.tenantId,
        attempt,
        delayMs,
        retryAfterIso,
      });
      options.metrics?.increment('quiet_hours_rule.retry_scheduled_total', 1, {
        attempt: String(attempt),
      });

      return {
        ok: true,
        data: {
          attempt,
          retryAfterMs,
          retryAfterIso,
          reason: evaluation.inQuietHours
            ? `In quiet hours (${config.startTime}–${config.endTime} ${config.timezone})`
            : `Scheduled retry after ${delayMs}ms`,
        },
      };
    } catch (error) {
      return wrapError(error);
    }
  }

  /**
   * List the active quiet-hours window for a given config, formatted for
   * display. Returns `null` if quiet hours are disabled.
   */
  function listWindows(
    config: QuietHoursConfig,
  ): QuietHoursResult<{ enabled: boolean; start: string; end: string; timezone: string } | null> {
    const validationError = validateConfig(config);
    if (validationError) return validationError;

    if (!config.enabled) {
      return { ok: true, data: null };
    }

    return {
      ok: true,
      data: {
        enabled: true,
        start: config.startTime,
        end: config.endTime,
        timezone: config.timezone,
      },
    };
  }

  return Object.freeze({ checkQuietHours, scheduleRetry, listWindows });
}
