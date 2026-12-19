/**
 * Snooze token routes: preview and redeem a signed snooze capability.
 *
 * A snooze token (see ml-service/app/snooze_token.ts) arrives through an email
 * or SMS link. These routes are reachable without a session, so they are the
 * abuse surface for that token:
 *
 * - every request is rate limited per client IP, failed verifications have a
 *   much lower per-IP budget (so tokens cannot be guessed or sprayed), each
 *   token has its own attempt budget, and redemptions are limited per user;
 * - redeem verifies the *intent*: the scope and end time the client asks for
 *   must match what the server signed, and the token's subject must match the
 *   signed-in user when there is one;
 * - each token is single-use. Replaying it returns the original result
 *   without running the snooze again.
 *
 * Raw tokens and IP addresses are never logged; only the token hash is.
 */
import {
  hashSnoozeToken,
  SNOOZE_TOKEN_HEADER,
  tryVerifySnoozeToken,
  type SnoozeTokenErrorCode,
  type SnoozeTokenPayload,
} from '../../../ml-service/app/snooze_token';

// ── Framework-agnostic request/response shapes (Express satisfies these) ─────

export interface SnoozeRouteRequest {
  headers?: Record<string, string | string[] | undefined>;
  ip?: string;
  body?: unknown;
  /** Set by auth middleware when the caller has a session. */
  user?: { id?: string };
  log?: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
    error(message: string, meta?: Record<string, unknown>): void;
  };
}

export interface SnoozeRouteResponse {
  status(code: number): SnoozeRouteResponse;
  json(body: unknown): void;
  setHeader(name: string, value: string): void;
}

type Handler = (req: SnoozeRouteRequest, res: SnoozeRouteResponse) => Promise<void>;

export interface SnoozeRouter {
  post(path: string, handler: Handler): void;
}

// ── Rate limiting ────────────────────────────────────────────────────────────

export interface RateLimitRule {
  limit: number;
  windowMs: number;
}

export interface SnoozeRateLimits {
  /** All requests from one client IP. */
  perIp: RateLimitRule;
  /** Failed verifications from one client IP (guessing / spraying). */
  failuresPerIp: RateLimitRule;
  /** Attempts with one token, preview and redeem combined. */
  perToken: RateLimitRule;
  /** Successful redemptions for one user. */
  redeemsPerUser: RateLimitRule;
}

export const DEFAULT_SNOOZE_RATE_LIMITS: SnoozeRateLimits = {
  perIp: { limit: 60, windowMs: 10 * 60 * 1000 },
  failuresPerIp: { limit: 5, windowMs: 15 * 60 * 1000 },
  perToken: { limit: 10, windowMs: 60 * 60 * 1000 },
  redeemsPerUser: { limit: 20, windowMs: 24 * 60 * 60 * 1000 },
};

export type RateLimitName = keyof SnoozeRateLimits;

/**
 * Fixed-window counters. `peek` reads without counting; `hit` counts one.
 * Both return the count in the current window and when that window resets.
 * Implement with Redis INCR + PEXPIRE when running more than one instance.
 */
export interface SnoozeRateLimitStore {
  peek(key: string, windowMs: number, now: number): { count: number; resetAt: number };
  hit(key: string, windowMs: number, now: number): { count: number; resetAt: number };
}

export function createMemoryRateLimitStore(maxKeys = 50_000): SnoozeRateLimitStore {
  const windows = new Map<string, { count: number; resetAt: number }>();

  const current = (key: string, windowMs: number, now: number) => {
    const entry = windows.get(key);
    if (entry && entry.resetAt > now) return entry;
    return { count: 0, resetAt: now + windowMs };
  };

  return {
    peek(key, windowMs, now) {
      const { count, resetAt } = current(key, windowMs, now);
      return { count, resetAt };
    },
    hit(key, windowMs, now) {
      const entry = current(key, windowMs, now);
      entry.count += 1;
      windows.delete(key);
      windows.set(key, entry);
      if (windows.size > maxKeys) {
        for (const [candidate, value] of windows) {
          if (value.resetAt <= now) windows.delete(candidate);
        }
        // Still full: drop the least recently hit keys. Map order is insertion order.
        for (const candidate of windows.keys()) {
          if (windows.size <= maxKeys) break;
          windows.delete(candidate);
        }
      }
      return { count: entry.count, resetAt: entry.resetAt };
    },
  };
}

