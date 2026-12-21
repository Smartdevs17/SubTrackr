import {
  createMeteredEventLedger,
  type MeteredEventLedger,
  type MeteredEventWindow,
} from '../../../packages/subscriptions/metered_event';
import { MeteredEventError } from '../../../packages/subscriptions/metered_event';

/**
 * Metered event HTTP surface (issue #2441).
 *
 * Every time read on this surface goes through one `MeteredEventClock`. The
 * same clock instance drives ledger timestamps, response metadata and logs,
 * so a request observed with a test clock is fully deterministic.
 */
export interface MeteredEventClock {
  now(): Date;
  toISOString(): string;
}

export function createMeteredEventClock(
  source: () => Date | string | number = () => new Date()
): MeteredEventClock {
  const now = (): Date => {
    const value = source();
    const date =
      value instanceof Date
        ? new Date(value.getTime())
        : new Date(typeof value === 'number' ? value : String(value));
    if (Number.isNaN(date.getTime())) {
      throw new TypeError('metered event clock returned an invalid date');
    }
    return date;
  };
  return Object.freeze({ now, toISOString: () => now().toISOString() });
}

export interface MeteredEventRequest {
  body?: unknown;
  params?: Record<string, unknown>;
  query?: Record<string, unknown>;
  log?: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
    error(message: string, meta?: Record<string, unknown>): void;
  };
}

export interface MeteredEventResponse {
  status(code: number): MeteredEventResponse;
  json(body: unknown): void;
}

type Handler = (req: MeteredEventRequest, res: MeteredEventResponse) => Promise<void> | void;

export interface MeteredEventRouter {
  post(path: string, handler: Handler): void;
  get(path: string, handler: Handler): void;
}

export interface MeteredEventRouteOptions {
  ledger: MeteredEventLedger;
  /** Optional test clock; defaults to the system clock. */
  clock?: MeteredEventClock;
}

export interface MeteredEventDependencies {
  clock: MeteredEventClock;
  ledger: MeteredEventLedger;
}

/** Build the ledger and the route clock from one source, never two. */
export function createMeteredEventDependencies(
  options: {
    now?: () => Date | string | number;
    logger?: { info(message: string, meta?: Record<string, unknown>): void; warn(message: string, meta?: Record<string, unknown>): void };
    metrics?: { increment(name: string, value?: number, tags?: Record<string, string>): void };
    cacheMaxEntries?: number;
  } = {}
): MeteredEventDependencies {
  const clock = createMeteredEventClock(options.now);
  const ledger = createMeteredEventLedger({
    now: clock.now,
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.metrics ? { metrics: options.metrics } : {}),
    ...(options.cacheMaxEntries === undefined ? {} : { cacheMaxEntries: options.cacheMaxEntries }),
  });
  return { clock, ledger };
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function statusFor(error: unknown): number {
  if (error instanceof MeteredEventError) {
    return error.code === 'DUPLICATE_EVENT' ? 409 : 400;
  }
  return 500;
}

function errorBody(error: unknown): { error: { code: string; message: string } } {
  if (error instanceof MeteredEventError) {
    return { error: { code: error.code, message: error.message } };
  }
  return { error: { code: 'INTERNAL_ERROR', message: 'internal error' } };
}

function handleError(
  req: MeteredEventRequest,
  res: MeteredEventResponse,
  error: unknown,
  clock: MeteredEventClock
): void {
  const status = statusFor(error);
  const meta = { at: clock.toISOString(), status };
  if (status >= 500) {
    req.log?.error('metered_event.route.record_failed', { ...meta, error: String(error) });
  } else {
    req.log?.warn('metered_event.route.rejected', { ...meta, error: String(error) });
  }
  res.status(status).json(errorBody(error));
}

function windowFrom(req: MeteredEventRequest): MeteredEventWindow | null {
  const subscriptionId = asString(req.params?.subscriptionId);
  if (!subscriptionId) return null;
  return {
    subscriptionId,
    meter: asString(req.query?.meter),
    from: asString(req.query?.from),
    to: asString(req.query?.to),
  };
}

function requireSubscriptionId(
  req: MeteredEventRequest,
  res: MeteredEventResponse,
  clock: MeteredEventClock
): MeteredEventWindow | null {
  const window = windowFrom(req);
  if (!window) {
    req.log?.warn('metered_event.route.rejected', {
      at: clock.toISOString(),
      error: 'subscriptionId is required',
    });
    res.status(400).json({ error: { code: 'INVALID_EVENT', message: 'subscriptionId is required' } });
  }
  return window;
}

export function registerMeteredEventRoutes(
  router: MeteredEventRouter,
  options: MeteredEventRouteOptions
): void {
  const { ledger, clock = createMeteredEventClock() } = options;

  router.post('/metered-events', (req, res) => {
    try {
      const { event } = ledger.record(req.body);
      req.log?.info('metered_event.route.recorded', {
        at: clock.toISOString(),
        eventId: event.id,
        subscriptionId: event.subscriptionId,
        meter: event.meter,
      });
      res.status(201).json({ data: event, meta: { at: clock.toISOString() } });
    } catch (error) {
      handleError(req, res, error, clock);
    }
  });

  router.get('/subscriptions/:subscriptionId/metered-events', (req, res) => {
    try {
      const window = requireSubscriptionId(req, res, clock);
      if (!window) return;
      const items = ledger.list(window);
      res.status(200).json({
        data: items,
        meta: { count: items.length, at: clock.toISOString() },
      });
    } catch (error) {
      handleError(req, res, error, clock);
    }
  });

  router.get('/subscriptions/:subscriptionId/metered-events/aggregate', (req, res) => {
    try {
      const window = requireSubscriptionId(req, res, clock);
      if (!window) return;
      const aggregates = ledger.aggregate(window);
      res.status(200).json({
        data: aggregates,
        meta: { count: aggregates.length, at: clock.toISOString() },
      });
    } catch (error) {
      handleError(req, res, error, clock);
    }
  });
}
