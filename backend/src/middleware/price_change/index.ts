import type { NextFunction, Request, Response } from 'express';
import { logger as defaultLogger } from '../../utils/logger';
import type { Logger } from '../../utils/logger';

export type PriceChangeRouteVariant = 'new' | 'current' | 'fallback';

export type PriceChangeRouteReason =
  | 'region-enabled'
  | 'region-disabled'
  | 'region-missing'
  | 'region-invalid'
  | 'region-unconfigured'
  | 'region-resolution-failed';

export interface PriceChangeRoute {
  readonly rolloutId: string;
  readonly region?: string;
  readonly priceId: string;
  readonly variant: PriceChangeRouteVariant;
  readonly reason: PriceChangeRouteReason;
}

export interface RegionalPriceChange {
  readonly currentPriceId: string;
  readonly newPriceId: string;
  readonly enabled: boolean;
}

export interface PriceChangeRoutingEvent extends PriceChangeRoute {
  readonly type: 'routed' | 'resolution-error';
  readonly at: string;
  readonly errorCode?: 'REGION_RESOLUTION_FAILED';
}

export interface PriceChangeRoutingMetrics {
  requests: number;
  newPrice: number;
  currentPrice: number;
  fallback: number;
  errors: number;
}

export interface PriceChangeRoutingOptions {
  /** Stable identifier for this rollout, included in events and logs. */
  rolloutId: string;
  /** Baseline price used when a region is missing, invalid, or not configured. */
  defaultPriceId: string;
  /** Map of ISO country or subdivision codes (for example US or US-CA). */
  regions: Readonly<Record<string, RegionalPriceChange>>;
  /** Resolve from trusted server-side geography; do not use an untrusted client header. */
  resolveRegion: (req: Request) => string | undefined;
  onEvent?: (event: PriceChangeRoutingEvent) => void;
  onMetrics?: (metrics: PriceChangeRoutingMetrics) => void;
  logger?: Pick<Logger, 'info' | 'warn' | 'error'>;
  now?: () => number;
}

export type PriceChangeRoutingMiddleware = ((
  req: Request,
  res: Response,
  next: NextFunction,
) => void) & {
  getMetrics: () => PriceChangeRoutingMetrics;
  resetMetrics: () => void;
};

type PriceChangeRequest = Request & { priceChangeRoute?: PriceChangeRoute };

const REGION_PATTERN = /^[A-Z]{2}(?:-[A-Z0-9]{1,3})?$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function normalizeRegion(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const region = value.trim().toUpperCase();
  return REGION_PATTERN.test(region) ? region : undefined;
}

function freshMetrics(): PriceChangeRoutingMetrics {
  return { requests: 0, newPrice: 0, currentPrice: 0, fallback: 0, errors: 0 };
}

function snapshot(metrics: PriceChangeRoutingMetrics): PriceChangeRoutingMetrics {
  return { ...metrics };
}

function validateOptions(options: PriceChangeRoutingOptions): Map<string, RegionalPriceChange> {
  if (!options || typeof options !== 'object') {
    throw new TypeError('Price change routing options must be an object');
  }
  if (!isNonEmptyString(options.rolloutId)) {
    throw new TypeError('rolloutId must be a non-empty string');
  }
  if (!isNonEmptyString(options.defaultPriceId)) {
    throw new TypeError('defaultPriceId must be a non-empty string');
  }
  if (typeof options.resolveRegion !== 'function') {
    throw new TypeError('resolveRegion must be a function');
  }
  if (!options.regions || typeof options.regions !== 'object' || Array.isArray(options.regions)) {
    throw new TypeError('regions must be an object keyed by region code');
  }

  const regions = new Map<string, RegionalPriceChange>();
  for (const [key, value] of Object.entries(options.regions)) {
    const region = normalizeRegion(key);
    if (!region) {
      throw new TypeError(`Invalid price change region key: ${key}`);
    }
    if (regions.has(region)) {
      throw new TypeError(`Duplicate price change region key: ${region}`);
    }
    if (!value || typeof value !== 'object') {
      throw new TypeError(`Price change configuration for ${region} must be an object`);
    }
    if (!isNonEmptyString(value.currentPriceId) || !isNonEmptyString(value.newPriceId)) {
      throw new TypeError(`Current and new price IDs are required for ${region}`);
    }
    if (typeof value.enabled !== 'boolean') {
      throw new TypeError(`enabled must be a boolean for ${region}`);
    }
    regions.set(
      region,
      Object.freeze({
        currentPriceId: value.currentPriceId.trim(),
        newPriceId: value.newPriceId.trim(),
        enabled: value.enabled,
      }),
    );
  }
  return regions;
}

