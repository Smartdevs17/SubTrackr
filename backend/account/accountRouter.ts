import { createHash, createHmac, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import type { Pool } from 'pg';
import { fail, ok } from '../services/shared/apiResponse';

const ACCESS_TOKEN_TTL_SECONDS = 12 * 60 * 60;
const PASSWORD_MIN_LENGTH = 12;
const MAX_SYNC_SUBSCRIPTIONS = 250;
const AUTH_RATE_WINDOW_MS = 15 * 60 * 1000;
const AUTH_RATE_LIMIT = 10;

const authAttempts = new Map<string, { count: number; resetAt: number }>();

interface AccountRequest extends Request {
  accountUserId?: string;
}

interface AccountRouterOptions {
  pool: Pool;
  tokenSecret: string;
  regionOrigins?: Record<string, string>;
  publicOrigin?: string;
}

interface AccountUser {
  id: string;
  email: string;
  name: string;
  region: string;
  emailRemindersEnabled: boolean;
}

interface SubscriptionPayload {
  id: string;
  name: string;
  category: string;
  price: number;
  currency: string;
  billingCycle: string;
  nextBillingDate: string;
  createdAt: string;
  updatedAt: string;
  isActive: boolean;
  notificationsEnabled?: boolean;
  [key: string]: unknown;
}

function asyncHandler(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<void>
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    handler(req, res, next).catch(next);
  };
}

function normalizedEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

function validRegion(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const region = value.trim().toUpperCase();
  return /^[A-Z0-9_-]{2,24}$/.test(region) ? region : null;
}

function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const [algorithm, saltHex, hashHex] = stored.split('$');
  if (algorithm !== 'scrypt' || !saltHex || !hashHex) return false;
  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(hashHex, 'hex');
  const actual = scryptSync(password, salt, expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function issueAccessToken(userId: string, secret: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      sub: userId,
      iss: 'subtrackr',
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + ACCESS_TOKEN_TTL_SECONDS,
    })
  ).toString('base64url');
  const content = `${header}.${payload}`;
  const signature = createHmac('sha256', secret).update(content).digest('base64url');
  return `${content}.${signature}`;
}

function verifyAccessToken(token: string, secret: string): string | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerPart, payloadPart, signaturePart] = parts;

  try {
    const header = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8')) as {
      alg?: string;
    };
    const payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8')) as {
      sub?: string;
      iss?: string;
      exp?: number;
    };
    const expected = createHmac('sha256', secret)
      .update(`${headerPart}.${payloadPart}`)
      .digest();
    const actual = Buffer.from(signaturePart, 'base64url');

    if (
      header.alg !== 'HS256' ||
      payload.iss !== 'subtrackr' ||
      typeof payload.sub !== 'string' ||
      typeof payload.exp !== 'number' ||
      payload.exp <= Math.floor(Date.now() / 1000) ||
      actual.length !== expected.length ||
      !timingSafeEqual(actual, expected)
    ) {
      return null;
    }

    return payload.sub;
  } catch {
    return null;
  }
}

function sendUnauthorized(res: Response, requestId?: string): void {
  res.status(401).json(fail('UNAUTHORIZED', 'A valid access token is required', requestId));
}

function createAuthMiddleware(secret: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (secret.length < 32) {
      res.status(503).json(fail('SERVICE_UNAVAILABLE', 'Account service is not configured'));
      return;
    }
    const authorization = req.header('authorization') ?? '';
    const match = /^Bearer ([A-Za-z0-9._-]+)$/.exec(authorization);
    const userId = match ? verifyAccessToken(match[1], secret) : null;
    if (!userId) {
      sendUnauthorized(res);
      return;
    }
    (req as AccountRequest).accountUserId = userId;
    next();
  };
}

function authRateLimit(req: Request, res: Response, next: NextFunction): void {
  const now = Date.now();
  const key = req.ip ?? 'unknown';
  if (authAttempts.size >= 5_000) {
    for (const [address, entry] of authAttempts) {
      if (now >= entry.resetAt) authAttempts.delete(address);
    }
  }
  const attempt = authAttempts.get(key);
  if (!attempt && authAttempts.size >= 5_000) {
    res.status(429).json(fail('RATE_LIMIT_EXCEEDED', 'Account service is busy; try again later'));
    return;
  }
  if (!attempt || now >= attempt.resetAt) {
    authAttempts.set(key, { count: 1, resetAt: now + AUTH_RATE_WINDOW_MS });
    next();
    return;
  }
  if (attempt.count >= AUTH_RATE_LIMIT) {
    res.status(429).json(fail('RATE_LIMIT_EXCEEDED', 'Too many account requests; try again later'));
    return;
  }
  attempt.count += 1;
  next();
}

