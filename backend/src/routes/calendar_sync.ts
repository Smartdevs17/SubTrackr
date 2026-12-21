/**
 * backend/src/routes/calendar_sync.ts
 *
 * Issue #2435: Collapse calendar sync with explicit transition guards.
 *
 * Exposes a single endpoint for calendar sync authentication with explicit
 * transition guards that make each validation step independently observable.
 */

import { Router, Request, Response } from 'express';
import {
  authenticateCalendarSyncRequest,
  CalendarSyncAuthOptions,
  calendarSyncAuthDefaults,
} from '../middleware/calendar_sync';

const router = Router();

/**
 * GET /calendar-sync/authenticate
 *
 * Validate a calendar sync bearer token with explicit transition guards.
 * Each guard (origin, token, audience/issuer, expiry, nbf, scope) produces
 * a distinct error code for observability and client handling.
 */
router.get(
  '/authenticate',
  async (req: Request, res: Response) => {
    const token = req.query.token as string | undefined;
    if (!token) {
      return res.status(400).json({ error: 'missing_token', code: 'MISSING_TOKEN' });
    }

    const opts: CalendarSyncAuthOptions = calendarSyncAuthDefaults(
      process.env,
    );

    const reqLike = {
      headers: {
        origin: req.headers.origin,
        authorization: `Bearer ${token}`,
      },
      ip: req.ip,
      socket: { remoteAddress: req.socket?.remoteAddress },
    };

    const result = await authenticateCalendarSyncRequest(reqLike, opts);

    if (!result.ok) {
      return res
        .status(result.status)
        .json({ error: result.error, code: result.error.replace(/_/g, '') });
    }

    return res.status(200).json({
      ok: true,
      identity: result.identity,
    });
  },
);

/**
 * GET /calendar-sync/defaults
 *
 * Return the default auth options for calendar sync, useful for client
 * configuration and debugging.
 */
router.get('/defaults', async (req: Request, res: Response) => {
  const defaults = calendarSyncAuthDefaults(process.env);
  return res.status(200).json({
    audience: defaults.audience,
    issuers: defaults.issuers,
    allowedOrigins: defaults.allowedOrigins,
    requiredScopes: defaults.requiredScopes,
  });
});

export default router;
