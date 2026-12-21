import { buildErrorEnvelope } from '../middleware/errorEnvelope';

export type DowngradePlanErrorCode =
  | 'INVALID_INPUT'
  | 'CONTENT_LENGTH_REQUIRED'
  | 'CONTENT_LENGTH_EXCEEDED'
  | 'PLAN_LIMIT_EXCEEDED';

export class DowngradePlanError extends Error {
  readonly code: DowngradePlanErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: DowngradePlanErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'DowngradePlanError';
    this.code = code;
    this.details = Object.freeze({ ...details });
  }
}

export interface DowngradePlanInput {
  subscriptionId: string;
  currentPlanId: string;
  targetPlanId: string;
  effectiveAt: string;
  reason?: string;
  prorationCreditCents?: number;
  featuresToLose?: string[];
}

export interface DowngradePlanPolicy {
  maxContentLengthBytes: number;
  maxReasonBytes: number;
  maxFeatures: number;
  maxFeatureBytes: number;
  requireContentLength: boolean;
}

export const DEFAULT_DOWNGRADE_PLAN_POLICY: Readonly<DowngradePlanPolicy> = Object.freeze({
  maxContentLengthBytes: 16 * 1024,
  maxReasonBytes: 1024,
  maxFeatures: 50,
  maxFeatureBytes: 128,
  requireContentLength: true,
});

export interface DowngradePlanRequest {
  body?: unknown;
  headers?: Record<string, string | string[] | undefined>;
  log?: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
    error(message: string, meta?: Record<string, unknown>): void;
  };
}

export interface DowngradePlanResponse {
  status(code: number): DowngradePlanResponse;
  json(body: unknown): void;
  setHeader?(name: string, value: string): void;
}

export interface DowngradePlanRouter {
  post(path: string, handler: (req: DowngradePlanRequest, res: DowngradePlanResponse) => Promise<void> | void): void;
}

export interface DowngradePlanMetrics {
  increment(name: string, value?: number, tags?: Record<string, string>): void;
}

export interface DowngradePlanRouteOptions {
  policy?: Partial<DowngradePlanPolicy>;
  metrics?: DowngradePlanMetrics;
  onAccepted?: (plan: DowngradePlanInput) => Promise<void> | void;
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new DowngradePlanError('INVALID_INPUT', `${field} is required`, { field });
  }
  return value.trim();
}

function parseContentLength(headers: Record<string, string | string[] | undefined> | undefined): number | null {
  const raw = headers?.['content-length'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw new DowngradePlanError('INVALID_INPUT', 'Content-Length header is invalid', { contentLength: value });
  }
  return n;
}

function normalizePolicy(policy?: Partial<DowngradePlanPolicy>): DowngradePlanPolicy {
  const merged = { ...DEFAULT_DOWNGRADE_PLAN_POLICY, ...(policy ?? {}) };
  for (const [key, value] of Object.entries(merged) as Array<[keyof DowngradePlanPolicy, unknown]>) {
    if (typeof value === 'boolean') continue;
    if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
      throw new DowngradePlanError('INVALID_INPUT', `${key} must be a positive integer`, { [key]: value });
    }
  }
  return merged;
}

