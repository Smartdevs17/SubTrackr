export type UpgradeProrateErrorCode = 'INVALID_INPUT' | 'STALE_QUOTE' | 'INVALID_QUOTE';

export class UpgradeProrateError extends Error {
  readonly code: UpgradeProrateErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: UpgradeProrateErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'UpgradeProrateError';
    this.code = code;
    this.details = Object.freeze({ ...details });
  }
}

export interface UpgradeProrateQuote {
  quoteId: string;
  subscriptionId: string;
  currentPlanId: string;
  targetPlanId: string;
  unitAmountCents: number;
  remainingCycleDays: number;
  cycleDays: number;
  currency: string;
  issuedAt: string;
}

export interface UpgradeProratePolicy {
  maxQuoteAgeMs: number;
  requireIssuedAt: boolean;
}

export const DEFAULT_UPGRADE_PRORATE_POLICY: Readonly<UpgradeProratePolicy> = Object.freeze({
  maxQuoteAgeMs: 5 * 60 * 1000,
  requireIssuedAt: true,
});

export interface UpgradeProrateResult {
  quoteId: string;
  subscriptionId: string;
  currency: string;
  proratedChargeCents: number;
  creditCents: number;
  netChargeCents: number;
  quoteAgeMs: number;
}

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new UpgradeProrateError('INVALID_INPUT', `${field} is required`, { field });
  }
  return value.trim();
}

function assertPositiveInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new UpgradeProrateError('INVALID_INPUT', `${field} must be a positive integer`, { field });
  }
  return value;
}

function assertNonNegativeInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new UpgradeProrateError('INVALID_INPUT', `${field} must be a non-negative integer`, { field });
  }
  return value;
}

function parseIssuedAt(value: unknown, policy: UpgradeProratePolicy): number {
  if (value === undefined || value === null || value === '') {
    if (policy.requireIssuedAt) {
      throw new UpgradeProrateError('INVALID_QUOTE', 'issuedAt is required', { field: 'issuedAt' });
    }
    return Number.NaN;
  }
  if (typeof value !== 'string') {
    throw new UpgradeProrateError('INVALID_QUOTE', 'issuedAt must be an ISO-8601 string', { field: 'issuedAt' });
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new UpgradeProrateError('INVALID_QUOTE', 'issuedAt must be a valid ISO-8601 date', { field: 'issuedAt' });
  }
  return ms;
}

export function validateUpgradeProrateQuote(
  quote: unknown,
  options: { now?: number | (() => number); policy?: Partial<UpgradeProratePolicy> } = {},
): UpgradeProrateQuote & { issuedAtMs: number; ageMs: number } {
  if (!quote || typeof quote !== 'object' || Array.isArray(quote)) {
    throw new UpgradeProrateError('INVALID_INPUT', 'quote must be an object');
  }
  const q = quote as Record<string, unknown>;
  const policy = { ...DEFAULT_UPGRADE_PRORATE_POLICY, ...(options.policy ?? {}) };
  if (!Number.isInteger(policy.maxQuoteAgeMs) || policy.maxQuoteAgeMs <= 0) {
    throw new UpgradeProrateError('INVALID_INPUT', 'maxQuoteAgeMs must be a positive integer');
  }
  const now = typeof options.now === 'function' ? options.now() : (options.now ?? Date.now());
  if (!Number.isFinite(now)) {
    throw new UpgradeProrateError('INVALID_INPUT', 'now must be a finite number');
  }

  const issuedAtMs = parseIssuedAt(q.issuedAt, policy);
  const ageMs = Number.isFinite(issuedAtMs) ? now - issuedAtMs : 0;
  if (Number.isFinite(issuedAtMs)) {
    if (ageMs < 0) {
      throw new UpgradeProrateError('INVALID_QUOTE', 'issuedAt is in the future', { issuedAt: q.issuedAt });
    }
    if (ageMs > policy.maxQuoteAgeMs) {
      throw new UpgradeProrateError('STALE_QUOTE', 'Upgrade quote is stale', {
        ageMs,
        maxQuoteAgeMs: policy.maxQuoteAgeMs,
        quoteId: q.quoteId,
      });
    }
  }

  const currency = assertNonEmptyString(q.currency, 'currency').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new UpgradeProrateError('INVALID_INPUT', 'currency must be a 3-letter code', { field: 'currency' });
  }
  const cycleDays = assertPositiveInt(q.cycleDays, 'cycleDays');
  const remainingCycleDays = assertNonNegativeInt(q.remainingCycleDays, 'remainingCycleDays');
  if (remainingCycleDays > cycleDays) {
    throw new UpgradeProrateError('INVALID_INPUT', 'remainingCycleDays cannot exceed cycleDays');
  }

  const currentPlanId = assertNonEmptyString(q.currentPlanId, 'currentPlanId');
  const targetPlanId = assertNonEmptyString(q.targetPlanId, 'targetPlanId');
  if (currentPlanId === targetPlanId) {
    throw new UpgradeProrateError('INVALID_INPUT', 'targetPlanId must differ from currentPlanId');
  }

  return {
    quoteId: assertNonEmptyString(q.quoteId, 'quoteId'),
    subscriptionId: assertNonEmptyString(q.subscriptionId, 'subscriptionId'),
    currentPlanId,
    targetPlanId,
    unitAmountCents: assertPositiveInt(q.unitAmountCents, 'unitAmountCents'),
    remainingCycleDays,
    cycleDays,
    currency,
    issuedAt: Number.isFinite(issuedAtMs) ? new Date(issuedAtMs).toISOString() : '',
    issuedAtMs: Number.isFinite(issuedAtMs) ? issuedAtMs : now,
    ageMs,
  };
}

export function calculateUpgradeProration(
  quote: unknown,
  options: { now?: number | (() => number); policy?: Partial<UpgradeProratePolicy> } = {},
): UpgradeProrateResult {
  const validated = validateUpgradeProrateQuote(quote, options);
  const proratedChargeCents = Math.ceil(
    (validated.unitAmountCents * validated.remainingCycleDays) / validated.cycleDays,
  );
  // No credit model in this scoped input; credit is explicit zero for determinism.
  const creditCents = 0;
  return {
    quoteId: validated.quoteId,
    subscriptionId: validated.subscriptionId,
    currency: validated.currency,
    proratedChargeCents,
    creditCents,
    netChargeCents: Math.max(0, proratedChargeCents - creditCents),
    quoteAgeMs: validated.ageMs,
  };
}
