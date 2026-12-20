import { BillingCycle } from '../../../src/types/subscription';
import type { ProrationMode } from '../../../src/types/prorationCalculator';
import {
  MAX_UPGRADE_PRORATION_BATCH_SIZE,
  MAX_UPGRADE_PRORATION_RESPONSE_ENVELOPE_BYTES,
  type UpgradeProrationBatchResponse,
  type UpgradeProrationBatchResult,
  upgradeProrationUtf8ByteLength,
} from '../../../src/types/upgradeProrationBatch';

export {
  decodeUpgradeProrationBatch,
  encodeUpgradeProrationBatch,
  MAX_UPGRADE_PRORATION_AMOUNT,
  MAX_UPGRADE_PRORATION_BATCH_SIZE,
  MAX_UPGRADE_PRORATION_CURRENCY_LENGTH,
  MAX_UPGRADE_PRORATION_DATE_LENGTH,
  MAX_UPGRADE_PRORATION_IDENTIFIER_LENGTH,
  MAX_UPGRADE_PRORATION_PLAN_NAME_LENGTH,
  MAX_UPGRADE_PRORATION_REQUEST_BYTES,
  MAX_UPGRADE_PRORATION_RESPONSE_BYTES,
  MAX_UPGRADE_PRORATION_RESPONSE_ENVELOPE_BYTES,
  UPGRADE_PRORATION_SCHEMA_VERSION,
  UpgradeProrationBatchError,
  validateUpgradeProrationBatch,
  validateUpgradeProrationRequest,
} from '../../../src/types/upgradeProrationBatch';
export type {
  UpgradeProrationBatchErrorCode,
  UpgradeProrationRequestTuple,
  UpgradeProrationBatchFrame,
  UpgradeProrationBatchResult,
  UpgradeProrationBatchResponse,
} from '../../../src/types/upgradeProrationBatch';

export class UpgradeProrationClientError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly cause?: unknown
  ) {
    super(message);
    this.name = 'UpgradeProrationClientError';
  }
}

