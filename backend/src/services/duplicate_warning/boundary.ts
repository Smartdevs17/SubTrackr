import {
  DuplicateWarningError,
  type BillingCycle,
  type DuplicateMatch,
  type DuplicateMatchSignal,
  type DuplicateWarningBoundary,
  type DuplicateWarningBoundaryOptions,
  type DuplicateWarningDecision,
  type DuplicateWarningPolicy,
  type DuplicateWarningRecord,
  type DuplicateWarningSeverity,
  type DuplicateWarningStatus,
  type SubscriptionCandidate,
} from './types';

const DAY_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_DUPLICATE_WARNING_POLICY: DuplicateWarningPolicy = {
  version: 1,
  amountToleranceRatio: 0.1,
  fuzzyNameThreshold: 0.72,
  billingWindowDays: 5,
  ignoreCancelled: true,
  highSeverityThreshold: 0.85,
  mediumSeverityThreshold: 0.6,
  lowSeverityThreshold: 0.4,
  merchantAliases: {
    'netflix.com': 'netflix',
    'nflx': 'netflix',
    'spotify usa': 'spotify',
    'spotify ab': 'spotify',
    'amzn prime': 'amazon prime',
    'amazon.com prime': 'amazon prime',
    'apple.com/bill': 'apple services',
    'google *youtube': 'youtube',
  },
};

const NOISE_TOKENS = new Set(['inc', 'llc', 'ltd', 'corp', 'co', 'com', 'bill', 'subscription']);

function assertNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new DuplicateWarningError('INVALID_INPUT', `${field} must be a non-empty string`);
  }
  return value.trim();
}

export function validateDuplicatePolicy(
  partial: Partial<DuplicateWarningPolicy> = {}
): DuplicateWarningPolicy {
  const policy: DuplicateWarningPolicy = {
    ...DEFAULT_DUPLICATE_WARNING_POLICY,
    ...partial,
    merchantAliases: {
      ...DEFAULT_DUPLICATE_WARNING_POLICY.merchantAliases,
      ...(partial.merchantAliases ?? {}),
    },
  };

  if (
    !Number.isFinite(policy.amountToleranceRatio) ||
    policy.amountToleranceRatio < 0 ||
    policy.amountToleranceRatio > 1
  ) {
    throw new DuplicateWarningError(
      'INVALID_POLICY',
      'amountToleranceRatio must be between 0 and 1'
    );
  }
  if (
    !Number.isFinite(policy.fuzzyNameThreshold) ||
    policy.fuzzyNameThreshold <= 0 ||
    policy.fuzzyNameThreshold > 1
  ) {
    throw new DuplicateWarningError('INVALID_POLICY', 'fuzzyNameThreshold must be in (0, 1]');
  }
  if (!Number.isFinite(policy.billingWindowDays) || policy.billingWindowDays < 0) {
    throw new DuplicateWarningError('INVALID_POLICY', 'billingWindowDays must be >= 0');
  }
  if (
    policy.lowSeverityThreshold > policy.mediumSeverityThreshold ||
    policy.mediumSeverityThreshold > policy.highSeverityThreshold
  ) {
    throw new DuplicateWarningError(
      'INVALID_POLICY',
      'severity thresholds must satisfy low <= medium <= high'
    );
  }

  return policy;
}

export function validateCandidate(candidate: SubscriptionCandidate): SubscriptionCandidate {
  const id = assertNonEmpty(candidate?.id, 'id');
  const userId = assertNonEmpty(candidate?.userId, 'userId');
  const merchantName = assertNonEmpty(candidate?.merchantName, 'merchantName');
  const currency = assertNonEmpty(candidate?.currency, 'currency').toUpperCase();

  if (!Number.isFinite(candidate.amountMinor) || candidate.amountMinor < 0) {
    throw new DuplicateWarningError('INVALID_INPUT', 'amountMinor must be a non-negative number');
  }
  if (candidate.nextBillingAt !== undefined && Number.isNaN(Date.parse(candidate.nextBillingAt))) {
    throw new DuplicateWarningError('INVALID_INPUT', 'nextBillingAt must be an ISO-8601 string');
  }

  return {
    ...candidate,
    id,
    userId,
    merchantName,
    currency,
  };
}