export function validateDowngradePlan(
  body: unknown,
  headers: Record<string, string | string[] | undefined> | undefined,
  options: DowngradePlanRouteOptions = {},
): DowngradePlanInput {
  const policy = normalizePolicy(options.policy);
  const contentLength = parseContentLength(headers);

  if (contentLength === null) {
    if (policy.requireContentLength) {

      throw new DowngradePlanError('CONTENT_LENGTH_REQUIRED', 'Content-Length is required', {
        maxContentLengthBytes: policy.maxContentLengthBytes,
      });
    }
  } else if (contentLength > policy.maxContentLengthBytes) {
    options.metrics?.increment('downgrade_plan.rejected_total', 1, { reason: 'declared_content_length' });
    throw new DowngradePlanError('CONTENT_LENGTH_EXCEEDED', 'Request body exceeds content-length ceiling', {
      contentLengthBytes: contentLength,
      maxContentLengthBytes: policy.maxContentLengthBytes,
    });
  }

  const raw = JSON.stringify(body ?? null);
  const actualBytes = byteLength(raw);
  if (actualBytes > policy.maxContentLengthBytes) {

    throw new DowngradePlanError('CONTENT_LENGTH_EXCEEDED', 'Request body exceeds content-length ceiling', {
      contentLengthBytes: actualBytes,
      maxContentLengthBytes: policy.maxContentLengthBytes,
    });
  }

  if (!isRecord(body)) {
    throw new DowngradePlanError('INVALID_INPUT', 'Request body must be an object');
  }

  const reason = body.reason === undefined ? undefined : asNonEmptyString(body.reason, 'reason');
  if (reason && byteLength(reason) > policy.maxReasonBytes) {

    throw new DowngradePlanError('CONTENT_LENGTH_EXCEEDED', 'reason exceeds content-length ceiling', {
      maxReasonBytes: policy.maxReasonBytes,
    });
  }

  let featuresToLose: string[] | undefined;
  if (body.featuresToLose !== undefined) {
    if (!Array.isArray(body.featuresToLose)) {
      throw new DowngradePlanError('INVALID_INPUT', 'featuresToLose must be an array of strings');
    }
    if (body.featuresToLose.length > policy.maxFeatures) {

      throw new DowngradePlanError('PLAN_LIMIT_EXCEEDED', 'featuresToLose exceeds limit', {
        maxFeatures: policy.maxFeatures,
      });
    }
    featuresToLose = body.featuresToLose.map((item, index) => {
      if (typeof item !== 'string' || item.trim().length === 0) {
        throw new DowngradePlanError('INVALID_INPUT', `featuresToLose[${index}] must be a non-empty string`);
      }
      const trimmed = item.trim();
      if (byteLength(trimmed) > policy.maxFeatureBytes) {

        throw new DowngradePlanError('CONTENT_LENGTH_EXCEEDED', 'feature entry exceeds content-length ceiling', {
          index,
          maxFeatureBytes: policy.maxFeatureBytes,
        });
      }
      return trimmed;
    });
  }

  let prorationCreditCents: number | undefined;
  if (body.prorationCreditCents !== undefined) {
    if (typeof body.prorationCreditCents !== 'number' || !Number.isInteger(body.prorationCreditCents) || body.prorationCreditCents < 0) {
      throw new DowngradePlanError('INVALID_INPUT', 'prorationCreditCents must be a non-negative integer');
    }
    prorationCreditCents = body.prorationCreditCents;
  }

  const effectiveAt = asNonEmptyString(body.effectiveAt, 'effectiveAt');
  if (Number.isNaN(Date.parse(effectiveAt))) {
    throw new DowngradePlanError('INVALID_INPUT', 'effectiveAt must be an ISO-8601 date');
  }

  const plan: DowngradePlanInput = {
    subscriptionId: asNonEmptyString(body.subscriptionId, 'subscriptionId'),
    currentPlanId: asNonEmptyString(body.currentPlanId, 'currentPlanId'),
    targetPlanId: asNonEmptyString(body.targetPlanId, 'targetPlanId'),
    effectiveAt: new Date(effectiveAt).toISOString(),
    ...(reason ? { reason } : {}),
    ...(prorationCreditCents !== undefined ? { prorationCreditCents } : {}),
    ...(featuresToLose ? { featuresToLose } : {}),
  };

  if (plan.currentPlanId === plan.targetPlanId) {
    throw new DowngradePlanError('INVALID_INPUT', 'targetPlanId must differ from currentPlanId');
  }

  return plan;
}

export function registerDowngradePlanRoutes(
  router: DowngradePlanRouter,
  options: DowngradePlanRouteOptions = {},
): void {
  router.post('/downgrade-plan', async (req, res) => {
    try {
      const plan = validateDowngradePlan(req.body, req.headers, options);
      await options.onAccepted?.(plan);
      options.metrics?.increment('downgrade_plan.accepted_total', 1);
      req.log?.info('downgrade_plan.accepted', {
        subscriptionId: plan.subscriptionId,
        targetPlanId: plan.targetPlanId,
        features: plan.featuresToLose?.length ?? 0,
      });
      res.status(202).json({ data: { status: 'accepted', plan } });
    } catch (error) {
      const err = error as DowngradePlanError;
      const code = err.code ?? 'INVALID_INPUT';
      const status =
        code === 'CONTENT_LENGTH_REQUIRED' ? 411 :
        code === 'CONTENT_LENGTH_EXCEEDED' || code === 'PLAN_LIMIT_EXCEEDED' ? 413 :
        400;
      if (status >= 500) {
        req.log?.error('downgrade_plan.failed', { error: String(error) });
      } else {
        req.log?.warn('downgrade_plan.rejected', { code, message: err.message });
      }
      options.metrics?.increment('downgrade_plan.rejected_total', 1, { reason: code.toLowerCase() });
      res.status(status).json(buildErrorEnvelope(status, err.message || 'Invalid downgrade plan', { code }));
      res.setHeader?.('X-Content-Length-Ceiling', String((options.policy?.maxContentLengthBytes ?? DEFAULT_DOWNGRADE_PLAN_POLICY.maxContentLengthBytes)));
    }
  });
}
