/**
 * SubTrackr public API HTTP server factory.
 *
 * Mounts CDN-cacheable routes behind edge-cache header middleware.
 * Additional batch subscription routes are mounted with atomic execution support.
 * Payment intent and asset-policy routes are mounted for the Stellar Wave
 * payment lifecycle (Issues #1716, #1717).

 *
 * Integration routes (not CDN-cached):
 *   /api/v1/zapier/*            — Zapier REST-hook integration
 *   /api/v1/quickbooks/*        — QuickBooks Online OAuth + sync
 *   /api/v1/freshbooks/*        — FreshBooks OAuth + accounting sync
 *   /api/v1/stripe/billing/*    — Stripe Billing: subscriptions, invoices, portal
 *   /api/v1/paddle/*            — Paddle checkout + billing notifications
 *   /api/v1/calendar/*          — Calendar sync + renewal reminders
 *   /api/v1/webhooks/verify     — Incoming webhook signature verification demo
 */

import express, { type Express } from 'express';
import { Pool } from 'pg';
import { loadDatabaseConfig } from '../config/database';
import { createAccountRouter, enqueueRenewalReminderEmails } from '../account/accountRouter';
import { randomBytes } from 'node:crypto';

import express, { type Express, type Request, type Response } from 'express';
import { cacheHeadersMiddleware } from '../shared/middleware';
import { createCspMiddleware, DEFAULT_CSP_POLICY } from '../services/shared/cspMiddleware';
import { createCsrfMiddleware } from '../services/shared/csrfService';
import {
  createPublicApiRouter,
  createSearchRouter,
  createSubscriptionOpsRouter,
  createThemeRouter,
} from '../subscription/router';
import { createPaymentRouter } from '../services/payment/router/paymentIntentRouter';
import { createAssetPolicyRouter } from '../services/payment/router/assetPolicyRouter';
import { createLoyaltyRouter } from '../services/billing/loyaltyRouter';
import { createTrialOptimizationRouter } from '../services/billing/trialOptimizationRouter';
import { API_VERSION_HEADER, API_VERSION_VALUE } from '../services/shared/apiResponse';
import { createVersionMiddleware, versionRegistry } from '../services/shared/apiVersioning';
import { createLoggerFor } from '../services/shared/logging';
import { createTracerFromEnv } from '../services/shared/tracing';
import { createRequestObservability } from '../shared/middleware/requestObservability';
import { createApiKeyRevocationRouter, createPasskeyRouter } from '../services/auth/router/authRouter';
import { createSessionRouter } from '../services/auth/router/sessionRouter';
import { serveOpenApiSpec, serveSwaggerUI } from '../services/shared/swaggerUI';

// ── Zapier integration ────────────────────────────────────────────────────────
import {
  ZapierIntegrationService,
  createZapierRouter,
} from '../integrations/zapier';

// ── QuickBooks integration ────────────────────────────────────────────────────
import { QuickBooksOAuthService } from '../integrations/quickbooks/QuickBooksOAuthService';
import { QuickBooksSyncService } from '../integrations/quickbooks/QuickBooksSyncService';
import { createQuickBooksRouter } from '../integrations/quickbooks/quickbooksRouter';

// ── FreshBooks integration (issue #1238) ─────────────────────────────────────
import { FreshBooksOAuthService } from '../integrations/freshbooks/FreshBooksOAuthService';
import { FreshBooksSyncService } from '../integrations/freshbooks/FreshBooksSyncService';
import { createFreshBooksRouter } from '../integrations/freshbooks/freshbooksRouter';

// ── Stripe Billing (issue #1239) ─────────────────────────────────────────────
import { StripeApiClient } from '../billing/domain/stripe/StripeApiClient';
import { StripeBillingService } from '../billing/domain/stripe/StripeBillingService';
import { StripeWebhookVerifier } from '../billing/domain/stripe/StripeWebhookVerifier';
import { createStripeBillingRouter } from '../billing/router/stripeBillingRouter';

// ── Paddle Billing (issue #1240) ─────────────────────────────────────────────
import { PaddleAdapter } from '../services/payment/domain/gateways/PaddleAdapter';
import { PaddleWebhookVerifier } from '../services/payment/domain/paddle/PaddleWebhookVerifier';
import { createPaddleRouter } from '../services/payment/router/paddleRouter';

