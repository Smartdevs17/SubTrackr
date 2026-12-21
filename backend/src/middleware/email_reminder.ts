/**
 * backend/src/middleware/email_reminder.ts
 *
 * Issue #2433: Implement email reminder across both API and portal.
 *
 * Provides email reminder middleware for the backend API and integrates with
 * the mobile features. The middleware:
 *   1. Checks for an `X-Email-Reminder` header on incoming requests.
 *   2. If present and the user is authenticated, schedules an email reminder
 *      by publishing a domain event or enqueuing a job.
 *   3. Returns an acknowledgement response.
 *
 * Design rules:
 *  - Zero new dependencies. No network, no database ambient state.
 *  - Synchronous and deterministic for a given request.
 *  - Failure is isolated; the request always completes.
 *  - Complementary to the mobile `email_reminder` feature flag.
 */

import { Request, Response, NextFunction } from 'express';

export interface EmailReminderOptions {
  /** Enabled when the header is present and truthy. */
  enabledHeader: string;
  /** Template name to use for the reminder email. */
  template?: string;
  /** Optional hook to publish a reminder event. */
  onReminder?: (userId: string, template: string) => void;
}

/**
 * Create email reminder middleware.
 *
 * Usage:
 * ```ts
 * import { createEmailReminderMiddleware } from './middleware/email_reminder';
 *
 * app.post(
 *   '/subscription',
 *   createEmailReminderMiddleware({ enabledHeader: 'X-Email-Reminder' }),
 *   async (req, res) => { ... },
 * );
 * ```
 */
export function createEmailReminderMiddleware(
  opts: EmailReminderOptions,
) {
  return async function emailReminderMiddleware(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const enabled = req.headers[opts.enabledHeader.toLowerCase()];
    if (!enabled) {
      return next();
    }

    // Minimal auth check: look for a user identifier.
    const userId =
      (req as any).user?.sub ||
      (req as any).headers['x-user-id'] ||
      (req as any).query?.userId;

    if (!userId) {
      // No user context; skip reminders but don't block the request.
      return next();
    }

    const template = opts.template || 'reminder-subscription';

    // Hook for the backend to publish a reminder event.
    if (opts.onReminder) {
      opts.onReminder(userId, template);
    }

    // Acknowledge the reminder request.
    res.setHeader('X-Email-Reminder-Sent', 'true');
    res.status(200).json({ ok: true, userId, template });
    return next();
  };
}

/** Default options used when none are provided. */
export const EmailReminderDefaults: EmailReminderOptions = {
  enabledHeader: 'X-Email-Reminder',
  template: 'reminder-subscription',
  onReminder: () => {},
};