// ── Single-use redemption ────────────────────────────────────────────────────

export type RedemptionClaim =
  | { status: 'claimed' }
  | { status: 'pending' }
  | { status: 'done'; snoozedUntil: number }
  | { status: 'full' };

/**
 * Remembers redeemed token hashes until the token expires.
 * Implement with Redis SET NX + EXPIREAT when running more than one instance.
 */
export interface SnoozeRedemptionStore {
  /** Read-only: the snooze end time if this token was already redeemed. */
  peek(tokenHash: string, now: number): number | undefined;
  claim(tokenHash: string, expiresAtMs: number, now: number): RedemptionClaim;
  complete(tokenHash: string, snoozedUntil: number): void;
  release(tokenHash: string): void;
}

export function createMemoryRedemptionStore(maxEntries = 100_000): SnoozeRedemptionStore {
  const entries = new Map<string, { expiresAtMs: number; snoozedUntil?: number }>();
  return {
    peek(tokenHash, now) {
      const entry = entries.get(tokenHash);
      return entry && entry.expiresAtMs > now ? entry.snoozedUntil : undefined;
    },
    claim(tokenHash, expiresAtMs, now) {
      const existing = entries.get(tokenHash);
      if (existing && existing.expiresAtMs > now) {
        return existing.snoozedUntil === undefined
          ? { status: 'pending' }
          : { status: 'done', snoozedUntil: existing.snoozedUntil };
      }
      if (entries.size >= maxEntries) {
        for (const [key, value] of entries) {
          if (value.expiresAtMs <= now) entries.delete(key);
        }
        // Never evict a live entry: that would re-enable replay. Fail closed.
        if (entries.size >= maxEntries) return { status: 'full' };
      }
      entries.set(tokenHash, { expiresAtMs });
      return { status: 'claimed' };
    },
    complete(tokenHash, snoozedUntil) {
      const entry = entries.get(tokenHash);
      if (entry) entry.snoozedUntil = snoozedUntil;
    },
    release(tokenHash) {
      const entry = entries.get(tokenHash);
      if (entry && entry.snoozedUntil === undefined) entries.delete(tokenHash);
    },
  };
}

// ── Intent ───────────────────────────────────────────────────────────────────

export interface SnoozeIntent {
  /** Must equal the scope the token was signed for. */
  scope: string;
  /** Unix seconds. Optional; may shorten the snooze but never extend it. */
  snoozeUntil?: number;
}

export interface ApplySnoozeInput {
  userId: string;
  scope: string;
  snoozeUntil: number;
  reason?: string;
  tokenHash: string;
}

export type SnoozeRouteErrorCode =
  | 'SNOOZE_TOKEN_MISSING'
  | 'SNOOZE_TOKEN_INVALID'
  | 'SNOOZE_TOKEN_FORBIDDEN'
  | 'SNOOZE_INTENT_INVALID'
  | 'SNOOZE_INTENT_MISMATCH'
  | 'SNOOZE_IN_PROGRESS'
  | 'SNOOZE_UNAVAILABLE'
  | 'RATE_LIMIT_EXCEEDED'
  | 'INTERNAL_ERROR';

export interface SnoozeRouteMetrics {
  previewed: number;
  redeemed: number;
  replayed: number;
  rejected: number;
  throttled: number;
  rejectedByCode: Partial<Record<string, number>>;
  throttledByLimit: Partial<Record<RateLimitName, number>>;
}

export interface SnoozeRouteEvent {
  type: 'previewed' | 'redeemed' | 'replayed' | 'rejected' | 'throttled';
  route: 'preview' | 'redeem';
  at: string;
  durationMs: number;
  code?: string;
  limit?: RateLimitName;
  scope?: string;
  tokenHash?: string;
}

export interface SnoozeTokenRouteOptions {
  secret: string;
  /** Persists the snooze. Must be idempotent per `tokenHash`. */
  applySnooze(input: ApplySnoozeInput): Promise<void> | void;
  limits?: Partial<SnoozeRateLimits>;
  rateLimitStore?: SnoozeRateLimitStore;
  redemptionStore?: SnoozeRedemptionStore;
  maxAgeSeconds?: number;
  clockSkewSeconds?: number;
  now?: () => number;
  basePath?: string;
  onEvent?: (event: SnoozeRouteEvent) => void;
}