export function getPriceChangeRoute(req: Request): PriceChangeRoute | undefined {
  return (req as PriceChangeRequest).priceChangeRoute;
}

export function createPriceChangeRoutingMiddleware(
  options: PriceChangeRoutingOptions,
): PriceChangeRoutingMiddleware {
  const regions = validateOptions(options);
  const rolloutId = options.rolloutId.trim();
  const defaultPriceId = options.defaultPriceId.trim();
  const logger = options.logger ?? defaultLogger;
  const now = options.now ?? Date.now;
  let metrics = freshMetrics();

  const emit = (event: PriceChangeRoutingEvent): void => {
    if (event.type === 'resolution-error') {
      metrics.errors += 1;
      logger.error('Price change region resolution failed', {
        rolloutId: event.rolloutId,
        errorCode: event.errorCode,
      });
    } else {
      metrics.requests += 1;
      if (event.variant === 'new') metrics.newPrice += 1;
      else if (event.variant === 'current') metrics.currentPrice += 1;
      else metrics.fallback += 1;

      const metadata = {
        rolloutId: event.rolloutId,
        region: event.region,
        priceId: event.priceId,
        variant: event.variant,
        reason: event.reason,
      };
      if (event.variant === 'fallback') logger.warn('Price change used baseline price', metadata);
      else if (event.variant === 'new') logger.info('Price change routed to new price', metadata);
    }
    options.onEvent?.(event);
    options.onMetrics?.(snapshot(metrics));
  };

  const middleware = (req: Request, _res: Response, next: NextFunction): void => {
    let resolvedRegion: string | undefined;
    try {
      resolvedRegion = options.resolveRegion(req);
    } catch (error) {
      const event: PriceChangeRoutingEvent = {
        type: 'resolution-error',
        at: new Date(now()).toISOString(),
        rolloutId,
        priceId: defaultPriceId,
        variant: 'fallback',
        reason: 'region-resolution-failed',
        errorCode: 'REGION_RESOLUTION_FAILED',
      };
      emit(event);
      next(error);
      return;
    }

    const region = normalizeRegion(resolvedRegion);
    const configuredRegion = region ? regions.get(region) : undefined;
    let route: PriceChangeRoute;

    if (configuredRegion && region) {
      route = {
        rolloutId,
        region,
        priceId: configuredRegion.enabled
          ? configuredRegion.newPriceId
          : configuredRegion.currentPriceId,
        variant: configuredRegion.enabled ? 'new' : 'current',
        reason: configuredRegion.enabled ? 'region-enabled' : 'region-disabled',
      };
    } else {
      const reason: PriceChangeRouteReason = !resolvedRegion
        ? 'region-missing'
        : region
          ? 'region-unconfigured'
          : 'region-invalid';
      route = {
        rolloutId,
        ...(region ? { region } : {}),
        priceId: defaultPriceId,
        variant: 'fallback',
        reason,
      };
    }

    (req as PriceChangeRequest).priceChangeRoute = Object.freeze(route);
    emit({ type: 'routed', at: new Date(now()).toISOString(), ...route });
    next();
  };

  return Object.assign(middleware, {
    getMetrics: () => snapshot(metrics),
    resetMetrics: () => {
      metrics = freshMetrics();
    },
  });
}