export function normalizeMerchantName(
  raw: string,
  aliases: Record<string, string> = DEFAULT_DUPLICATE_WARNING_POLICY.merchantAliases
): { canonical: string; matchedAlias: boolean } {
  const lower = raw.toLowerCase().trim();
  if (Object.prototype.hasOwnProperty.call(aliases, lower)) {
    return { canonical: aliases[lower], matchedAlias: true };
  }

  const tokens = lower
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length > 0 && !NOISE_TOKENS.has(token));

  const joined = tokens.join(' ').trim();
  if (Object.prototype.hasOwnProperty.call(aliases, joined)) {
    return { canonical: aliases[joined], matchedAlias: true };
  }

  return { canonical: joined || lower, matchedAlias: false };
}

export function normalizeMonthlyAmountMinor(amountMinor: number, cycle: BillingCycle): number {
  switch (cycle) {
    case 'weekly':
      return Math.round((amountMinor * 52) / 12);
    case 'quarterly':
      return Math.round(amountMinor / 3);
    case 'yearly':
      return Math.round(amountMinor / 12);
    case 'monthly':
    case 'custom':
    default:
      return amountMinor;
  }
}

export function diceSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;

  const bigramsA = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i += 1) {
    const bg = a.slice(i, i + 2);
    bigramsA.set(bg, (bigramsA.get(bg) ?? 0) + 1);
  }

  let overlap = 0;
  for (let i = 0; i < b.length - 1; i += 1) {
    const bg = b.slice(i, i + 2);
    const count = bigramsA.get(bg) ?? 0;
    if (count > 0) {
      overlap += 1;
      bigramsA.set(bg, count - 1);
    }
  }

  return (2 * overlap) / (a.length - 1 + (b.length - 1));
}

function resolveSeverity(
  score: number,
  policy: DuplicateWarningPolicy
): DuplicateWarningSeverity {
  if (score >= policy.highSeverityThreshold) return 'high';
  if (score >= policy.mediumSeverityThreshold) return 'medium';
  if (score >= policy.lowSeverityThreshold) return 'low';
  return 'none';
}

function scorePair(
  candidate: SubscriptionCandidate,
  existing: SubscriptionCandidate,
  policy: DuplicateWarningPolicy
): DuplicateMatch | null {
  if (candidate.id === existing.id) return null;
  if (candidate.userId !== existing.userId) return null;
  if (policy.ignoreCancelled && existing.status === 'cancelled') return null;
  if (candidate.currency !== existing.currency.toUpperCase()) return null;

  const normCandidate = normalizeMerchantName(candidate.merchantName, policy.merchantAliases);
  const normExisting = normalizeMerchantName(existing.merchantName, policy.merchantAliases);

  const nameSimilarity = diceSimilarity(normCandidate.canonical, normExisting.canonical);
  const exactName = normCandidate.canonical === normExisting.canonical;

  if (!exactName && nameSimilarity < policy.fuzzyNameThreshold) {
    return null;
  }

  const signals: DuplicateMatchSignal[] = [];
  let score = 0;

  if (exactName) {
    score += 0.5;
    if (normCandidate.matchedAlias || normExisting.matchedAlias) {
      signals.push('alias_match');
    }
  } else {
    score += 0.4 * nameSimilarity;
    signals.push('fuzzy_merchant_name');
  }

  const candidateMonthly = normalizeMonthlyAmountMinor(
    candidate.amountMinor,
    candidate.billingCycle
  );
  const existingMonthly = normalizeMonthlyAmountMinor(existing.amountMinor, existing.billingCycle);
  const denominator = Math.max(candidateMonthly, existingMonthly, 1);
  const deltaRatio = Math.abs(candidateMonthly - existingMonthly) / denominator;

  if (deltaRatio <= policy.amountToleranceRatio) {
    score += 0.3;
    if (exactName) {
      signals.push('exact_merchant_amount');
    }
  }

  if (candidate.nextBillingAt && existing.nextBillingAt) {
    const diffDays =
      Math.abs(Date.parse(candidate.nextBillingAt) - Date.parse(existing.nextBillingAt)) / DAY_MS;
    if (diffDays <= policy.billingWindowDays) {
      score += 0.12;
      signals.push('billing_cycle_overlap');
    }
  }

  if (
    candidate.paymentMethodLast4 &&
    existing.paymentMethodLast4 &&
    candidate.paymentMethodLast4 === existing.paymentMethodLast4
  ) {
    score += 0.08;
    signals.push('shared_payment_instrument');
  }

  const boundedScore = Number(Math.min(1, score).toFixed(4));
  if (resolveSeverity(boundedScore, policy) === 'none') {
    return null;
  }

  return {
    existingSubscriptionId: existing.id,
    existingMerchantName: existing.merchantName,
    score: boundedScore,
    signals,
    normalizedMonthlyDeltaRatio: Number(deltaRatio.toFixed(4)),
  };
}