const MAX_TOKEN_LENGTH = 4096;
const MAX_SCOPE_LENGTH = 64;
const INTENT_FIELDS = new Set(['scope', 'snoozeUntil']);

class RouteError extends Error {
  constructor(
    readonly status: number,
    readonly code: SnoozeRouteErrorCode,
    message: string,
    readonly limit?: RateLimitName,
    readonly retryAfterSeconds?: number
  ) {
    super(message);
  }
}

function mapTokenError(code: SnoozeTokenErrorCode, message: string): RouteError {
  if (code === 'MISSING_SECRET') {
    return new RouteError(500, 'INTERNAL_ERROR', 'Snooze tokens are not configured');
  }
  if (
    code === 'EXPIRED' ||
    code === 'NOT_YET_VALID' ||
    code === 'SCOPE_MISMATCH' ||
    code === 'SUBJECT_MISMATCH'
  ) {
    return new RouteError(403, 'SNOOZE_TOKEN_FORBIDDEN', message);
  }
  return new RouteError(401, 'SNOOZE_TOKEN_INVALID', message);
}

function readToken(req: SnoozeRouteRequest): string | undefined {
  const raw = req.headers?.[SNOOZE_TOKEN_HEADER];
  const token = Array.isArray(raw) ? raw[0] : raw;
  return typeof token === 'string' && token.length > 0 ? token : undefined;
}

function parseIntent(body: unknown, nowSeconds: number): SnoozeIntent {
  const invalid = (message: string) => new RouteError(400, 'SNOOZE_INTENT_INVALID', message);
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw invalid('The request body must be an object');
  }
  const proto = Object.getPrototypeOf(body);
  if (proto !== Object.prototype && proto !== null) {
    throw invalid('The request body must be a plain object');
  }
  const source = body as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    if (!INTENT_FIELDS.has(key)) throw invalid(`Unsupported field "${key.slice(0, 32)}"`);
  }
  const { scope, snoozeUntil } = source;
  if (typeof scope !== 'string' || scope.length === 0 || scope.length > MAX_SCOPE_LENGTH) {
    throw invalid('scope must be a non-empty string of at most 64 characters');
  }
  if (snoozeUntil === undefined) return { scope };
  if (!Number.isSafeInteger(snoozeUntil) || (snoozeUntil as number) <= nowSeconds) {
    throw invalid('snoozeUntil must be a whole number of seconds in the future');
  }
  return { scope, snoozeUntil: snoozeUntil as number };
}

function emptyMetrics(): SnoozeRouteMetrics {
  return {
    previewed: 0,
    redeemed: 0,
    replayed: 0,
    rejected: 0,
    throttled: 0,
    rejectedByCode: {},
    throttledByLimit: {},
  };
}

