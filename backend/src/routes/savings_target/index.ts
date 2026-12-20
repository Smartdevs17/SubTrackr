import { buildErrorEnvelope } from '../../middleware/errorEnvelope';

export type SavingsTargetErrorCode =
  | 'INVALID_INPUT'
  | 'MISSING_AUDIENCE'
  | 'INVALID_AUDIENCE'
  | 'MISSING_ORIGIN'
  | 'INVALID_ORIGIN'
  | 'FORBIDDEN';

export class SavingsTargetError extends Error {
  readonly code: SavingsTargetErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: SavingsTargetErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'SavingsTargetError';
    this.code = code;
    this.details = Object.freeze({ ...details });
  }
}

export interface SavingsTargetClaims {
  audience?: string | string[];
  origin?: string;
  subject?: string;
  [key: string]: unknown;
}

export interface SavingsTargetRequestBody {
  targetId: string;
  userId: string;
  amountCents: number;
  currency: string;
  deadline?: string;
  claims?: SavingsTargetClaims;
}

export interface SavingsTargetPolicy {
  allowedAudiences: readonly string[];
  allowedOrigins: readonly string[];
  requireAudience?: boolean;
  requireOrigin?: boolean;
}

export interface SavingsTargetLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface SavingsTargetMetrics {
  increment(name: string, value?: number, tags?: Record<string, string>): void;
}

export interface SavingsTargetRequest {
  headers?: Record<string, string | string[] | undefined>;
  body?: unknown;
  log?: SavingsTargetLogger;
}

export interface SavingsTargetResponse {
  status(code: number): SavingsTargetResponse;
  json(body: unknown): void;
}

export interface SavingsTargetRouter {
  post(path: string, handler: (req: SavingsTargetRequest, res: SavingsTargetResponse) => Promise<void> | void): void;
}

export interface SavingsTargetRouteOptions {
  policy: SavingsTargetPolicy;
  logger?: SavingsTargetLogger;
  metrics?: SavingsTargetMetrics;
  onAccepted?: (target: SavingsTargetRequestBody) => Promise<void> | void;
}

const DEFAULT_POLICY_FLAGS = { requireAudience: true, requireOrigin: true };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new SavingsTargetError('INVALID_INPUT', `${field} is required`, { field });
  }
  return value.trim();
}

export function normalizeOrigin(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, '');
  const match = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]+)(.*)$/i.exec(trimmed);
  if (!match) throw new SavingsTargetError('INVALID_ORIGIN', 'Origin must be an absolute http(s) URL');
  const scheme = match[1].toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') {
    throw new SavingsTargetError('INVALID_ORIGIN', 'Origin scheme must be http or https');
  }
  return `${scheme}://${match[2].toLowerCase()}`;
}

function normalizeAudience(value: unknown): string[] {
  if (typeof value === 'string') return value.trim() ? [value.trim()] : [];
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string').map((v) => v.trim()).filter(Boolean);
  return [];
}

function readClaim(claims: SavingsTargetClaims | undefined, headers: SavingsTargetRequest['headers'], key: string): unknown {
  if (claims && key in claims) return claims[key];
  const headerKey = key === 'audience' ? 'x-savings-audience' : key === 'origin' ? 'origin' : `x-savings-${key}`;
  const raw = headers?.[headerKey];
  return Array.isArray(raw) ? raw[0] : raw;
}