// ── Payment splitting (issue #1720) ───────────────────────────────────────────
import { createPaymentSplitRouter } from '../services/payment/router/paymentSplitRouter';

// ── Calendar + renewal reminders ──────────────────────────────────────────────
import { calendarSyncService } from '../calendar/domain/CalendarSyncService';
import { createCalendarSyncController } from '../calendar/controller/calendarSyncController';
import { TurboIcalFeedCache } from '../calendar/domain/TurboIcalFeedCache';
import { RenewalReminderScheduler } from '../calendar/domain/RenewalReminderScheduler';
import { createRenewalReminderController } from '../calendar/controller/renewalReminderController';

// ── Webhook verification middleware ───────────────────────────────────────────
import KeyStore from '../shared/webhook/keyStore';
import {
  createWebhookVerificationMiddleware,
  captureRawBody,
} from '../shared/webhook/webhookVerificationMiddleware';

// ── Singletons (swap for DI container in production) ─────────────────────────

const zapierService = new ZapierIntegrationService();

const qbCredentials = {
  clientId: process.env['QB_CLIENT_ID'] ?? 'sandbox_client_id',
  clientSecret: process.env['QB_CLIENT_SECRET'] ?? 'sandbox_client_secret',
  redirectUri: process.env['QB_REDIRECT_URI'] ?? 'http://localhost:3000/api/v1/quickbooks/callback',
  environment: (process.env['QB_ENVIRONMENT'] ?? 'sandbox') as 'sandbox' | 'production',
};
const qbOAuthService = new QuickBooksOAuthService(qbCredentials);
const qbSyncService = new QuickBooksSyncService(qbOAuthService);

// FreshBooks. The services are constructed unconditionally so the router can
// answer `/connect` with a configuration error instead of a 404; a deployment
// without FreshBooks credentials simply never gets a usable connection.
const fbCredentials = {
  clientId: process.env['FB_CLIENT_ID'] ?? '',
  clientSecret: process.env['FB_CLIENT_SECRET'] ?? '',
  redirectUri:
    process.env['FB_REDIRECT_URI'] ?? 'http://localhost:3000/api/v1/freshbooks/callback',
};
const fbOAuthService = new FreshBooksOAuthService(fbCredentials);
const fbSyncService = new FreshBooksSyncService({ oauthService: fbOAuthService });

// Stripe Billing. `null` when the key or webhook secret is absent, so the
// routes answer 503 rather than failing deep inside a provider call.
const stripeClient = StripeApiClient.fromEnvironment();
const stripeBillingService = stripeClient ? new StripeBillingService({ client: stripeClient }) : null;
const stripeWebhookVerifier = StripeWebhookVerifier.fromEnvironment();

// Paddle. Same contract: `null` when PADDLE_API_KEY is not set.
const paddleAdapter = PaddleAdapter.fromEnvironment();
const paddleWebhookVerifier = PaddleWebhookVerifier.fromEnvironment();

const renewalScheduler = new RenewalReminderScheduler(calendarSyncService);
const calendarController = createCalendarSyncController({ syncService: calendarSyncService });
const icalFeedCache = new TurboIcalFeedCache();
const reminderController = createRenewalReminderController({ scheduler: renewalScheduler });

/**
 * Resolves the outbound webhook signing key.
 *
 * This previously fell back to the literal `'default-dev-key-change-in-prod'`.
 * Because the same key signs every webhook the platform emits, a single
 * deployed default meant anyone reading the repository could forge a valid
 * signature for arbitrary merchant webhooks.
 *
 * In production an unset or default value is a hard startup failure. Outside
 * production an ephemeral random key is generated so local development still
 * works without silently weakening verification.
 */
function resolveWebhookSigningKey(): string {
  const configured = process.env['WEBHOOK_SIGNING_KEY'];
  const placeholder = 'default-dev-key-change-in-prod';

  if (configured && configured !== placeholder && configured.length >= 16) {
    return configured;
  }

  if (process.env['NODE_ENV'] === 'production') {
    throw new Error(
      'WEBHOOK_SIGNING_KEY must be set to a random value of at least 16 characters in production.'
    );
  }

  if (configured === placeholder) {
    console.warn(
      '[createApiServer] WEBHOOK_SIGNING_KEY is still the public default; using an ephemeral key for this process.'
    );
  }

  return randomBytes(32).toString('hex');
}