export function registerSnoozeTokenRoutes(
  router: SnoozeRouter,
  options: SnoozeTokenRouteOptions
): { getMetrics(): SnoozeRouteMetrics; resetMetrics(): void } {
  if (typeof options?.secret !== 'string' || options.secret.length === 0) {
    throw new Error('registerSnoozeTokenRoutes: a snooze token secret is required');
  }
  if (typeof options.applySnooze !== 'function') {
    throw new Error('registerSnoozeTokenRoutes: applySnooze is required');
  }
  const limits: SnoozeRateLimits = { ...DEFAULT_SNOOZE_RATE_LIMITS, ...options.limits };
  for (const [name, rule] of Object.entries(limits)) {
    if (!Number.isSafeInteger(rule.limit) || rule.limit < 1 || !(rule.windowMs > 0)) {
      throw new Error(`registerSnoozeTokenRoutes: invalid rate limit "${name}"`);
    }
  }
  const rateStore = options.rateLimitStore ?? createMemoryRateLimitStore();
  const redemptions = options.redemptionStore ?? createMemoryRedemptionStore();
  const now = options.now ?? Date.now;
  const base = options.basePath ?? '/snooze-tokens';
  let metrics = emptyMetrics();

  /** Throws 429 when `key` has used its budget; counts the request when `count` is set. */
  function enforce(name: RateLimitName, key: string, at: number, count: boolean): void {
    const rule = limits[name];
    const fullKey = `snooze:${name}:${key}`;
    const state = count
      ? rateStore.hit(fullKey, rule.windowMs, at)
      : rateStore.peek(fullKey, rule.windowMs, at);
    const over = count ? state.count > rule.limit : state.count >= rule.limit;
    if (over) {
      throw new RouteError(
        429,
        'RATE_LIMIT_EXCEEDED',
        'Too many snooze requests. Try again later.',
        name,
        Math.max(1, Math.ceil((state.resetAt - at) / 1000))
      );
    }
  }

  function verify(token: string, at: number): SnoozeTokenPayload {
    const result = tryVerifySnoozeToken(token, options.secret, {
      now: at,
      maxAgeSeconds: options.maxAgeSeconds,
      clockSkewSeconds: options.clockSkewSeconds,
    });
    if (!result.ok) throw mapTokenError(result.error.code, result.error.message);
    return result.payload;
  }

  function emit(event: Omit<SnoozeRouteEvent, 'at' | 'durationMs'>, startedAt: number): void {
    options.onEvent?.({
      ...event,
      at: new Date(startedAt).toISOString(),
      durationMs: now() - startedAt,
    });
  }

  function fail(
    route: 'preview' | 'redeem',
    req: SnoozeRouteRequest,
    res: SnoozeRouteResponse,
    error: unknown,
    startedAt: number,
    tokenHash: string | undefined
  ): void {
    const failure =
      error instanceof RouteError
        ? error
        : new RouteError(500, 'INTERNAL_ERROR', 'The snooze could not be applied');
    if (failure.code === 'RATE_LIMIT_EXCEEDED') {
      metrics.throttled += 1;
      const limit = failure.limit as RateLimitName;
      metrics.throttledByLimit[limit] = (metrics.throttledByLimit[limit] ?? 0) + 1;
      res.setHeader('Retry-After', String(failure.retryAfterSeconds ?? 1));
      req.log?.warn('snooze_token.route.throttled', { route, limit });
      emit({ type: 'throttled', route, code: failure.code, limit }, startedAt);
    } else {
      metrics.rejected += 1;
      metrics.rejectedByCode[failure.code] = (metrics.rejectedByCode[failure.code] ?? 0) + 1;
      const meta = { route, code: failure.code, ...(tokenHash ? { tokenHash } : {}) };
      if (failure.status >= 500) {
        req.log?.error('snooze_token.route.failed', {
          ...meta,
          error: error instanceof Error ? error.message : String(error),
        });
      } else {
        req.log?.warn('snooze_token.route.rejected', meta);
      }
      emit({ type: 'rejected', route, code: failure.code, ...(tokenHash ? { tokenHash } : {}) }, startedAt);
    }
    res.setHeader('Cache-Control', 'no-store');
    res.status(failure.status).json({ error: { code: failure.code, message: failure.message } });
  }

  /**
   * Shared front half of both routes: IP budget, failure budget, token budget,
   * then signature verification. A failed verification spends the IP's
   * failure budget.
   */
  function authenticate(req: SnoozeRouteRequest, at: number, ctx: { tokenHash?: string }) {
    const ip = typeof req.ip === 'string' && req.ip.length > 0 ? req.ip : 'unknown';
    enforce('perIp', ip, at, true);
    enforce('failuresPerIp', ip, at, false);
    const token = readToken(req);
    if (!token) {
      throw new RouteError(401, 'SNOOZE_TOKEN_MISSING', 'A snooze token is required');
    }
    if (token.length > MAX_TOKEN_LENGTH) {
      enforce('failuresPerIp', ip, at, true);
      throw new RouteError(401, 'SNOOZE_TOKEN_INVALID', 'Snooze token is too long');
    }
    const tokenHash = hashSnoozeToken(token);
    ctx.tokenHash = tokenHash;
    enforce('perToken', tokenHash, at, true);
    try {
      return { tokenHash, payload: verify(token, at) };
    } catch (error) {
      if (error instanceof RouteError && error.status === 401) {
        enforce('failuresPerIp', ip, at, true);
      }
      throw error;
    }
  }

  router.post(`${base}/preview`, async (req, res) => {
    const startedAt = now();
    const ctx: { tokenHash?: string } = {};
    try {
      const { tokenHash, payload } = authenticate(req, startedAt, ctx);
      metrics.previewed += 1;
      const snoozedUntil = redemptions.peek(tokenHash, startedAt);
      emit({ type: 'previewed', route: 'preview', scope: payload.scope, tokenHash }, startedAt);
      req.log?.info('snooze_token.route.previewed', { scope: payload.scope, tokenHash });
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({
        data: {
          scope: payload.scope,
          expiresAt: payload.expiresAt,
          ...(payload.reason === undefined ? {} : { reason: payload.reason }),
          redeemed: snoozedUntil !== undefined,
          ...(snoozedUntil === undefined ? {} : { snoozedUntil }),
        },
      });
    } catch (error) {
      fail('preview', req, res, error, startedAt, ctx.tokenHash);
    }
  });

  router.post(`${base}/redeem`, async (req, res) => {
    const startedAt = now();
    const ctx: { tokenHash?: string } = {};
    let claimed = false;
    try {
      const { tokenHash, payload } = authenticate(req, startedAt, ctx);
      const nowSeconds = Math.floor(startedAt / 1000);
      const intent = parseIntent(req.body, nowSeconds);

      if (intent.scope !== payload.scope) {
        throw new RouteError(403, 'SNOOZE_INTENT_MISMATCH', 'The token was not issued for this scope');
      }
      if (intent.snoozeUntil !== undefined && intent.snoozeUntil > payload.expiresAt) {
        throw new RouteError(
          403,
          'SNOOZE_INTENT_MISMATCH',
          'snoozeUntil is later than the token allows'
        );
      }
      const sessionUser = req.user?.id;
      if (sessionUser !== undefined && sessionUser !== payload.userId) {
        throw new RouteError(403, 'SNOOZE_INTENT_MISMATCH', 'The token belongs to another user');
      }

      const claim = redemptions.claim(tokenHash, payload.expiresAt * 1000, startedAt);
      if (claim.status === 'done') {
        metrics.replayed += 1;
        emit({ type: 'replayed', route: 'redeem', scope: payload.scope, tokenHash }, startedAt);
        req.log?.info('snooze_token.route.replayed', { scope: payload.scope, tokenHash });
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).json({
          data: { scope: payload.scope, snoozedUntil: claim.snoozedUntil, replayed: true },
        });
        return;
      }
      if (claim.status === 'pending') {
        throw new RouteError(409, 'SNOOZE_IN_PROGRESS', 'This snooze is already being applied');
      }
      if (claim.status === 'full') {
        throw new RouteError(503, 'SNOOZE_UNAVAILABLE', 'Snoozes are temporarily unavailable');
      }
      claimed = true;

      enforce('redeemsPerUser', payload.userId, startedAt, true);

      const snoozeUntil = intent.snoozeUntil ?? payload.expiresAt;
      await options.applySnooze({
        userId: payload.userId,
        scope: payload.scope,
        snoozeUntil,
        tokenHash,
        ...(payload.reason === undefined ? {} : { reason: payload.reason }),
      });
      redemptions.complete(tokenHash, snoozeUntil);
      claimed = false;

      metrics.redeemed += 1;
      emit({ type: 'redeemed', route: 'redeem', scope: payload.scope, tokenHash }, startedAt);
      req.log?.info('snooze_token.route.redeemed', { scope: payload.scope, tokenHash });
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({ data: { scope: payload.scope, snoozedUntil: snoozeUntil, replayed: false } });
    } catch (error) {
      // Let the caller retry after a throttle or a failure to persist.
      if (claimed && ctx.tokenHash) redemptions.release(ctx.tokenHash);
      fail('redeem', req, res, error, startedAt, ctx.tokenHash);
    }
  });

  return {
    getMetrics: () => ({
      ...metrics,
      rejectedByCode: { ...metrics.rejectedByCode },
      throttledByLimit: { ...metrics.throttledByLimit },
    }),
    resetMetrics: () => {
      metrics = emptyMetrics();
    },
  };
}