export class TypedDuplicateWarningBoundary implements DuplicateWarningBoundary {
  private readonly policy: DuplicateWarningPolicy;
  private readonly now: () => Date;
  private readonly logger;
  private readonly metrics;
  private readonly tracer;
  private readonly warnings = new Map<string, DuplicateWarningRecord>();
  private readonly fingerprintToWarningId = new Map<string, string>();
  private sequence = 0;

  constructor(options: DuplicateWarningBoundaryOptions = {}) {
    this.policy = validateDuplicatePolicy(options.policy);
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger;
    this.metrics = options.metrics;
    this.tracer = options.tracer;
  }

  getPolicy(): DuplicateWarningPolicy {
    return {
      ...this.policy,
      merchantAliases: { ...this.policy.merchantAliases },
    };
  }

  evaluate(
    rawCandidate: SubscriptionCandidate,
    existing: ReadonlyArray<SubscriptionCandidate>
  ): DuplicateWarningDecision {
    const candidate = validateCandidate(rawCandidate);
    const nowIso = this.now().toISOString();

    const matches: DuplicateMatch[] = [];
    for (const rawItem of existing) {
      const item = validateCandidate(rawItem);
      const match = scorePair(candidate, item, this.policy);
      if (match) {
        matches.push(match);
      }
    }

    matches.sort((a, b) => b.score - a.score);
    const highestScore = matches.length > 0 ? matches[0].score : 0;
    const severity = resolveSeverity(highestScore, this.policy);
    const fingerprint = this.buildFingerprint(candidate, matches);

    if (matches.length === 0 || severity === 'none') {
      const decision: DuplicateWarningDecision = {
        hasDuplicates: false,
        suppressed: false,
        severity: 'none',
        highestScore: 0,
        matches: [],
        evaluatedAt: nowIso,
        policyVersion: this.policy.version,
      };
      this.metrics?.increment('duplicate_warning.evaluated_total', 1, {
        severity: 'none',
        suppressed: 'false',
      });
      this.tracer?.onEvaluated?.(decision, candidate);
      return decision;
    }

    const existingWarningId = this.fingerprintToWarningId.get(fingerprint);
    const existingWarning = existingWarningId ? this.warnings.get(existingWarningId) : undefined;
    if (existingWarning && existingWarning.status !== 'open') {
      const decision: DuplicateWarningDecision = {
        hasDuplicates: true,
        suppressed: true,
        severity,
        highestScore,
        matches,
        warning: { ...existingWarning },
        evaluatedAt: nowIso,
        policyVersion: this.policy.version,
      };
      this.metrics?.increment('duplicate_warning.evaluated_total', 1, {
        severity,
        suppressed: 'true',
      });
      this.tracer?.onEvaluated?.(decision, candidate);
      return decision;
    }

    this.sequence += 1;
    const warning: DuplicateWarningRecord = {
      warningId: existingWarning?.warningId ?? `dup_warn_${this.sequence}`,
      userId: candidate.userId,
      candidateId: candidate.id,
      merchantName: candidate.merchantName,
      severity,
      highestScore,
      status: 'open',
      matches,
      policyVersion: this.policy.version,
      createdAt: existingWarning?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };

    this.warnings.set(warning.warningId, warning);
    this.fingerprintToWarningId.set(fingerprint, warning.warningId);

    this.metrics?.increment('duplicate_warning.evaluated_total', 1, {
      severity,
      suppressed: 'false',
    });
    this.metrics?.increment('duplicate_warning.triggered_total', 1, { severity });
    this.logger?.warn('duplicate_warning.triggered', {
      warningId: warning.warningId,
      userId: candidate.userId,
      candidateId: candidate.id,
      severity,
      highestScore,
      matchCount: matches.length,
    });

    const decision: DuplicateWarningDecision = {
      hasDuplicates: true,
      suppressed: false,
      severity,
      highestScore,
      matches,
      warning: { ...warning },
      evaluatedAt: nowIso,
      policyVersion: this.policy.version,
    };
    this.tracer?.onEvaluated?.(decision, candidate);
    return decision;
  }

