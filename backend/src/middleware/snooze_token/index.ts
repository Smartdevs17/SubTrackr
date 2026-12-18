import type { NextFunction, Request, Response } from 'express';
import { hashSnoozeToken, SNOOZE_TOKEN_HEADER, tryVerifySnoozeToken } from '../../../../ml-service/app/snooze_token';
import type {
  SnoozeTokenErrorCode,
  SnoozeTokenPayload,
  VerifySnoozeTokenOptions,
} from '../../../../ml-service/app/snooze_token';
import { sendError } from '../errorEnvelope';

export { SNOOZE_TOKEN_HEADER } from '../../../../ml-service/app/snooze_token';

export interface SnoozeContext {
  tokenHash: string;
  payload: SnoozeTokenPayload;
}

export interface SnoozeTokenEvent {
  type: 'verified' | 'rejected' | 'missing' | 'passthrough';
  at: string;
  header: string;
  scope?: string;
  code?: string;
  tokenHash?: string;
}

export interface SnoozeTokenMetrics {
  verified: number;
  rejected: number;
  missing: number;
  passthrough: number;
  byCode: Record<string, number>;
}

export interface SnoozeTokenMiddlewareOptions extends VerifySnoozeTokenOptions {
  secret: string | ((req: Request) => string);
  header?: string;
  optional?: boolean;
  onEvent?: (event: SnoozeTokenEvent) => void;
  onMetrics?: (metrics: SnoozeTokenMetrics) => void;
}

export type SnoozeTokenMiddleware = ((
  req: Request,
  res: Response,
  next: NextFunction,
) => Promise<void>) & {
  getMetrics: () => SnoozeTokenMetrics;
  resetMetrics: () => void;
};

type SnoozeRequest = Request & { snooze?: SnoozeContext };

function freshMetrics(): SnoozeTokenMetrics {
  return { verified: 0, rejected: 0, missing: 0, passthrough: 0, byCode: {} };
}

function snapshot(metrics: SnoozeTokenMetrics): SnoozeTokenMetrics {
  return { ...metrics, byCode: { ...metrics.byCode } };
}

function statusForCode(code: SnoozeTokenErrorCode): { status: number; code: string } {
  if (code === 'MISSING_SECRET') {
    return { status: 500, code: 'SNOOZE_TOKEN_CONFIG_ERROR' };
  }
  if (
    code === 'EXPIRED' ||
    code === 'NOT_YET_VALID' ||
    code === 'SCOPE_MISMATCH' ||
    code === 'SUBJECT_MISMATCH'
  ) {
    return { status: 403, code: 'SNOOZE_TOKEN_FORBIDDEN' };
  }
  return { status: 401, code: 'SNOOZE_TOKEN_INVALID' };
}

function resolveSecret(secret: string | ((req: Request) => string), req: Request): string {
  return typeof secret === 'function' ? secret(req) : secret;
}

function resolveOption<T>(
  value: T | ((req: Request) => T | undefined) | undefined,
  req: Request,
): T | undefined {
  if (value === undefined) {
    return undefined;
  }
  return typeof value === 'function' ? (value as (req: Request) => T | undefined)(req) : value;
}

export function getSnoozeContext(req: Request): SnoozeContext | undefined {
  return (req as SnoozeRequest).snooze;
}

export function createSnoozeTokenMiddleware(
  options: SnoozeTokenMiddlewareOptions,
): SnoozeTokenMiddleware {
  const header = (options.header ?? SNOOZE_TOKEN_HEADER).toLowerCase();
  let metrics = freshMetrics();

  const emit = (event: SnoozeTokenEvent, code?: string): void => {
    if (code) {
      metrics.byCode[code] = (metrics.byCode[code] ?? 0) + 1;
    }
    options.onEvent?.(event);
    options.onMetrics?.(snapshot(metrics));
  };

  const middleware = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const raw = req.headers?.[header];
    const token = Array.isArray(raw) ? raw[0] : raw;

    if (!token) {
      if (options.optional) {
        metrics.passthrough += 1;
        emit({ type: 'passthrough', at: new Date().toISOString(), header }, 'PASSTHROUGH');
        next();
        return;
      }
      metrics.missing += 1;
      emit({ type: 'missing', at: new Date().toISOString(), header }, 'MISSING');
      sendError(req, res, 401, 'A snooze token is required for this route', {
        code: 'SNOOZE_TOKEN_MISSING',
        details: { header },
      });
      return;
    }

    const expectedScope = resolveOption(options.expectedScope, req);
    const expectedUserId = resolveOption(options.expectedUserId, req);
    const result = tryVerifySnoozeToken(token, resolveSecret(options.secret, req), {
      now: options.now,
      maxAgeSeconds: options.maxAgeSeconds,
      clockSkewSeconds: options.clockSkewSeconds,
      expectedScope,
      expectedUserId,
    });

    if (!result.ok) {
      metrics.rejected += 1;
      const mapped = statusForCode(result.error.code);
      emit(
        {
          type: 'rejected',
          at: new Date().toISOString(),
          header,
          code: result.error.code,
          tokenHash: hashSnoozeToken(token),
          ...(expectedScope === undefined ? {} : { scope: expectedScope }),
        },
        result.error.code,
      );
      sendError(req, res, mapped.status, result.error.message, { code: mapped.code });
      return;
    }

    metrics.verified += 1;
    const context: SnoozeContext = {
      tokenHash: hashSnoozeToken(token),
      payload: result.payload,
    };
    (req as SnoozeRequest).snooze = context;
    res.setHeader('X-Snooze-Active', 'true');
    res.setHeader('X-Snooze-Expires-At', String(result.payload.expiresAt));
    emit(
      {
        type: 'verified',
        at: new Date().toISOString(),
        header,
        scope: result.payload.scope,
        tokenHash: context.tokenHash,
      },
      'VERIFIED',
    );
    next();
  };

  return Object.assign(middleware, {
    getMetrics: () => snapshot(metrics),
    resetMetrics: () => {
      metrics = freshMetrics();
    },
  });
}
