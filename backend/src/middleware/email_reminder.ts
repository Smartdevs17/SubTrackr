/**
 * backend/src/middleware/email_reminder.ts
 *
 * Issue #2433: Implement email reminder across both API and portal.
 * Issue #2473: Lazy-load with incremental cache to cut tail latency.
 *
 * Provides email reminder middleware for the backend API and integrates with
 * the mobile features. The middleware:
 *   1. Checks for an `X-Email-Reminder` header on incoming requests.
 *   2. If present and the user is authenticated, looks up the user's reminder
 *      preferences from the cache (lazy-loaded from the backing store on miss).
 *   3. Schedules the email reminder and returns an acknowledgement.
 *
 * Design rules:
 *  - Zero new dependencies. No network, no database ambient state.
 *  - Synchronous fast-path when the cache has a hit.
 *  - Failure is isolated; the request always completes.
 *  - Complementary to the mobile `email_reminder` feature flag.
 */

import { Request, Response, NextFunction } from 'express';
import { EmailReminderCache } from '../../prisma/email_reminder';

export interface ReminderPreference {
  userId: string;
  template: string;
  enabled: boolean;
}

export interface EmailReminderOptions {
  /** Enabled when the header is present and truthy. */
  enabledHeader: string;
  /** Template name to use for the reminder email. */
  template?: string;
  /** Optional hook to publish a reminder event. */
  onReminder?: (userId: string, template: string) => void;
  /**
   * Async loader that fetches the user's reminder preference from the
   * persistence layer.  Called only on cache miss.
   */
  loadPreference?: (userId: string) => Promise<ReminderPreference | null>;
  /** Shared cache instance.  Defaults to a module-level singleton. */
  cache?: EmailReminderCache<ReminderPreference | null>;
}

/** Module-level default cache (1 024 entries, 5 min TTL). */
const defaultCache = new EmailReminderCache<ReminderPreference | null>();

/**
 * Create email reminder middleware with lazy-load caching.
 *
 * Usage:
 * ```ts
 * import { createEmailReminderMiddleware } from './middleware/email_reminder';
 *
 * app.post(
 *   '/subscription',
 *   createEmailReminderMiddleware({
 *     enabledHeader: 'X-Email-Reminder',
 *     loadPreference: (uid) => prisma.emailReminder.findUnique({ where: { userId: uid } }),
 *   }),
 *   async (req, res) => { ... },
 * );
 * ```
 */
export function createEmailReminderMiddleware(
  opts: EmailReminderOptions,
) {
  const cache = opts.cache ?? defaultCache;
  const template = opts.template || 'reminder-subscription';

  return async function emailReminderMiddleware(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const enabled = req.headers[opts.enabledHeader.toLowerCase()];
    if (!enabled) {
      return next();
    }

    const userId: string | undefined =
      (req as any).user?.sub ||
      (req as any).headers['x-user-id'] ||
      (req as any).query?.userId;

    if (!userId) {
      return next();
    }

    try {
      let pref: ReminderPreference | null | undefined;

      if (opts.loadPreference) {
        pref = await cache.getOrLoad(
          `reminder:${userId}`,
          () => opts.loadPreference!(userId),
        );
      }

      // If the preference was loaded and explicitly disabled, skip.
      if (pref !== undefined && pref !== null && !pref.enabled) {
        return next();
      }

      const resolvedTemplate = pref?.template ?? template;

      if (opts.onReminder) {
        opts.onReminder(userId, resolvedTemplate);
      }

      res.setHeader('X-Email-Reminder-Sent', 'true');
      res.status(200).json({ ok: true, userId, template: resolvedTemplate });
    } catch {
      // Failure is isolated — the request always completes.
      return next();
    }
  };
}

/** Default options used when none are provided. */
export const EmailReminderDefaults: EmailReminderOptions = {
  enabledHeader: 'X-Email-Reminder',
  template: 'reminder-subscription',
  onReminder: () => {},
};

/** Expose the default cache instance for metrics/health endpoints. */
export { defaultCache as emailReminderDefaultCache };