  acknowledge(warningId: string, actorId: string, reason: string): DuplicateWarningRecord {
    return this.resolveWarning(warningId, 'acknowledged', actorId, reason);
  }

  dismiss(warningId: string, actorId: string, reason: string): DuplicateWarningRecord {
    return this.resolveWarning(warningId, 'dismissed', actorId, reason);
  }

  listWarnings(userId: string, status?: DuplicateWarningStatus): DuplicateWarningRecord[] {
    const validUserId = assertNonEmpty(userId, 'userId');
    return Array.from(this.warnings.values())
      .filter((w) => w.userId === validUserId && (status === undefined || w.status === status))
      .map((w) => ({ ...w, matches: [...w.matches] }));
  }

  private resolveWarning(
    warningId: string,
    nextStatus: 'acknowledged' | 'dismissed',
    actorId: string,
    reason: string
  ): DuplicateWarningRecord {
    const validWarningId = assertNonEmpty(warningId, 'warningId');
    const validActorId = assertNonEmpty(actorId, 'actorId');
    const validReason = assertNonEmpty(reason, 'reason');

    const record = this.warnings.get(validWarningId);
    if (!record) {
      throw new DuplicateWarningError('WARNING_NOT_FOUND', `Warning ${validWarningId} not found`);
    }
    if (record.status !== 'open') {
      throw new DuplicateWarningError(
        'ALREADY_RESOLVED',
        `Warning ${validWarningId} is already ${record.status}`
      );
    }

    const updated: DuplicateWarningRecord = {
      ...record,
      status: nextStatus,
      acknowledgedBy: validActorId,
      resolutionReason: validReason,
      updatedAt: this.now().toISOString(),
    };
    this.warnings.set(validWarningId, updated);
    this.metrics?.increment('duplicate_warning.resolved_total', 1, { status: nextStatus });
    this.logger?.info('duplicate_warning.resolved', {
      warningId: validWarningId,
      status: nextStatus,
      actorId: validActorId,
    });
    this.tracer?.onResolved?.({ ...updated });
    return { ...updated, matches: [...updated.matches] };
  }

  private buildFingerprint(
    candidate: SubscriptionCandidate,
    matches: ReadonlyArray<DuplicateMatch>
  ): string {
    const norm = normalizeMerchantName(candidate.merchantName, this.policy.merchantAliases);
    const ids = matches.map((m) => m.existingSubscriptionId).sort().join(',');
    return `${candidate.userId}:${norm.canonical}:${candidate.currency}:${ids}`;
  }
}

export function createDuplicateWarningBoundary(
  options: DuplicateWarningBoundaryOptions = {}
): TypedDuplicateWarningBoundary {
  return new TypedDuplicateWarningBoundary(options);
}