function normalizeSubscription(value: unknown): SubscriptionPayload | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const nextBillingDate = new Date(String(raw.nextBillingDate ?? ''));
  const createdAt = raw.createdAt === undefined ? new Date() : new Date(String(raw.createdAt));
  const updatedAt = raw.updatedAt === undefined ? new Date() : new Date(String(raw.updatedAt));
  const allowedCycles = new Set(['monthly', 'yearly', 'weekly', 'custom']);
  if (
    typeof raw.id !== 'string' ||
    raw.id.length < 1 ||
    raw.id.length > 128 ||
    typeof raw.name !== 'string' ||
    raw.name.trim().length < 1 ||
    raw.name.length > 200 ||
    typeof raw.category !== 'string' ||
    raw.category.trim().length < 1 ||
    raw.category.length > 80 ||
    !Number.isFinite(raw.price) ||
    Number(raw.price) < 0 ||
    Number(raw.price) > 9_999_999_999.99 ||
    typeof raw.currency !== 'string' ||
    !/^[A-Za-z]{3}$/.test(raw.currency) ||
    typeof raw.billingCycle !== 'string' ||
    !allowedCycles.has(raw.billingCycle) ||
    Number.isNaN(nextBillingDate.getTime()) ||
    Number.isNaN(createdAt.getTime()) ||
    Number.isNaN(updatedAt.getTime()) ||
    typeof raw.isActive !== 'boolean'
  ) {
    return null;
  }

  const payload: SubscriptionPayload = {
    id: raw.id,
    name: raw.name.trim(),
    category: raw.category,
    price: Number(raw.price),
    currency: raw.currency.toUpperCase(),
    billingCycle: raw.billingCycle,
    nextBillingDate: nextBillingDate.toISOString(),
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
    isActive: raw.isActive,
  };

  const optionalStringKeys = [
    'description',
    'iconUrl',
    'cryptoToken',
    'cryptoStreamId',
    'fiatCurrency',
    'groupId',
    'groupMemberAddress',
    'timezone',
    'billingAggregationId',
  ];
  for (const key of optionalStringKeys) {
    if (typeof raw[key] === 'string' && raw[key].length <= 2_000) payload[key] = raw[key];
  }
  const optionalNumberKeys = [
    'cryptoAmount',
    'gasBudget',
    'totalGasSpent',
    'chargeCount',
    'lastGasCost',
    'fiatPrice',
    'oraclePriceDeviationBps',
  ];
  for (const key of optionalNumberKeys) {
    if (typeof raw[key] === 'number' && Number.isFinite(raw[key])) payload[key] = raw[key];
  }
  if (typeof raw.isCryptoEnabled === 'boolean') payload.isCryptoEnabled = raw.isCryptoEnabled;
  if (typeof raw.notificationsEnabled === 'boolean') {
    payload.notificationsEnabled = raw.notificationsEnabled;
  }
  if (raw.chainType === 'evm' || raw.chainType === 'stellar') payload.chainType = raw.chainType;
  if (typeof raw.chainId === 'number' && Number.isSafeInteger(raw.chainId)) {
    payload.chainId = raw.chainId;
  }
  if (raw.fiatPriceUpdatedAt !== undefined) {
    const fiatPriceUpdatedAt = new Date(String(raw.fiatPriceUpdatedAt));
    if (!Number.isNaN(fiatPriceUpdatedAt.getTime())) {
      payload.fiatPriceUpdatedAt = fiatPriceUpdatedAt.toISOString();
    }
  }
  if (raw.crossChainTransfer && typeof raw.crossChainTransfer === 'object') {
    const transfer = raw.crossChainTransfer as Record<string, unknown>;
    if (
      (transfer.sourceChainType === 'evm' || transfer.sourceChainType === 'stellar') &&
      (transfer.targetChainType === 'evm' || transfer.targetChainType === 'stellar') &&
      typeof transfer.sourceChainId === 'number' &&
      Number.isSafeInteger(transfer.sourceChainId) &&
      typeof transfer.targetChainId === 'number' &&
      Number.isSafeInteger(transfer.targetChainId) &&
      ['pending', 'approved', 'completed', 'failed'].includes(String(transfer.status)) &&
      typeof transfer.initiatedAt === 'string'
    ) {
      const initiatedAt = new Date(transfer.initiatedAt);
      const completedAt =
        typeof transfer.completedAt === 'string' ? new Date(transfer.completedAt) : null;
      if (
        !Number.isNaN(initiatedAt.getTime()) &&
        (completedAt === null || !Number.isNaN(completedAt.getTime()))
      ) {
        payload.crossChainTransfer = {
          sourceChainType: transfer.sourceChainType,
          sourceChainId: transfer.sourceChainId,
          targetChainType: transfer.targetChainType,
          targetChainId: transfer.targetChainId,
          status: transfer.status,
          initiatedAt: initiatedAt.toISOString(),
          ...(completedAt ? { completedAt: completedAt.toISOString() } : {}),
          ...(typeof transfer.transferFee === 'number' && Number.isFinite(transfer.transferFee)
            ? { transferFee: transfer.transferFee }
            : {}),
        };
      }
    }
  }

  return payload;
}