const webhookKeyStore = new KeyStore(resolveWebhookSigningKey());

/** Ceiling for request bodies accepted by the public API (256 KiB). */
const MAX_JSON_BODY = '256kb';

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

  // ── Security headers (CSP + HSTS + framing) — #1769 ──────────────────────
  // Applied before all routes so every response carries the policy.
  app.use(
    createCspMiddleware({
      ...DEFAULT_CSP_POLICY,
      // Collect violation reports at a dedicated endpoint so we can monitor
      // policy regressions in production without blocking legitimate traffic.
      reportUri: ['/api/v1/csp-report'],
    }) as unknown as express.RequestHandler,
  );

  // Request id, structured access log and server span for every request.
  app.use(
    createRequestObservability({
      tracer: createTracerFromEnv('subtrackr-api'),
      logger: createLoggerFor('http'),
    }),
  );

  // Provider webhooks are signed over the exact bytes that were sent, and
  // `express.json()` consumes the request stream. `express.raw` is therefore
  // registered for the webhook paths *before* the JSON parser, so
  // `req.body` is a Buffer holding the untouched payload. `type: '*/*'` is
  // required because providers do not agree on a Content-Type.
  //
  // These two registrations install a *body parser only*: they declare no
  // handler and perform no state change. The routes themselves are mounted
  // further down via `createStripeBillingRouter` / `createPaddleRouter`, and
  // both verify an HMAC signature over the raw bytes before the payload is
  // decoded — answering 503 when the secret is unconfigured and 401 when the
  // signature does not match. The CSRF rule cannot see across that file
  // boundary, hence the suppressions below.
  //
  // Note: verification must NOT be duplicated here. `verify()` records the
  // event id for replay de-duplication, so a second call would report the
  // first legitimate delivery as a duplicate and the router would answer
  // `200 { duplicate: true }` without ever dispatching the event.
  // nosemgrep: subtrackr.csrf.state-changing-route-without-csrf -- reason: body-parser-only registration, no handler and no state change; the request is HMAC-verified inside the Stripe router, which fails closed with 503 when unconfigured and 401 on a bad signature -- expires: 2027-04-16
  app.post('/api/v1/stripe/billing/webhook', express.raw({ type: '*/*', limit: MAX_JSON_BODY }));
  // nosemgrep: subtrackr.csrf.state-changing-route-without-csrf -- reason: body-parser-only registration, no handler and no state change; the request is HMAC-verified inside the Paddle router, which fails closed with 503 when unconfigured and 401 on a bad signature -- expires: 2027-04-16
  app.post('/api/v1/paddle/webhook', express.raw({ type: '*/*', limit: MAX_JSON_BODY }));

  // An explicit cap keeps a single oversized POST from buffering the whole
  // body into memory before it is parsed.
  app.use(express.json({ limit: MAX_JSON_BODY }));

  // ── CSRF protection — #1770 ───────────────────────────────────────────────
  // Double-submit cookie strategy: safe methods (GET/HEAD/OPTIONS) issue a
  // token; unsafe methods verify that X-CSRF-Token matches __Host-csrf.
  // Webhook paths are skipped — they use HMAC-based authentication instead.
  app.use(
    createCsrfMiddleware({
      cookie: { sameSite: 'Strict', secure: process.env['NODE_ENV'] === 'production' },
      skipPaths: [
        '/api/v1/stripe/billing/webhook',
        '/api/v1/paddle/webhook',
        '/api/v1/webhooks',
        // OAuth endpoints for non-browser clients (#1776, #1779). They carry no
        // ambient credentials: the refresh token / device code is in the body,
        // so a cross-site request cannot ride on a victim's cookies.
        '/api/v1/auth/oauth/token',
        '/api/v1/auth/oauth/device_authorization',
      ],
    }) as unknown as express.RequestHandler,
  );

  // Bootstrap endpoint: clients call GET /api/v1/csrf-token once on startup
  // to receive their first token before issuing any mutating request.
  app.get('/api/v1/csrf-token', (_req: Request, res: Response) => {
    // The CSRF middleware already set the cookie + header on this safe GET.
    res.json({ ok: true });
  });

  // CSP violation report collector — browsers POST here when a directive is
  // violated.  The body is logged at warn level and discarded (no state is
  // mutated, so it is exempt from CSRF verification by the skip-path above).
  app.post(
    '/api/v1/csp-report',
    express.json({ type: 'application/csp-report', limit: '4kb' }),
    (req: Request, res: Response) => {
      const report = req.body?.['csp-report'] ?? req.body;
      const logger = (req as unknown as { log?: { warn: (msg: string, ctx: unknown) => void } }).log;
      (logger?.warn ?? console.warn).call(logger ?? console, 'CSP violation', { report });
      res.status(204).end();
    },
  );

  if (options.beforeCache) {
    for (const mw of options.beforeCache) {
      app.use(mw);
    }
  }

  app.use((_req, res, next) => {
    res.setHeader(API_VERSION_HEADER, API_VERSION_VALUE);
    next();
  });
  // Resolves the version from /api/vN, the `api-version` header or `?version=`;
  // adds deprecation headers and rejects unknown or sunset versions.
  app.use(createVersionMiddleware(versionRegistry) as unknown as express.RequestHandler);

  // ── OpenAPI & Swagger UI (Issue #1784) ──────────────────────────────────────
  app.get('/api/docs/openapi.json', serveOpenApiSpec);
  app.get('/api/docs', serveSwaggerUI);
  app.get('/api/docs/', serveSwaggerUI);

  // ── CDN-cached public routes ───────────────────────────────────────────────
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
  app.use(createSubscriptionOpsRouter());
  app.use('/api/v1/search', createSearchRouter());
  app.use('/api/v1/merchant', createThemeRouter());
  app.use('/api/payments', createPaymentRouter());
  app.use(createAssetPolicyRouter());
  app.use('/api/v1/loyalty', createLoyaltyRouter());
  app.use('/api/v1/trials', createTrialOptimizationRouter());
  // Batch execution is served by `createSubscriptionOpsRouter()` above, which
  // already exposes POST /subscriptions/batch and GET /subscriptions/batch/:runId.
  app.use('/api/v1/auth', createPasskeyRouter());
  // Password fallback, refresh-token rotation, session listing / revocation and
  // the OAuth device flow (#1776-#1779). Shares the session + token singletons
  // with the passkey router above.
  app.use('/api/v1/auth', createSessionRouter());
  app.use('/api/v1/api-keys', createApiKeyRevocationRouter());

  // ── Zapier integration ─────────────────────────────────────────────────────
  app.use('/api/v1/zapier', createZapierRouter(zapierService));

  // ── QuickBooks integration ─────────────────────────────────────────────────
  app.use('/api/v1/quickbooks', createQuickBooksRouter(qbOAuthService, qbSyncService));

  // ── FreshBooks integration (issue #1238) ───────────────────────────────────
  app.use(
    '/api/v1/freshbooks',
    createFreshBooksRouter(fbOAuthService, fbSyncService, {
      successRedirectUrl:
        process.env['FB_SUCCESS_REDIRECT_URL'] ?? 'subtrackr://integrations/freshbooks',
    }),
  );

  // ── Stripe Billing (issue #1239) ───────────────────────────────────────────
  // The webhook route receives a Buffer body (see the express.raw registration
  // above) and the router decodes it only after the signature verifies.
  app.use(
    '/api/v1/stripe/billing',
    createStripeBillingRouter({
      service: stripeBillingService,
      verifier: stripeWebhookVerifier,
    }),
  );

  // ── Paddle Billing (issue #1240) ───────────────────────────────────────────
  app.use(
    '/api/v1/paddle',
    createPaddleRouter({
      adapter: paddleAdapter,
      verifier: paddleWebhookVerifier,
    }),
  );

  // ── Payment splitting (issue #1720) ────────────────────────────────────────
  // POST /api/v1/payments/split — split a charge across multiple destination accounts.
  // The router itself adds the /payments prefix to the route path.
  app.use('/api/v1', createPaymentSplitRouter());

  // ── Webhook signature verification demo endpoint ───────────────────────────
  // Uses captureRawBody only on this specific route so the stream isn't
  // consumed before express.json() processes all other routes.
  const webhookVerifyMw = createWebhookVerificationMiddleware(webhookKeyStore, {
    onFailure: (req, reason) => {
      console.warn(`[Webhook] Verification failed from ${req.ip}: ${reason}`);
    },
  });

  app.post(
    '/api/v1/webhooks/verify',
    captureRawBody,
    webhookVerifyMw,
    (_req: Request, res: Response) => {
      res.json({ success: true, message: 'Signature verified', verified: true });
    },
  );

  // ── Calendar sync routes ───────────────────────────────────────────────────

  const calRouter = express.Router();

  // Connections
  calRouter.post('/connections', (req: Request, res: Response) => {
    const result = calendarController.createConnection(req.body);
    res.status(result.success ? 201 : (result.status ?? 400)).json(result);
  });
  calRouter.get('/connections', (req: Request, res: Response) => {
    const userId = req.query['userId'] as string;
    if (!userId) { res.status(400).json({ success: false, error: 'userId required' }); return; }
    res.json(calendarController.listConnections(userId));
  });
  calRouter.get('/connections/:id', (req: Request, res: Response) => {
    res.json(calendarController.getConnection(req.params.id));
  });
  calRouter.patch('/connections/:id', (req: Request, res: Response) => {
    const result = calendarController.updateConnectionSettings(req.params.id, req.body);
    if (result.success) icalFeedCache.invalidate(req.params.id);
    res.json(result);
  });
  calRouter.delete('/connections/:id', (req: Request, res: Response) => {
    const result = calendarController.disconnectConnection(req.params.id);
    if (result.success) icalFeedCache.invalidate(req.params.id);
    res.json(result);
  });

  // Events
  calRouter.post('/connections/:id/events', (req: Request, res: Response) => {
    const result = calendarController.createEvent(req.params.id, req.body);
    if (result.success) icalFeedCache.invalidate(req.params.id);
    res.status(result.success ? 201 : (result.status ?? 400)).json(result);
  });
  calRouter.get('/connections/:id/events', (req: Request, res: Response) => {
    res.json(calendarController.listEvents(req.params.id));
  });
  calRouter.patch('/events/:id', (req: Request, res: Response) => {
    const result = calendarController.updateEvent(req.params.id, req.body);
    if (result.success) icalFeedCache.invalidate(String((result.data as { connectionId?: string } | undefined)?.connectionId ?? ''));
    res.json(result);
  });
  calRouter.delete('/events/:id', (req: Request, res: Response) => {
    const result = calendarController.deleteEvent(req.params.id);
    if (result.success) icalFeedCache.invalidate(String((result.data as { connectionId?: string } | undefined)?.connectionId ?? ''));
    res.json(result);
  });
  calRouter.get('/subscriptions/:subId/events', (req: Request, res: Response) => {
    res.json(calendarController.listEventsBySubscription(req.params.subId));
  });
  calRouter.post('/billing-events', (req: Request, res: Response) => {
    const result = calendarController.createUpcomingBillingEvents(req.body);
    res.status(result.success ? 201 : (result.status ?? 400)).json(result);
  });

  // Sync operations
  calRouter.post('/connections/:id/sync/push', (req: Request, res: Response) => {
    const result = calendarController.pushSync(req.params.id);
    icalFeedCache.invalidate(req.params.id);
    res.json(result);
  });
  calRouter.post('/connections/:id/sync/pull', (req: Request, res: Response) => {
    const result = calendarController.pullSync(req.params.id, req.body?.remoteChanges ?? []);
    icalFeedCache.invalidate(req.params.id);
    res.json(result);
  });
  calRouter.post('/connections/:id/sync/full', (req: Request, res: Response) => {
    const result = calendarController.fullSync(req.params.id, req.body?.remoteChanges ?? []);
    icalFeedCache.invalidate(req.params.id);
    res.json(result);
  });

  // ICS export
  calRouter.get('/connections/:id/export.ics', (req: Request, res: Response) => {
    const result = calendarController.exportICS(req.params.id);
    if (!result.success) { res.status(result.status ?? 404).json(result); return; }
    res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="subscriptions.ics"');
    res.send(result.data?.ics);
  });

  calRouter.get('/feed.ics/:connectionId', (req: Request, res: Response) => {
    try {
      const lookup = icalFeedCache.getOrCreate(req.params.connectionId, () => {
        const result = calendarController.exportICS(req.params.connectionId);
        if (!result.success || !result.data?.ics) {
          throw new Error(result.error ?? 'iCal feed not found');
        }
        return result.data.ics;
      });
      const requestLogger = (req as unknown as {
        log?: { info: (message: string, context?: unknown) => void };
      }).log;
      requestLogger?.info('iCal feed cache lookup', {
        connectionId: req.params.connectionId,
        cache: lookup.hit ? 'hit' : 'miss',
      });
      res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
      res.setHeader('Cache-Control', 'private, max-age=300, stale-while-revalidate=900');
      res.setHeader('X-SubTrackr-Cache', lookup.hit ? 'HIT' : 'MISS');
      res.send(lookup.value);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'iCal feed not found';
      const requestLogger = (req as unknown as {
        log?: { warn: (message: string, context?: unknown) => void };
      }).log;
      requestLogger?.warn('iCal feed request failed', {
        connectionId: req.params.connectionId,
        error: message,
      });
      res.status(message.toLowerCase().includes('not found') ? 404 : 400).json({
        success: false,
        error: message,
      });
    }
  });

  // Webhook notifications from calendar providers
  calRouter.post('/webhook', (req: Request, res: Response) => {
    res.json(calendarController.handleWebhook(req.body));
  });

  // Preferences
  calRouter.put('/preferences', (req: Request, res: Response) => {
    res.json(calendarController.setSyncPreferences(req.body));
  });
  calRouter.get('/preferences', (req: Request, res: Response) => {
    const userId = req.query['userId'] as string;
    if (!userId) { res.status(400).json({ success: false, error: 'userId required' }); return; }
    res.json(calendarController.getSyncPreferences(userId));
  });

  // ── Renewal Reminder routes ────────────────────────────────────────────────

  calRouter.post('/reminders/schedule', (req: Request, res: Response) => {
    const result = reminderController.scheduleRenewals(req.body);
    res.status(result.success ? 200 : (result.status ?? 400)).json(result);
  });

  calRouter.post('/reminders/schedule/:subscriptionId', (req: Request, res: Response) => {
    const result = reminderController.scheduleForSubscription(req.params.subscriptionId, req.body);
    res.status(result.success ? 200 : (result.status ?? 400)).json(result);
  });

  calRouter.delete('/reminders/:subscriptionId', (req: Request, res: Response) => {
    const result = reminderController.cancelReminders(req.params.subscriptionId);
    res.json(result);
  });

  calRouter.get('/reminders/subscription/:subscriptionId', (req: Request, res: Response) => {
    res.json(reminderController.getBySubscription(req.params.subscriptionId));
  });

  calRouter.get('/reminders/user/:userId', (req: Request, res: Response) => {
    res.json(reminderController.getByUser(req.params.userId));
  });

  calRouter.get('/reminders/upcoming', (req: Request, res: Response) => {
    const result = reminderController.getUpcoming(
      req.query['withinDays'] as string | undefined,
      req.query['now'] as string | undefined,
    );
    res.status(result.success ? 200 : (result.status ?? 400)).json(result);
  });

  calRouter.post('/reminders/process', (req: Request, res: Response) => {
    const result = reminderController.processReminders(req.body);
    res.status(result.success ? 200 : (result.status ?? 400)).json(result);
  });

  calRouter.get('/reminders/config', (_req: Request, res: Response) => {
    res.json(reminderController.getConfig());
  });

  calRouter.put('/reminders/config', (req: Request, res: Response) => {
    const result = reminderController.updateConfig(req.body);
    res.status(result.success ? 200 : (result.status ?? 400)).json(result);
  });

  app.use('/api/v1/calendar', calRouter);

  // ── 404 fallback ───────────────────────────────────────────────────────────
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
