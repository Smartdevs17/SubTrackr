import { canonicalJson, sha256Hex } from './canonical_json';

export type DuplicateWarningSeverity = 'low' | 'medium' | 'high';
export type DuplicateBillingCycle = 'weekly' | 'monthly' | 'quarterly' | 'yearly' | 'unknown';
export type DuplicateReasonCode =
  | 'exact_merchant_amount'
  | 'same_merchant_similar_amount'
  | 'alias_merchant_match';

export interface SubscriptionCandidate {
  subscriptionId: string;
  userId: string;
  merchant: string;
  amountCents: number;
  currency: string;
  billingCycle: DuplicateBillingCycle | string;
}

export interface DuplicateWarning {
  userId: string;
  primarySubscriptionId: string;
  duplicateSubscriptionId: string;
  merchant: string;
  currency: string;
  billingCycle: DuplicateBillingCycle;
  amountCents: number;
  confidence: number;
  severity: DuplicateWarningSeverity;
  reason: DuplicateReasonCode;
  detectedAtMs: number;
}

export type DuplicateWarningTuple = readonly [
  userIdx: number,
  primarySubId: string,
  duplicateSubId: string,
  merchantIdx: number,
  currencyIdx: number,
  cycleIdx: number,
  amountCents: number,
  confidenceBps: number,
  severityCode: number,
  reasonIdx: number,
  detectedAtMs: number,
];

export interface DuplicateWarningDictionaries {
  users: string[];
  merchants: string[];
  currencies: string[];
  cycles: DuplicateBillingCycle[];
  reasons: DuplicateReasonCode[];
}

export interface DuplicateWarningBatchV1 {
  schemaVersion: 1;
  schemaHash: string;
  dictionaries: DuplicateWarningDictionaries;
  rows: DuplicateWarningTuple[];
}

export interface BatchDuplicateDetectionResult {
  warnings: DuplicateWarning[];
  encoded: DuplicateWarningBatchV1;
  stats: {
    inputCount: number;
    groupCount: number;
    warningCount: number;
    rawBytes: number;
    encodedBytes: number;
    bytesSaved: number;
  };
}

export class DuplicateWarningSchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DuplicateWarningSchemaError';
  }
}

export const DUPLICATE_WARNING_SCHEMA_VERSION = 1 as const;

export const DUPLICATE_WARNING_SCHEMA_DEFINITION = {
  version: DUPLICATE_WARNING_SCHEMA_VERSION,
  fields: [
    'userIdx',
    'primarySubId',
    'duplicateSubId',
    'merchantIdx',
    'currencyIdx',
    'cycleIdx',
    'amountCents',
    'confidenceBps',
    'severityCode',
    'reasonIdx',
    'detectedAtMs',
  ],
  severities: ['low', 'medium', 'high'],
} as const;

export const DUPLICATE_WARNING_SCHEMA_HASH = sha256Hex(
  canonicalJson(DUPLICATE_WARNING_SCHEMA_DEFINITION),
);

const SEVERITY_TO_CODE: Record<DuplicateWarningSeverity, number> = {
  low: 0,
  medium: 1,
  high: 2,
};

const CODE_TO_SEVERITY: Record<number, DuplicateWarningSeverity> = {
  0: 'low',
  1: 'medium',
  2: 'high',
};

const VALID_CYCLES = new Set<DuplicateBillingCycle>([
  'weekly',
  'monthly',
  'quarterly',
  'yearly',
  'unknown',
]);

const VALID_REASONS = new Set<DuplicateReasonCode>([
  'exact_merchant_amount',
  'same_merchant_similar_amount',
  'alias_merchant_match',
]);

