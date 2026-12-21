import {
  IncludedAllotmentError,
  type IncludedAllotmentTrait,
} from '../../../packages/subscriptions/included_allotment';

export interface IncludedAllotmentClock {
  now(): Date;
  toISOString(): string;
}

export function createIncludedAllotmentClock(
  source: () => Date | string | number = () => new Date(),
): IncludedAllotmentClock {
  const now = (): Date => {
    const value = source();
    const date =
      value instanceof Date
        ? new Date(value.getTime())
        : new Date(typeof value === 'number' ? value : String(value));
    if (Number.isNaN(date.getTime())) {
      throw new TypeError('included allotment clock returned an invalid date');
    }
    return date;
  };
  return Object.freeze({ now, toISOString: () => now().toISOString() });
}

export interface IncludedAllotmentRequest {
  body?: unknown;
  params?: Record<string, unknown>;
  query?: Record<string, unknown>;
  log?: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
    error(message: string, meta?: Record<string, unknown>): void;
  };
}

export interface IncludedAllotmentResponse {
  status(code: number): IncludedAllotmentResponse;
  json(body: unknown): void;
}

type Handler = (
  req: IncludedAllotmentRequest,
  res: IncludedAllotmentResponse,
) => Promise<void> | void;

export interface IncludedAllotmentRouter {
  get(path: string, handler: Handler): void;
  post(path: string, handler: Handler): void;
}

export interface IncludedAllotmentRouteOptions {
  /** Trait-based adapter; the route depends only on this boundary. */
  allotment: IncludedAllotmentTrait;
  clock?: IncludedAllotmentClock;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function statusFor(error: unknown): number {
  if (error instanceof IncludedAllotmentError) {
    switch (error.code) {
      case 'INVALID_INPUT':
        return 400;
      case 'NOT_FOUND':
        return 404;
      case 'ALLOTMENT_EXCEEDED':
        return 409;
      default:
        return 400;
    }
  }
  return 500;
}

function errorBody(error: unknown): { error: { code: string; message: string } } {
  if (error instanceof IncludedAllotmentError) {
    return { error: { code: error.code, message: error.message } };
  }
  return { error: { code: 'INTERNAL_ERROR', message: 'internal error' } };
}

function handleError(
  req: IncludedAllotmentRequest,
  res: IncludedAllotmentResponse,
  error: unknown,
  clock: IncludedAllotmentClock,
): void {
  const status = statusFor(error);
  const meta = { at: clock.toISOString(), status, error: String(error) };
  if (status >= 500) req.log?.error('included_allotment.route.failed', meta);
  else req.log?.warn('included_allotment.route.rejected', meta);
  res.status(status).json(errorBody(error));
}

/**
 * Register included allotment routes.
 *
 * The route layer depends only on the trait boundary, not on a concrete adapter.
 */
export function registerIncludedAllotmentRoutes(
  router: IncludedAllotmentRouter,
  options: IncludedAllotmentRouteOptions,
): void {
  const { allotment, clock = createIncludedAllotmentClock() } = options;

  router.get('/subscriptions/:subscriptionId/allotments/:meter', async (req, res) => {
    try {
      const subscriptionId = asString(req.params?.subscriptionId);
      const meter = asString(req.params?.meter);
      if (!subscriptionId || !meter) {
        res.status(400).json({
          error: { code: 'INVALID_INPUT', message: 'subscriptionId and meter are required' },
        });
        return;
      }
      const record = await allotment.getAllotment(subscriptionId, meter);
      if (!record) {
        res.status(404).json({
          error: { code: 'NOT_FOUND', message: `allotment ${subscriptionId}/${meter} not found` },
        });
        return;
      }
      req.log?.info('included_allotment.route.read', {
        at: clock.toISOString(),
        subscriptionId,
        meter,
        remainingUnits: record.remainingUnits,
      });
      res.status(200).json({ data: record, meta: { at: clock.toISOString() } });
    } catch (error) {
      handleError(req, res, error, clock);
    }
  });

  router.post('/subscriptions/:subscriptionId/allotments/:meter/consume', async (req, res) => {
    try {
      const subscriptionId = asString(req.params?.subscriptionId);
      const meter = asString(req.params?.meter);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const units = typeof body.units === 'number' ? body.units : NaN;
      if (!subscriptionId || !meter) {
        res.status(400).json({
          error: { code: 'INVALID_INPUT', message: 'subscriptionId and meter are required' },
        });
        return;
      }
      const record = await allotment.consume({ subscriptionId, meter, units });
      req.log?.info('included_allotment.route.consumed', {
        at: clock.toISOString(),
        subscriptionId,
        meter,
        units,
        remainingUnits: record.remainingUnits,
      });
      res.status(200).json({ data: record, meta: { at: clock.toISOString() } });
    } catch (error) {
      handleError(req, res, error, clock);
    }
  });
}