function getRegionOrigin(region: string, options: AccountRouterOptions): string | null {
  const origin =
    options.regionOrigins?.[region] ??
    options.regionOrigins?.[region.toLowerCase()] ??
    options.publicOrigin;
  if (!origin) return null;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'https:' && parsed.hostname !== 'localhost') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    const entities: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    };
    return entities[character];
  });
}

function emailDeliveryConfigured(): boolean {
  return Boolean(process.env.SENDGRID_API_KEY && normalizedEmail(process.env.SENDGRID_FROM_EMAIL));
}

async function sendEmail(to: string, subject: string, html: string): Promise<void> {
  const apiKey = process.env.SENDGRID_API_KEY;
  const from = normalizedEmail(process.env.SENDGRID_FROM_EMAIL);
  if (!apiKey || !from) throw new Error('Email delivery is not configured');

  const response = await fetch('https://api.sendgrid.com/v3/mail/send', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      personalizations: [{ to: [{ email: to }] }],
      from: { email: from },
      subject,
      content: [{ type: 'text/html', value: html }],
    }),
  });
  if (!response.ok) throw new Error(`Email provider returned HTTP ${response.status}`);
}

export function createAccountRouter(options: AccountRouterOptions): Router {
  const router = Router();
  const { pool, tokenSecret } = options;
  const authenticate = createAuthMiddleware(tokenSecret);
  const account = Router();

  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  account.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  router.post(
    '/auth/register',
    authRateLimit,
    asyncHandler(async (req, res) => {
      if (tokenSecret.length < 32) {
        res.status(503).json(fail('SERVICE_UNAVAILABLE', 'Account service is not configured'));
        return;
      }

      const email = normalizedEmail(req.body?.email);
      const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
      const password = req.body?.password;
      const region = req.body?.region === undefined ? 'GLOBAL' : validRegion(req.body.region);
      if (
        !email ||
        !name ||
        name.length > 120 ||
        !region ||
        typeof password !== 'string' ||
        password.length < PASSWORD_MIN_LENGTH ||
        password.length > 128
      ) {
        res.status(400).json(
          fail(
            'VALIDATION_ERROR',
            `Provide a valid email, name, and password between ${PASSWORD_MIN_LENGTH} and 128 characters`
          )
        );
        return;
      }

      if (!emailDeliveryConfigured()) {
        res
          .status(503)
          .json(fail('SERVICE_UNAVAILABLE', 'Email verification is not configured'));
        return;
      }

      const id = randomUUID();
      const verificationToken = randomBytes(32).toString('base64url');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO users (id, email, name, password_hash, region, email_reminders_enabled)
           VALUES ($1, $2, $3, $4, $5, false)`,
          [id, email, name, hashPassword(password), region]
        );
        await client.query(
          `INSERT INTO email_verification_tokens (id, user_id, token_hash, expires_at)
           VALUES ($1, $2, $3, now() + interval '30 minutes')`,
          [randomUUID(), id, createHash('sha256').update(verificationToken).digest('hex')]
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        if ((error as { code?: string }).code === '23505') {
          res.status(409).json(fail('CONFLICT', 'An account with this email already exists'));
          return;
        }
        throw error;
      } finally {
        client.release();
      }

      try {
        await sendEmail(
          email,
          'Verify your SubTrackr account',
          `<p>Hello ${escapeHtml(name)},</p><p>Enter this verification code in SubTrackr to activate your account:</p><p><strong>${verificationToken}</strong></p><p>This code expires in 30 minutes.</p>`
        );
      } catch {
        res
          .status(503)
          .json(fail('SERVICE_UNAVAILABLE', 'Account created, but the verification email could not be sent. Request a new verification code after email service recovers.'));
        return;
      }

      res.status(201).json(ok({ email, verificationRequired: true }));
    })
  );

  router.post(
    '/auth/verify-email',
    authRateLimit,
    asyncHandler(async (req, res) => {
      const token = req.body?.token;
      if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{40,50}$/.test(token)) {
        res.status(400).json(fail('VALIDATION_ERROR', 'A valid verification code is required'));
        return;
      }
      const tokenHash = createHash('sha256').update(token).digest('hex');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const verification = await client.query<{ user_id: string }>(
          `SELECT user_id FROM email_verification_tokens
           WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()
           FOR UPDATE`,
          [tokenHash]
        );
        const userId = verification.rows[0]?.user_id;
        if (!userId) {
          await client.query('ROLLBACK');
          res.status(400).json(fail('VALIDATION_ERROR', 'Verification code is invalid or expired'));
          return;
        }
        await client.query(
          `UPDATE email_verification_tokens SET used_at = now() WHERE token_hash = $1`,
          [tokenHash]
        );
        await client.query(`UPDATE users SET email_verified_at = now() WHERE id = $1`, [userId]);
        await client.query('COMMIT');
        res.json(ok({ verified: true }));
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    })
  );

  router.post(
    '/auth/resend-verification',
    authRateLimit,
    asyncHandler(async (req, res) => {
      const email = normalizedEmail(req.body?.email);
      if (!email) {
        res.status(400).json(fail('VALIDATION_ERROR', 'A valid email is required'));
        return;
      }
      if (!emailDeliveryConfigured()) {
        res.status(503).json(fail('SERVICE_UNAVAILABLE', 'Email verification is not configured'));
        return;
      }

      const userResult = await pool.query<{ id: string; name: string; email_verified_at: Date | null }>(
        `SELECT id, name, email_verified_at FROM users WHERE lower(email) = $1`,
        [email]
      );
      const user = userResult.rows[0];
      if (!user || user.email_verified_at) {
        res.status(202).json(ok({ message: 'If the account needs verification, a code has been sent.' }));
        return;
      }

      const verificationToken = randomBytes(32).toString('base64url');
      await pool.query(
        `UPDATE email_verification_tokens SET used_at = now()
         WHERE user_id = $1 AND used_at IS NULL`,
        [user.id]
      );
      await pool.query(
        `INSERT INTO email_verification_tokens (id, user_id, token_hash, expires_at)
         VALUES ($1, $2, $3, now() + interval '30 minutes')`,
        [randomUUID(), user.id, createHash('sha256').update(verificationToken).digest('hex')]
      );
      try {
        await sendEmail(
          email,
          'Verify your SubTrackr account',
          `<p>Hello ${escapeHtml(user.name)},</p><p>Enter this verification code in SubTrackr:</p><p><strong>${verificationToken}</strong></p><p>This code expires in 30 minutes.</p>`
        );
      } catch {
        res.status(503).json(fail('SERVICE_UNAVAILABLE', 'Verification email could not be sent'));
        return;
      }
      res.status(202).json(ok({ message: 'If the account needs verification, a code has been sent.' }));
    })
  );

  router.post(
    '/auth/login',
    authRateLimit,
    asyncHandler(async (req, res) => {
      if (tokenSecret.length < 32) {
        res.status(503).json(fail('SERVICE_UNAVAILABLE', 'Account service is not configured'));
        return;
      }
      const email = normalizedEmail(req.body?.email);
      const password = req.body?.password;
      if (!email || typeof password !== 'string' || password.length > 128) {
        res.status(401).json(fail('UNAUTHORIZED', 'Email or password is incorrect'));
        return;
      }

      const result = await pool.query<{
        id: string;
        email: string;
        name: string;
        region: string;
        email_reminders_enabled: boolean;
        password_hash: string | null;
        email_verified_at: Date | null;
      }>(
        `SELECT id, email, name, region, email_reminders_enabled, password_hash, email_verified_at
         FROM users WHERE lower(email) = $1 LIMIT 1`,
        [email]
      );
      const row = result.rows[0];
      if (!row?.password_hash || !verifyPassword(password, row.password_hash)) {
        res.status(401).json(fail('UNAUTHORIZED', 'Email or password is incorrect'));
        return;
      }
      if (!row.email_verified_at) {
        res.status(403).json(fail('FORBIDDEN', 'Verify your email before signing in'));
        return;
      }

      const user: AccountUser = {
        id: row.id,
        email: row.email,
        name: row.name,
        region: row.region,
        emailRemindersEnabled: row.email_reminders_enabled,
      };
      res.json(ok({ user, token: issueAccessToken(row.id, tokenSecret) }));
    })
  );

  router.get(
    '/guest-links/:token',
    asyncHandler(async (req, res) => {
      const token = req.params.token;
      if (!/^[A-Za-z0-9_-]{40,50}$/.test(token)) {
        res.status(404).json(fail('NOT_FOUND', 'Guest link is unavailable'));
        return;
      }
      const tokenHash = createHash('sha256').update(token).digest('hex');
      const result = await pool.query<{
        region: string;
        expires_at: Date;
        revoked_at: Date | null;
        payload: SubscriptionPayload;
      }>(
        `SELECT l.region, l.expires_at, l.revoked_at, s.payload
         FROM guest_access_links l
         JOIN user_subscriptions s
           ON s.owner_id = l.owner_id AND s.subscription_id = l.subscription_id
         WHERE l.token_hash = $1`,
        [tokenHash]
      );
      const link = result.rows[0];
      if (
        !link ||
        link.revoked_at ||
        new Date(link.expires_at).getTime() <= Date.now()
      ) {
        res.status(404).json(fail('NOT_FOUND', 'Guest link is unavailable'));
        return;
      }

      const guestData = {
        region: link.region,
        regionOrigin: getRegionOrigin(link.region, options),
        subscription: {
          name: link.payload.name,
          category: link.payload.category,
          price: link.payload.price,
          currency: link.payload.currency,
          billingCycle: link.payload.billingCycle,
          nextBillingDate: link.payload.nextBillingDate,
        },
      };
      res.setHeader('Cache-Control', 'no-store');
      if (req.accepts('html')) {
        const name = escapeHtml(guestData.subscription.name);
        const category = escapeHtml(guestData.subscription.category);
        const currency = escapeHtml(guestData.subscription.currency);
        const cycle = escapeHtml(guestData.subscription.billingCycle);
        const renewalDate = escapeHtml(
          new Date(guestData.subscription.nextBillingDate).toLocaleDateString()
        );
        res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.type('html').send(
          `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Shared subscription</title><style>body{font:16px system-ui,sans-serif;max-width:36rem;margin:10vh auto;padding:0 1.25rem;color:#172033}main{border:1px solid #d5d9e2;border-radius:12px;padding:1.5rem}small{color:#5b6475}</style><main><h1>${name}</h1><p>${currency} ${guestData.subscription.price.toFixed(2)} / ${cycle}</p><p>Category: ${category}</p><p>Next renewal: ${renewalDate}</p><small>Read-only guest view · Region ${escapeHtml(guestData.region)}</small></main></html>`
        );
        return;
      }
      res.json(ok(guestData));
    })
  );

  account.use(authenticate);

  account.get(
    '/me',
    asyncHandler(async (req, res) => {
      const userId = (req as AccountRequest).accountUserId!;
      const result = await pool.query<{
        id: string;
        email: string;
        name: string;
        region: string;
        email_reminders_enabled: boolean;
      }>(
        `SELECT id, email, name, region, email_reminders_enabled FROM users WHERE id = $1`,
        [userId]
      );
      const row = result.rows[0];
      if (!row) {
        sendUnauthorized(res);
        return;
      }
      res.json(
        ok({
          user: {
            id: row.id,
            email: row.email,
            name: row.name,
            region: row.region,
            emailRemindersEnabled: row.email_reminders_enabled,
          },
        })
      );
    })
  );

  account.get(
    '/subscriptions',
    asyncHandler(async (req, res) => {
      const userId = (req as AccountRequest).accountUserId!;
      const result = await pool.query<{ payload: SubscriptionPayload }>(
        `SELECT payload FROM user_subscriptions WHERE owner_id = $1 ORDER BY updated_at DESC`,
        [userId]
      );
      res.json(ok({ subscriptions: result.rows.map((row) => row.payload) }));
    })
  );

  account.put(
    '/subscriptions',
    asyncHandler(async (req, res) => {
      const userId = (req as AccountRequest).accountUserId!;
      const input = req.body?.subscriptions;
      if (
        !Array.isArray(input) ||
        input.length > MAX_SYNC_SUBSCRIPTIONS ||
        input.some((subscription) => normalizeSubscription(subscription) === null)
      ) {
        res.status(400).json(
          fail('VALIDATION_ERROR', `subscriptions must be an array of up to ${MAX_SYNC_SUBSCRIPTIONS} valid items`)
        );
        return;
      }

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const subscriptionIds = input.map((subscription) =>
          (subscription as Record<string, unknown>).id as string
        );
        await client.query(
          `DELETE FROM renewal_email_deliveries
           WHERE owner_id = $1 AND NOT (subscription_id = ANY($2::text[]))`,
          [userId, subscriptionIds]
        );
        await client.query(
          `DELETE FROM user_subscriptions
           WHERE owner_id = $1 AND NOT (subscription_id = ANY($2::text[]))`,
          [userId, subscriptionIds]
        );
        for (const raw of input) {
          const subscription = normalizeSubscription(raw)!;
          await client.query(
            `INSERT INTO user_subscriptions (owner_id, subscription_id, payload, updated_at)
             VALUES ($1, $2, $3::jsonb, now())
             ON CONFLICT (owner_id, subscription_id)
             DO UPDATE SET payload = EXCLUDED.payload, updated_at = now()`,
            [userId, subscription.id, JSON.stringify(subscription)]
          );
        }
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }

      const result = await pool.query<{ payload: SubscriptionPayload }>(
        `SELECT payload FROM user_subscriptions WHERE owner_id = $1 ORDER BY updated_at DESC`,
        [userId]
      );
      res.json(ok({ subscriptions: result.rows.map((row) => row.payload) }));
    })
  );

  account.post(
    '/subscriptions/:id/adjustment-preview',
    asyncHandler(async (req, res) => {
      const userId = (req as AccountRequest).accountUserId!;
      const newPrice = req.body?.newPrice;
      if (
        typeof newPrice !== 'number' ||
        !Number.isFinite(newPrice) ||
        newPrice < 0 ||
        newPrice > 9_999_999_999.99
      ) {
        res.status(400).json(fail('VALIDATION_ERROR', 'newPrice must be a non-negative number'));
        return;
      }

      const result = await pool.query<{ payload: SubscriptionPayload }>(
        `SELECT payload FROM user_subscriptions WHERE owner_id = $1 AND subscription_id = $2`,
        [userId, req.params.id]
      );
      const subscription = result.rows[0]?.payload;
      if (!subscription) {
        res.status(404).json(fail('NOT_FOUND', 'Subscription not found'));
        return;
      }

      const periodDays: Record<string, number> = {
        weekly: 7,
        monthly: 30,
        yearly: 365,
        custom: 30,
      };
      const period = periodDays[subscription.billingCycle] ?? 30;
      const remainingDays = Math.max(
        0,
        Math.ceil((new Date(subscription.nextBillingDate).getTime() - Date.now()) / 86_400_000)
      );
      const delta = ((newPrice - subscription.price) * remainingDays) / period;
      res.json(
        ok({
          subscriptionId: subscription.id,
          currency: subscription.currency,
          amount: Math.round(Math.abs(delta) * 100) / 100,
          isCredit: delta < 0,
          remainingDays,
          effectiveDate: 'immediate',
          paymentProcessed: false,
        })
      );
    })
  );

  account.patch(
    '/preferences',
    asyncHandler(async (req, res) => {
      const userId = (req as AccountRequest).accountUserId!;
      const region = req.body?.region === undefined ? undefined : validRegion(req.body.region);
      const emailRemindersEnabled =
        req.body?.emailRemindersEnabled === undefined
          ? undefined
          : req.body.emailRemindersEnabled;
      if (
        (req.body?.region !== undefined && !region) ||
        (emailRemindersEnabled !== undefined && typeof emailRemindersEnabled !== 'boolean')
      ) {
        res.status(400).json(fail('VALIDATION_ERROR', 'Invalid account preference'));
        return;
      }

      if (emailRemindersEnabled === true) {
        if (!emailDeliveryConfigured()) {
          res.status(503).json(fail('SERVICE_UNAVAILABLE', 'Email reminders are not configured'));
          return;
        }
        const verification = await pool.query<{ email_verified_at: Date | null }>(
          `SELECT email_verified_at FROM users WHERE id = $1`,
          [userId]
        );
        if (!verification.rows[0]?.email_verified_at) {
          res.status(403).json(fail('FORBIDDEN', 'Verify your email before enabling reminders'));
          return;
        }
      }

      const result = await pool.query(
        `UPDATE users
         SET region = COALESCE($2, region),
             email_reminders_enabled = COALESCE($3, email_reminders_enabled)
         WHERE id = $1
         RETURNING id, email, name, region, email_reminders_enabled`,
        [userId, region ?? null, emailRemindersEnabled ?? null]
      );
      if (!result.rows[0]) {
        sendUnauthorized(res);
        return;
      }
      const row = result.rows[0] as {
        id: string;
        email: string;
        name: string;
        region: string;
        email_reminders_enabled: boolean;
      };
      res.json(
        ok({
          user: {
            id: row.id,
            email: row.email,
            name: row.name,
            region: row.region,
            emailRemindersEnabled: row.email_reminders_enabled,
          },
        })
      );
    })
  );

  account.post(
    '/guest-links',
    asyncHandler(async (req, res) => {
      const userId = (req as AccountRequest).accountUserId!;
      const subscriptionId = req.body?.subscriptionId;
      const region = validRegion(req.body?.region);
      if (typeof subscriptionId !== 'string' || !region) {
        res.status(400).json(fail('VALIDATION_ERROR', 'subscriptionId and region are required'));
        return;
      }

      const subscriptionResult = await pool.query<{ payload: SubscriptionPayload }>(
        `SELECT payload FROM user_subscriptions WHERE owner_id = $1 AND subscription_id = $2`,
        [userId, subscriptionId]
      );
      if (!subscriptionResult.rows[0]) {
        res.status(404).json(fail('NOT_FOUND', 'Subscription not found'));
        return;
      }

      const origin = getRegionOrigin(region, options);
      if (!origin) {
        res.status(503).json(fail('SERVICE_UNAVAILABLE', `No guest-link origin is configured for ${region}`));
        return;
      }

      const token = randomBytes(32).toString('base64url');
      const id = randomUUID();
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      await pool.query(
        `INSERT INTO guest_access_links
           (id, owner_id, subscription_id, token_hash, region, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          id,
          userId,
          subscriptionId,
          createHash('sha256').update(token).digest('hex'),
          region,
          expiresAt,
        ]
      );
      res.status(201).json(
        ok({
          id,
          url: `${origin}/api/v1/guest-links/${token}`,
          region,
          expiresAt: expiresAt.toISOString(),
        })
      );
    })
  );

  account.get(
    '/guest-links',
    asyncHandler(async (req, res) => {
      const userId = (req as AccountRequest).accountUserId!;
      const subscriptionId =
        typeof req.query.subscriptionId === 'string' ? req.query.subscriptionId : null;
      const result = await pool.query<{
        id: string;
        subscription_id: string;
        region: string;
        expires_at: Date;
        revoked_at: Date | null;
      }>(
        `SELECT id, subscription_id, region, expires_at, revoked_at
         FROM guest_access_links
         WHERE owner_id = $1 AND ($2::text IS NULL OR subscription_id = $2)
         ORDER BY created_at DESC`,
        [userId, subscriptionId]
      );
      res.json(
        ok({
          links: result.rows.map((row) => ({
            id: row.id,
            subscriptionId: row.subscription_id,
            region: row.region,
            expiresAt: row.expires_at,
            revokedAt: row.revoked_at,
          })),
        })
      );
    })
  );

  account.delete(
    '/guest-links/:id',
    asyncHandler(async (req, res) => {
      const userId = (req as AccountRequest).accountUserId!;
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.params.id)) {
        res.status(404).json(fail('NOT_FOUND', 'Active guest link not found'));
        return;
      }
      const result = await pool.query(
        `UPDATE guest_access_links
         SET revoked_at = now()
         WHERE id = $1 AND owner_id = $2 AND revoked_at IS NULL
         RETURNING id`,
        [req.params.id, userId]
      );
      if (result.rowCount === 0) {
        res.status(404).json(fail('NOT_FOUND', 'Active guest link not found'));
        return;
      }
      res.json(ok({ revoked: true }));
    })
  );

  router.use('/account', account);
  return router;
}

export async function enqueueRenewalReminderEmails(
  pool: Pool,
  now: Date = new Date()
): Promise<number> {
  const dueBy = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const due = await pool.query<{
    owner_id: string;
    subscription_id: string;
    email: string;
    payload: SubscriptionPayload;
  }>(
    `SELECT s.owner_id, s.subscription_id, u.email, s.payload
     FROM user_subscriptions s
     JOIN users u ON u.id = s.owner_id
     WHERE u.email_reminders_enabled = true
       AND (s.payload->>'isActive')::boolean = true
       AND COALESCE((s.payload->>'notificationsEnabled')::boolean, true) = true
       AND (s.payload->>'nextBillingDate')::timestamptz > $1
       AND (s.payload->>'nextBillingDate')::timestamptz <= $2`,
    [now, dueBy]
  );

  for (const row of due.rows) {
    const renewalDate = new Date(row.payload.nextBillingDate).toISOString().slice(0, 10);
    await pool.query(
      `INSERT INTO renewal_email_deliveries
         (owner_id, subscription_id, renewal_date, recipient, subscription_name, currency, amount)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (owner_id, subscription_id, renewal_date) DO NOTHING`,
      [
        row.owner_id,
        row.subscription_id,
        renewalDate,
        row.email,
        row.payload.name,
        row.payload.currency,
        row.payload.price,
      ]
    );
  }

  const apiKey = process.env.SENDGRID_API_KEY;
  const sender = normalizedEmail(process.env.SENDGRID_FROM_EMAIL);
  if (!apiKey || !sender) return 0;

  const pending = await pool.query<{
    id: string;
    recipient: string;
    subscription_name: string;
    currency: string;
    amount: string;
    renewal_date: string;
    attempts: number;
  }>(
    `SELECT d.id, d.recipient, d.subscription_name, d.currency, d.amount, d.renewal_date, d.attempts
     FROM renewal_email_deliveries d
     JOIN users u ON u.id = d.owner_id
     JOIN user_subscriptions s
       ON s.owner_id = d.owner_id AND s.subscription_id = d.subscription_id
     WHERE d.status = 'pending' AND d.next_attempt_at <= $1
       AND d.renewal_date >= CURRENT_DATE
       AND u.email_reminders_enabled = true
       AND s.payload->>'isActive' = 'true'
       AND COALESCE((s.payload->>'notificationsEnabled')::boolean, true) = true
       AND (s.payload->>'nextBillingDate')::date = d.renewal_date
     ORDER BY d.queued_at
     LIMIT 100`,
    [now]
  );
  let sent = 0;
  for (const row of pending.rows) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const locked = await client.query(
        `SELECT id FROM renewal_email_deliveries
         WHERE id = $1 AND status = 'pending' AND next_attempt_at <= $2
         FOR UPDATE SKIP LOCKED`,
        [row.id, now]
      );
      if (locked.rowCount === 0) {
        await client.query('ROLLBACK');
        continue;
      }

      const subject = `Renewal reminder: ${row.subscription_name.replace(/[\r\n]/g, ' ')}`;
      const html = `<p>Your ${escapeHtml(row.subscription_name)} subscription renews on ${escapeHtml(
        new Date(row.renewal_date).toLocaleDateString()
      )}.</p><p>Amount: ${escapeHtml(row.currency)} ${Number(row.amount).toFixed(2)}</p>`;
      try {
        const response = await fetch('https://api.sendgrid.com/v3/mail/send', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            personalizations: [{ to: [{ email: row.recipient }] }],
            from: { email: sender },
            subject,
            content: [{ type: 'text/html', value: html }],
          }),
        });
        if (!response.ok) throw new Error(`SendGrid returned HTTP ${response.status}`);
        await client.query(
          `UPDATE renewal_email_deliveries
           SET status = 'sent', sent_at = now(), last_error = NULL
           WHERE id = $1`,
          [row.id]
        );
        sent += 1;
      } catch (error) {
        const retryMinutes = Math.min(5 * 2 ** Math.min(row.attempts, 6), 360);
        await client.query(
          `UPDATE renewal_email_deliveries
           SET attempts = attempts + 1,
               next_attempt_at = now() + ($2 * interval '1 minute'),
               last_error = $3
           WHERE id = $1`,
          [
            row.id,
            retryMinutes,
            error instanceof Error ? error.message.slice(0, 300) : 'Email delivery failed',
          ]
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  return sent;
}
