/**
 * SubTrackr public API HTTP server factory.
 *
 * Mounts CDN-cacheable routes behind edge-cache header middleware.
 */

import express, { type Express } from 'express';
import { Pool } from 'pg';
import { loadDatabaseConfig } from '../config/database';
import { createAccountRouter, enqueueRenewalReminderEmails } from '../account/accountRouter';
import { cacheHeadersMiddleware } from '../shared/middleware';
import { createPublicApiRouter, createThemeRouter } from '../subscription/router';
import { API_VERSION_HEADER, API_VERSION_VALUE } from '../services/shared/apiResponse';

export interface CreateApiServerOptions {
  /** Optional middleware applied before cache headers (e.g. auth). */
  beforeCache?: express.RequestHandler[];
  /** Enables authenticated account, subscription, and guest-link endpoints. */
  accountPool?: Pool;
  authTokenSecret?: string;
  guestAccessRegionOrigins?: Record<string, string>;
  publicApiOrigin?: string;
}

export function createApiServer(options: CreateApiServerOptions = {}): Express {
  const app = express();

  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  if (options.beforeCache) {
    for (const mw of options.beforeCache) {
      app.use(mw);
    }
  }

  app.use((_req, res, next) => {
    res.setHeader(API_VERSION_HEADER, API_VERSION_VALUE);
    next();
  });

  app.use(cacheHeadersMiddleware());
  if (options.accountPool) {
    app.use(
      '/api/v1',
      createAccountRouter({
        pool: options.accountPool,
        tokenSecret: options.authTokenSecret ?? '',
        regionOrigins: options.guestAccessRegionOrigins,
        publicOrigin: options.publicApiOrigin,
      })
    );
  }
  app.use(createPublicApiRouter());
  app.use('/api/v1/merchant', createThemeRouter());

  app.use((_req, res) => {
    res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Not found' } });
  });

  return app;
}

export function startApiServer(port: number = Number(process.env.PORT ?? 3000)): Express {
  const regionOrigins = process.env.GUEST_ACCESS_REGION_ORIGINS
    ? (JSON.parse(process.env.GUEST_ACCESS_REGION_ORIGINS) as Record<string, string>)
    : undefined;
  const pool = new Pool(loadDatabaseConfig().primary);
  const app = createApiServer({
    accountPool: pool,
    authTokenSecret: process.env.AUTH_TOKEN_SECRET ?? '',
    guestAccessRegionOrigins: regionOrigins,
    publicApiOrigin: process.env.GUEST_ACCESS_PUBLIC_ORIGIN,
  });
  if ((process.env.AUTH_TOKEN_SECRET ?? '').length >= 32) {
    const enqueueReminders = () => {
      void enqueueRenewalReminderEmails(pool).catch((error: unknown) => {
        console.error('[renewal-reminders] Failed to enqueue email reminders:', error);
      });
    };
    enqueueReminders();
    const reminderTimer = setInterval(enqueueReminders, 15 * 60 * 1000);
    reminderTimer.unref();
  }
  app.listen(port, () => {
    // eslint-disable-next-line no-console
    console.log(`SubTrackr API listening on port ${port}`);
  });
  return app;
}
