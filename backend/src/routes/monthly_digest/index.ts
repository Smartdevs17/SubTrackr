import {
  applyOperatorOverride,
  MonthlyDigestError,
  planMonthlyDigest,
  type MonthlyDigest,
  type MonthlyDigestObservability,
} from '../../../../packages/categorization/monthly_digest';

/**
 * Monthly digest HTTP surface with operator override (issue #2413).
 *
 * The route layer is framework-agnostic: it only needs `{ params, body }` on
 * the request and `status().json()` on the response, which Express satisfies.
 * Persistence and operator authorisation are injected so the surface stays
 * decoupled from any concrete store or identity provider, and the injected
 * clock keeps every response timestamp deterministic in tests.
 */

export interface MonthlyDigestClock {
  now(): Date;
  toISOString(): string;
}

export function createMonthlyDigestClock(
  source: () => Date | string | number = () => new Date(),
): MonthlyDigestClock {
  const now = (): Date => {
    const value = source();
    const date =
      value instanceof Date
        ? new Date(value.getTime())
        : new Date(typeof value === 'number' ? value : String(value));
    if (Number.isNaN(date.getTime())) {
      throw new TypeError('monthly digest clock returned an invalid date');
    }
    return date;
  };
  return Object.freeze({ now, toISOString: () => now().toISOString() });
}

export interface MonthlyDigestStore {
  load(userId: string, period: string): Promise<MonthlyDigest | undefined>;
  save(digest: MonthlyDigest): Promise<MonthlyDigest>;
}

export interface MonthlyDigestRequest {
  body?: unknown;
  params?: Record<string, unknown>;
  query?: Record<string, unknown>;
  log?: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
    error(message: string, meta?: Record<string, unknown>): void;
  };
}

export interface MonthlyDigestResponse {
  status(code: number): MonthlyDigestResponse;
  json(body: unknown): void;
}

type Handler = (req: MonthlyDigestRequest, res: MonthlyDigestResponse) => Promise<void> | void;

export interface MonthlyDigestRouter {
  post(path: string, handler: Handler): void;
  get(path: string, handler: Handler): void;
}

export interface MonthlyDigestRouteOptions {
  store: MonthlyDigestStore;
  /**
   * Decide whether an operator may override a digest. Throwing (or returning
   * false) denies the request. Identity providers and access control are the
   * caller's responsibility.
   */
  authorizeOperator: (operatorId: string) => boolean | Promise<boolean>;
  clock?: MonthlyDigestClock;
  observability?: MonthlyDigestObservability;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function errorBody(error: unknown): { error: { code: string; message: string } } {
  if (error instanceof MonthlyDigestError) {
    return { error: { code: error.code, message: error.message } };
  }
  return { error: { code: 'INTERNAL_ERROR', message: 'internal error' } };
}

function statusFor(error: unknown): number {
  if (error instanceof MonthlyDigestError) {
    if (error.code === 'EMPTY_DIGEST' || error.code === 'ALREADY_FINAL') return 409;
    return 400;
  }
  return 500;
}

function sendError(
  req: MonthlyDigestRequest,
  res: MonthlyDigestResponse,
  error: unknown,
  clock: MonthlyDigestClock,
): void {
  const status = statusFor(error);
  const meta = { at: clock.toISOString(), status };
  if (status >= 500) {
    req.log?.error('monthly_digest.route.failed', { ...meta, error: String(error) });
  } else {
    req.log?.warn('monthly_digest.route.rejected', { ...meta, error: String(error) });
  }
  res.status(status).json(errorBody(error));
}

function emitObservability(
  observability: MonthlyDigestObservability | undefined,
  event: Parameters<NonNullable<MonthlyDigestObservability['log']>>[0],
): void {
  observability?.log?.(event);
}

export function registerMonthlyDigestRoutes(
  router: MonthlyDigestRouter,
  options: MonthlyDigestRouteOptions,
): void {
  const { store, authorizeOperator } = options;
  const clock = options.clock ?? createMonthlyDigestClock();

  router.post('/monthly-digest', (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const digest = planMonthlyDigest({
        userId: body.userId as string,
        period: body.period as string,
        entries: (body.entries ?? []) as never,
        scheduledFor: body.scheduledFor as string,
      });
      void store.save(digest).then(
        (saved) => {
          emitObservability(options.observability, {
            level: 'info',
            event: 'monthly_digest.planned',
            userId: saved.userId,
            details: { period: saved.period },
          });
          req.log?.info('monthly_digest.route.planned', {
            at: clock.toISOString(),
            userId: saved.userId,
            period: saved.period,
          });
          res.status(201).json({ data: saved, meta: { at: clock.toISOString() } });
        },
        (error) => sendError(req, res, error, clock),
      );
    } catch (error) {
      sendError(req, res, error, clock);
    }
  });

  router.get('/monthly-digest/:userId/:period', async (req, res) => {
    const userId = asString(req.params?.userId);
    const period = asString(req.params?.period);
    if (!userId || !period) {
      sendError(req, res, new MonthlyDigestError('INVALID_INPUT', 'userId and period are required'), clock);
      return;
    }
    try {
      const digest = await store.load(userId, period);
      if (!digest) {
        res.status(404).json({
          error: { code: 'NOT_FOUND', message: 'monthly digest not found' },
        });
        return;
      }
      res.status(200).json({ data: digest, meta: { at: clock.toISOString() } });
    } catch (error) {
      sendError(req, res, error, clock);
    }
  });

  router.post('/monthly-digest/:userId/:period/override', async (req, res) => {
    const userId = asString(req.params?.userId);
    const period = asString(req.params?.period);
    if (!userId || !period) {
      sendError(req, res, new MonthlyDigestError('INVALID_INPUT', 'userId and period are required'), clock);
      return;
    }
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const operatorId = typeof body.operatorId === 'string' ? body.operatorId : '';
      const authorized = await authorizeOperator(operatorId);
      if (!authorized) {
        req.log?.warn('monthly_digest.route.override_unauthorized', {
          at: clock.toISOString(),
          operatorId,
        });
        res.status(403).json({
          error: { code: 'FORBIDDEN', message: 'operator is not authorized' },
        });
        return;
      }

      const digest = await store.load(userId, period);
      if (!digest) {
        res.status(404).json({
          error: { code: 'NOT_FOUND', message: 'monthly digest not found' },
        });
        return;
      }

      const updated = applyOperatorOverride(digest, {
        operatorId,
        action: body.action as never,
        reason: body.reason as string,
        appliedAt: clock.toISOString(),
        ...(body.rescheduleTo === undefined ? {} : { rescheduleTo: body.rescheduleTo as string }),
      });
      const saved = await store.save(updated);
      emitObservability(options.observability, {
        level: 'info',
        event: 'monthly_digest.override.applied',
        userId: saved.userId,
        details: {
          period: saved.period,
          action: body.action,
          overrides: saved.overrides.length,
        },
      });
      req.log?.info('monthly_digest.route.override_applied', {
        at: clock.toISOString(),
        userId: saved.userId,
        period: saved.period,
        action: body.action,
      });
      res.status(200).json({ data: saved, meta: { at: clock.toISOString() } });
    } catch (error) {
      sendError(req, res, error, clock);
    }
  });
}