export function normalizeMerchantName(merchant: string): string {
  return merchant
    .toLowerCase()
    .trim()
    .replace(/\.(com|net|org|io|co|app)\b/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function normalizeBillingCycle(cycle: string | undefined | null): DuplicateBillingCycle {
  const normalized = (cycle ?? '').toLowerCase().trim();
  if (normalized === 'weekly' || normalized === 'week') return 'weekly';
  if (normalized === 'monthly' || normalized === 'month') return 'monthly';
  if (normalized === 'quarterly' || normalized === 'quarter') return 'quarterly';
  if (normalized === 'yearly' || normalized === 'annual' || normalized === 'year') return 'yearly';
  return 'unknown';
}

function internString<T extends string>(
  table: T[],
  indexMap: Map<T, number>,
  value: T,
): number {
  const existing = indexMap.get(value);
  if (existing !== undefined) {
    return existing;
  }
  const idx = table.length;
  table.push(value);
  indexMap.set(value, idx);
  return idx;
}

function assertValidWarning(warning: DuplicateWarning): void {
  if (!warning.userId?.trim()) {
    throw new DuplicateWarningSchemaError('userId is required');
  }
  if (!warning.primarySubscriptionId?.trim() || !warning.duplicateSubscriptionId?.trim()) {
    throw new DuplicateWarningSchemaError('primarySubscriptionId and duplicateSubscriptionId are required');
  }
  if (warning.primarySubscriptionId === warning.duplicateSubscriptionId) {
    throw new DuplicateWarningSchemaError('primarySubscriptionId and duplicateSubscriptionId must differ');
  }
  if (!warning.merchant?.trim()) {
    throw new DuplicateWarningSchemaError('merchant is required');
  }
  if (!warning.currency?.trim()) {
    throw new DuplicateWarningSchemaError('currency is required');
  }
  if (!VALID_CYCLES.has(warning.billingCycle)) {
    throw new DuplicateWarningSchemaError(`invalid billingCycle: ${String(warning.billingCycle)}`);
  }
  if (!VALID_REASONS.has(warning.reason)) {
    throw new DuplicateWarningSchemaError(`invalid reason: ${String(warning.reason)}`);
  }
  if (typeof warning.amountCents !== 'number' || !Number.isFinite(warning.amountCents) || warning.amountCents < 0) {
    throw new DuplicateWarningSchemaError('amountCents must be a non-negative finite number');
  }
  if (typeof warning.confidence !== 'number' || !Number.isFinite(warning.confidence) || warning.confidence < 0 || warning.confidence > 1) {
    throw new DuplicateWarningSchemaError('confidence must be between 0 and 1');
  }
  if (!(warning.severity in SEVERITY_TO_CODE)) {
    throw new DuplicateWarningSchemaError(`invalid severity: ${String(warning.severity)}`);
  }
  if (typeof warning.detectedAtMs !== 'number' || !Number.isFinite(warning.detectedAtMs) || warning.detectedAtMs < 0) {
    throw new DuplicateWarningSchemaError('detectedAtMs must be a non-negative finite number');
  }
}

export function encodeDuplicateWarningBatch(
  warnings: ReadonlyArray<DuplicateWarning>,
): DuplicateWarningBatchV1 {
  const users: string[] = [];
  const merchants: string[] = [];
  const currencies: string[] = [];
  const cycles: DuplicateBillingCycle[] = [];
  const reasons: DuplicateReasonCode[] = [];

  const userIdxMap = new Map<string, number>();
  const merchantIdxMap = new Map<string, number>();
  const currencyIdxMap = new Map<string, number>();
  const cycleIdxMap = new Map<DuplicateBillingCycle, number>();
  const reasonIdxMap = new Map<DuplicateReasonCode, number>();

  const rows: DuplicateWarningTuple[] = warnings.map((warning) => {
    assertValidWarning(warning);

    return [
      internString(users, userIdxMap, warning.userId.trim()),
      warning.primarySubscriptionId.trim(),
      warning.duplicateSubscriptionId.trim(),
      internString(merchants, merchantIdxMap, normalizeMerchantName(warning.merchant)),
      internString(currencies, currencyIdxMap, warning.currency.trim().toUpperCase()),
      internString(cycles, cycleIdxMap, warning.billingCycle),
      Math.round(warning.amountCents),
      Math.round(warning.confidence * 10_000),
      SEVERITY_TO_CODE[warning.severity],
      internString(reasons, reasonIdxMap, warning.reason),
      Math.floor(warning.detectedAtMs),
    ];
  });

  return {
    schemaVersion: DUPLICATE_WARNING_SCHEMA_VERSION,
    schemaHash: DUPLICATE_WARNING_SCHEMA_HASH,
    dictionaries: { users, merchants, currencies, cycles, reasons },
    rows,
  };
}

function lookupDict<T>(table: ReadonlyArray<T>, index: number, label: string): T {
  if (!Number.isInteger(index) || index < 0 || index >= table.length) {
    throw new DuplicateWarningSchemaError(`out-of-bounds ${label} dictionary index: ${index}`);
  }
  return table[index];
}

export function decodeDuplicateWarningBatch(
  batch: DuplicateWarningBatchV1,
): DuplicateWarning[] {
  if (!batch || typeof batch !== 'object') {
    throw new DuplicateWarningSchemaError('batch payload must be an object');
  }
  if (batch.schemaVersion !== DUPLICATE_WARNING_SCHEMA_VERSION) {
    throw new DuplicateWarningSchemaError(
      `unsupported schemaVersion: ${String(batch.schemaVersion)}`,
    );
  }
  if (batch.schemaHash !== DUPLICATE_WARNING_SCHEMA_HASH) {
    throw new DuplicateWarningSchemaError(
      `schemaHash mismatch: expected ${DUPLICATE_WARNING_SCHEMA_HASH}, got ${String(batch.schemaHash)}`,
    );
  }
  if (!batch.dictionaries || !Array.isArray(batch.rows)) {
    throw new DuplicateWarningSchemaError('batch payload missing dictionaries or rows');
  }

  const { users, merchants, currencies, cycles, reasons } = batch.dictionaries;

  return batch.rows.map((row) => {
    if (!Array.isArray(row) || row.length !== 11) {
      throw new DuplicateWarningSchemaError('malformed duplicate warning tuple');
    }

    const [
      userIdx,
      primarySubscriptionId,
      duplicateSubscriptionId,
      merchantIdx,
      currencyIdx,
      cycleIdx,
      amountCents,
      confidenceBps,
      severityCode,
      reasonIdx,
      detectedAtMs,
    ] = row;

    const severity = CODE_TO_SEVERITY[severityCode];
    if (!severity) {
      throw new DuplicateWarningSchemaError(`invalid severityCode: ${String(severityCode)}`);
    }

    const warning: DuplicateWarning = {
      userId: lookupDict(users, userIdx, 'users'),
      primarySubscriptionId,
      duplicateSubscriptionId,
      merchant: lookupDict(merchants, merchantIdx, 'merchants'),
      currency: lookupDict(currencies, currencyIdx, 'currencies'),
      billingCycle: lookupDict(cycles, cycleIdx, 'cycles'),
      amountCents,
      confidence: confidenceBps / 10_000,
      severity,
      reason: lookupDict(reasons, reasonIdx, 'reasons'),
      detectedAtMs,
    };

    assertValidWarning(warning);
    return warning;
  });
}

/**
 * Detect duplicate subscriptions in O(N) by grouping candidates by
 * (userId, normalizedMerchant, currency, billingCycle) and encoding the output
 * with schema-aware dictionary compression.
 */
export function detectDuplicateWarningsBatch(
  candidates: ReadonlyArray<SubscriptionCandidate>,
  options: { nowMs?: number; amountToleranceRatio?: number } = {},
): BatchDuplicateDetectionResult {
  const nowMs = Math.floor(options.nowMs ?? Date.now());
  const tolerance = options.amountToleranceRatio ?? 0.15;
  const groups = new Map<string, SubscriptionCandidate[]>();

  for (const candidate of candidates) {
    const merchant = normalizeMerchantName(candidate.merchant);
    const currency = candidate.currency.trim().toUpperCase();
    const cycle = normalizeBillingCycle(candidate.billingCycle);
    if (!candidate.userId?.trim() || !candidate.subscriptionId?.trim() || !merchant || !currency) {
      continue;
    }

    const groupKey = `${candidate.userId.trim()}::${merchant}::${currency}::${cycle}`;
    const list = groups.get(groupKey);
    if (list) {
      list.push(candidate);
    } else {
      groups.set(groupKey, [candidate]);
    }
  }

  const warnings: DuplicateWarning[] = [];
  const seenPairs = new Set<string>();

  for (const group of groups.values()) {
    if (group.length < 2) {
      continue;
    }

    const sorted = [...group].sort((a, b) => a.subscriptionId.localeCompare(b.subscriptionId));
    const primary = sorted[0];

    for (let i = 1; i < sorted.length; i += 1) {
      const duplicate = sorted[i];
      if (primary.subscriptionId === duplicate.subscriptionId) {
        continue;
      }

      const pairKey = `${primary.userId}::${primary.subscriptionId}::${duplicate.subscriptionId}`;
      if (seenPairs.has(pairKey)) {
        continue;
      }
      seenPairs.add(pairKey);

      const maxAmount = Math.max(primary.amountCents, duplicate.amountCents, 1);
      const diffRatio = Math.abs(primary.amountCents - duplicate.amountCents) / maxAmount;
      if (diffRatio > tolerance) {
        continue;
      }

      const exactAmount = primary.amountCents === duplicate.amountCents;
      const confidence = exactAmount ? 0.98 : Number((0.9 - diffRatio).toFixed(4));
      const severity: DuplicateWarningSeverity =
        exactAmount ? 'high' : diffRatio <= 0.05 ? 'medium' : 'low';

      warnings.push({
        userId: primary.userId.trim(),
        primarySubscriptionId: primary.subscriptionId.trim(),
        duplicateSubscriptionId: duplicate.subscriptionId.trim(),
        merchant: normalizeMerchantName(primary.merchant),
        currency: primary.currency.trim().toUpperCase(),
        billingCycle: normalizeBillingCycle(primary.billingCycle),
        amountCents: Math.round(duplicate.amountCents),
        confidence,
        severity,
        reason: exactAmount ? 'exact_merchant_amount' : 'same_merchant_similar_amount',
        detectedAtMs: nowMs,
      });
    }
  }

  const encoded = encodeDuplicateWarningBatch(warnings);
  const rawBytes = Buffer.byteLength(JSON.stringify(warnings), 'utf8');
  const encodedBytes = Buffer.byteLength(JSON.stringify(encoded), 'utf8');

  return {
    warnings,
    encoded,
    stats: {
      inputCount: candidates.length,
      groupCount: groups.size,
      warningCount: warnings.length,
      rawBytes,
      encodedBytes,
      bytesSaved: Math.max(0, rawBytes - encodedBytes),
    },
  };
}
