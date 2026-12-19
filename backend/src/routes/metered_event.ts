import type { MeteredEventLedger, MeteredEventWindow } from '../../../packages/subscriptions/metered_event';
import { MeteredEventError } from '../../../packages/subscriptions/metered_event';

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

export function registerMeteredEventRoutes(
  router: MeteredEventRouter,
  options: MeteredEventRouteOptions,
): void {
  const { ledger } = options;

  router.post('/metered-events', (req, res) => {
    try {
      const { event } = ledger.record(req.body);
      req.log?.info('metered_event.route.recorded', {
        eventId: event.id,
        subscriptionId: event.subscriptionId,
        meter: event.meter,
      });
      res.status(201).json({ data: event });
    } catch (error) {
      const status = statusFor(error);
      if (status >= 500) {
        req.log?.error('metered_event.route.record_failed', { error: String(error) });
      } else {
        req.log?.warn('metered_event.route.rejected', { error: String(error) });
      }
      res.status(status).json(errorBody(error));
    }
  });

  router.get('/subscriptions/:subscriptionId/metered-events', (req, res) => {
    try {
      const subscriptionId = asString(req.params?.subscriptionId);
      if (!subscriptionId) {
        res.status(400).json({ error: { code: 'INVALID_EVENT', message: 'subscriptionId is required' } });
        return;
      }
      const window: MeteredEventWindow = {
        subscriptionId,
        meter: asString(req.query?.meter),
        from: asString(req.query?.from),
        to: asString(req.query?.to),
      };
      const items = ledger.list(window);
      res.status(200).json({ data: items, meta: { count: items.length } });
    } catch (error) {
      const status = statusFor(error);
      res.status(status).json(errorBody(error));
    }
  });

  router.get('/subscriptions/:subscriptionId/metered-events/aggregate', (req, res) => {
    try {
      const subscriptionId = asString(req.params?.subscriptionId);
      if (!subscriptionId) {
        res.status(400).json({ error: { code: 'INVALID_EVENT', message: 'subscriptionId is required' } });
        return;
      }
      const window: MeteredEventWindow = {
        subscriptionId,
        meter: asString(req.query?.meter),
        from: asString(req.query?.from),
        to: asString(req.query?.to),
      };
      const aggregates = ledger.aggregate(window);
      res.status(200).json({ data: aggregates, meta: { count: aggregates.length } });
    } catch (error) {
      const status = statusFor(error);
      res.status(status).json(errorBody(error));
    }
  });
}