type UpgradeProrationResponseMeta = UpgradeProrationBatchResponse['meta'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isBillingCycle(value: unknown): value is BillingCycle {
  return typeof value === 'string' && Object.values(BillingCycle).some((cycle) => cycle === value);
}

function isProrationMode(value: unknown): value is ProrationMode {
  return (
    value === 'upgrade' ||
    value === 'downgrade' ||
    value === 'cancellation' ||
    value === 'addon_change' ||
    value === 'billing_cycle_change'
  );
}

function isFiniteFields(value: Record<string, unknown>, fields: readonly string[]): boolean {
  return fields.every((field) => isFiniteNumber(value[field]));
}

function isProrationResult(value: unknown): value is UpgradeProrationBatchResult {
  if (!isRecord(value) || !isString(value['id']) || !isProrationMode(value['mode'])) return false;
  const currentPlan = value['currentPlan'];
  const newPlan = value['newPlan'];
  if (
    !isRecord(currentPlan) ||
    !isRecord(newPlan) ||
    !isString(currentPlan['id']) ||
    !isString(currentPlan['name']) ||
    !isFiniteNumber(currentPlan['price']) ||
    !isBillingCycle(currentPlan['cycle']) ||
    !isFiniteFields(currentPlan, ['unusedDays', 'unusedAmount', 'dailyRate']) ||
    !isString(newPlan['id']) ||
    !isString(newPlan['name']) ||
    !isFiniteNumber(newPlan['price']) ||
    !isBillingCycle(newPlan['cycle']) ||
    !isFiniteFields(newPlan, ['remainingDays', 'proratedAmount', 'dailyRate'])
  ) {
    return false;
  }
  if (
    !isFiniteFields(value, [
      'cycleTotalDays',
      'daysUsed',
      'daysRemaining',
      'netProratedAmount',
      'taxAmount',
      'totalAmountDue',
      'effectiveDate',
      'createdAt',
    ]) ||
    typeof value['isCredit'] !== 'boolean' ||
    !isString(value['explanationText'])
  ) {
    return false;
  }
  const breakdown = value['breakdown'];
  if (!Array.isArray(breakdown)) return false;
  if (
    !breakdown.every(
      (item) =>
        isRecord(item) &&
        isString(item['id']) &&
        isString(item['label']) &&
        isString(item['description']) &&
        isFiniteFields(item, [
          'unitPrice',
          'dailyRate',
          'daysActive',
          'daysRemaining',
          'totalCycleDays',
          'amount',
        ]) &&
        typeof item['isCredit'] === 'boolean' &&
        ['unused_portion', 'new_portion', 'tax', 'credit_applied', 'fee'].includes(
          String(item['type'])
        )
    )
  ) {
    return false;
  }
  const summary = value['transparencySummary'];
  if (
    !isRecord(summary) ||
    !isFiniteFields(summary, [
      'unusedCreditFromOldPlan',
      'chargeForNewPlan',
      'netAdjustment',
      'taxApplied',
      'finalAmountToBillOrCredit',
    ])
  ) {
    return false;
  }
  for (const field of [
    'cycleTotalHours',
    'hoursUsed',
    'hoursRemaining',
    'daysRemainingExact',
    'daysUsedExact',
  ]) {
    if (!isFiniteNumber(value[field])) return false;
  }
  if (value['precision'] !== 'day' && value['precision'] !== 'hour') {
    return false;
  }
  return true;
}

function isValidMeta(value: unknown): value is UpgradeProrationResponseMeta {
  return (
    isRecord(value) &&
    isString(value['timestamp']) &&
    Number.isFinite(Date.parse(value['timestamp'])) &&
    isString(value['requestId']) &&
    isFiniteNumber(value['apiVersion'])
  );
}

function parseResponse(raw: string): unknown {
  if (upgradeProrationUtf8ByteLength(raw) > MAX_UPGRADE_PRORATION_RESPONSE_ENVELOPE_BYTES) {
    throw new UpgradeProrationClientError(
      'RESPONSE_TOO_LARGE',
      `The proration response exceeds ${MAX_UPGRADE_PRORATION_RESPONSE_ENVELOPE_BYTES} bytes`
    );
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    throw new UpgradeProrationClientError(
      'INVALID_RESPONSE',
      'The proration response is not valid JSON',
      error
    );
  }
}

export function decodeUpgradeProrationBatchResponse(raw: string): UpgradeProrationBatchResponse {
  const response = parseResponse(raw);
  if (!isRecord(response) || !isValidMeta(response['meta'])) {
    throw new UpgradeProrationClientError(
      'INVALID_RESPONSE',
      'The proration response envelope is invalid'
    );
  }
  const meta = response['meta'];
  if (response['success'] === false) {
    const error = response['error'];
    if (!isRecord(error) || !isString(error['code']) || !isString(error['message'])) {
      throw new UpgradeProrationClientError(
        'INVALID_RESPONSE',
        'The proration error response is malformed'
      );
    }
    return {
      success: false,
      error: { ...error, code: error['code'], message: error['message'] },
      meta,
    };
  }
  if (
    response['success'] !== true ||
    !Array.isArray(response['data']) ||
    response['data'].length < 1 ||
    response['data'].length > MAX_UPGRADE_PRORATION_BATCH_SIZE ||
    !response['data'].every(isProrationResult)
  ) {
    throw new UpgradeProrationClientError(
      'INVALID_RESPONSE',
      'The proration success response contains invalid results'
    );
  }
  return {
    success: true,
    data: response['data'],
    meta,
  };
}

export function readUpgradeProrationBatchResults(raw: string): UpgradeProrationBatchResult[] {
  const response = decodeUpgradeProrationBatchResponse(raw);
  if (response.success) return response.data;
  throw new UpgradeProrationClientError(response.error.code, response.error.message);
}