export function validateSavingsTargetClaims(
  input: { claims?: SavingsTargetClaims; headers?: SavingsTargetRequest['headers'] },
  policy: SavingsTargetPolicy,
): { audience: string; origin: string } {
  const flags = { ...DEFAULT_POLICY_FLAGS, ...policy };
  if (!Array.isArray(policy.allowedAudiences) || policy.allowedAudiences.length === 0) {
    throw new SavingsTargetError('INVALID_INPUT', 'allowedAudiences must be configured');
  }
  if (!Array.isArray(policy.allowedOrigins) || policy.allowedOrigins.length === 0) {
    throw new SavingsTargetError('INVALID_INPUT', 'allowedOrigins must be configured');
  }

  const audRaw = readClaim(input.claims, input.headers, 'audience');
  const audiences = normalizeAudience(audRaw);
  if (flags.requireAudience && audiences.length === 0) {
    throw new SavingsTargetError('MISSING_AUDIENCE', 'Audience claim is required');
  }
  const matchedAudience = audiences.find((a) => policy.allowedAudiences.includes(a));
  if (flags.requireAudience && !matchedAudience) {
    throw new SavingsTargetError('INVALID_AUDIENCE', 'Audience claim is not allowed', { audienceCount: audiences.length });
  }

  const originRaw = readClaim(input.claims, input.headers, 'origin');
  if (flags.requireOrigin && (typeof originRaw !== 'string' || originRaw.trim() === '')) {
    throw new SavingsTargetError('MISSING_ORIGIN', 'Origin claim is required');
  }
  let normalizedOrigin = '';
  if (typeof originRaw === 'string' && originRaw.trim() !== '') {
    normalizedOrigin = normalizeOrigin(originRaw);
    const allowed = policy.allowedOrigins.map(normalizeOrigin);
    if (!allowed.includes(normalizedOrigin)) {
      throw new SavingsTargetError('INVALID_ORIGIN', 'Origin claim is not allowed');
    }
  } else if (flags.requireOrigin) {
    throw new SavingsTargetError('MISSING_ORIGIN', 'Origin claim is required');
  }

  return { audience: matchedAudience ?? audiences[0] ?? '', origin: normalizedOrigin };
}

export function validateSavingsTargetBody(body: unknown): SavingsTargetRequestBody {
  if (!isRecord(body)) throw new SavingsTargetError('INVALID_INPUT', 'Request body must be an object');
  const targetId = asNonEmptyString(body.targetId, 'targetId');
  const userId = asNonEmptyString(body.userId, 'userId');
  const amountCents = body.amountCents;
  if (typeof amountCents !== 'number' || !Number.isInteger(amountCents) || amountCents <= 0) {
    throw new SavingsTargetError('INVALID_INPUT', 'amountCents must be a positive integer');
  }
  const currency = asNonEmptyString(body.currency, 'currency').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new SavingsTargetError('INVALID_INPUT', 'currency must be a 3-letter code');
  }
  let deadline: string | undefined;
  if (body.deadline !== undefined) {
    deadline = asNonEmptyString(body.deadline, 'deadline');
    if (Number.isNaN(Date.parse(deadline))) {
      throw new SavingsTargetError('INVALID_INPUT', 'deadline must be an ISO-8601 date');
    }
    deadline = new Date(deadline).toISOString();
  }
  const claims = isRecord(body.claims) ? (body.claims as SavingsTargetClaims) : undefined;
  return { targetId, userId, amountCents, currency, ...(deadline ? { deadline } : {}), ...(claims ? { claims } : {}) };
}

function statusFor(code: SavingsTargetErrorCode): number {
  switch (code) {
    case 'MISSING_AUDIENCE':
    case 'MISSING_ORIGIN':
    case 'INVALID_AUDIENCE':
    case 'INVALID_ORIGIN':
    case 'FORBIDDEN':
      return 403;
    default:
      return 400;
  }
}

export function registerSavingsTargetRoutes(
  router: SavingsTargetRouter,
  options: SavingsTargetRouteOptions,
): void {
  router.post('/savings-targets', async (req, res) => {
    try {
      const target = validateSavingsTargetBody(req.body);
      const claims = validateSavingsTargetClaims({ claims: target.claims, headers: req.headers }, options.policy);
      await options.onAccepted?.(target);
      options.metrics?.increment('savings_target.accepted_total', 1);
      options.logger?.info('savings_target.accepted', {
        targetId: target.targetId,
        userId: target.userId,
        audience: claims.audience,
        origin: claims.origin,
      });
      req.log?.info('savings_target.accepted', { targetId: target.targetId, audience: claims.audience });
      res.status(201).json({ data: { ...target, claims: undefined, verifiedClaims: claims } });
    } catch (error) {
      const err = error as SavingsTargetError;
      const code = err.code ?? 'INVALID_INPUT';
      const status = statusFor(code);
      options.metrics?.increment('savings_target.rejected_total', 1, { reason: code.toLowerCase() });
      options.logger?.warn('savings_target.rejected', { code, message: err.message });
      req.log?.warn('savings_target.rejected', { code });
      res.status(status).json(buildErrorEnvelope(status, err.message || 'Invalid request', { code }));
    }
  });
}
