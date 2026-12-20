import { BillingCycle } from './subscription';
import type {
  ProrationCalculationRequest,
  ProrationCalculationResult,
  ProrationConfig,
  ProrationMode,
  ProrationPrecision,
} from './prorationCalculator';

export const UPGRADE_PRORATION_SCHEMA_VERSION = 1 as const;
export const MAX_UPGRADE_PRORATION_BATCH_SIZE = 50;
export const MAX_UPGRADE_PRORATION_REQUEST_BYTES = 256 * 1024;
export const MAX_UPGRADE_PRORATION_RESPONSE_BYTES = 256 * 1024;
export const MAX_UPGRADE_PRORATION_RESPONSE_ENVELOPE_BYTES =
  MAX_UPGRADE_PRORATION_RESPONSE_BYTES + 4 * 1024;
export const MAX_UPGRADE_PRORATION_IDENTIFIER_LENGTH = 128;
export const MAX_UPGRADE_PRORATION_PLAN_NAME_LENGTH = 128;
export const MAX_UPGRADE_PRORATION_DATE_LENGTH = 64;
export const MAX_UPGRADE_PRORATION_CURRENCY_LENGTH = 12;
export const MAX_UPGRADE_PRORATION_AMOUNT = Number.MAX_SAFE_INTEGER / 200;
export type UpgradeProrationConfig = Partial<
  Pick<ProrationConfig, 'includeTax' | 'defaultTaxRate' | 'currency'>
>;

const OPTIONAL_FIELDS = new Set(['subscriptionId', 'effectiveDate', 'mode', 'precision', 'config']);
const REQUEST_FIELDS = [
  'subscriptionId',
  'currentPlanId',
  'currentPlanName',
  'currentPrice',
  'currentCycle',
  'newPlanId',
  'newPlanName',
  'newPrice',
  'newCycle',
  'cycleStartDate',
  'cycleEndDate',
  'effectiveDate',
  'mode',
  'precision',
  'config',
] as const;
const REQUEST_FIELD_SET: ReadonlySet<string> = new Set(REQUEST_FIELDS);
const BILLING_CYCLES: readonly string[] = Object.values(BillingCycle);
const PRORATION_MODES: readonly string[] = [
  'upgrade',
  'downgrade',
  'cancellation',
  'addon_change',
  'billing_cycle_change',
];
const MAX_DATE_MILLISECONDS = 8.64e15;
export type UpgradeProrationBatchErrorCode =
  | 'INVALID_BATCH'
  | 'INVALID_FIELD'
  | 'INVALID_CONFIGURATION'
  | 'INVALID_ENVELOPE'
  | 'UNSUPPORTED_VERSION'
  | 'INVALID_ROW_WIDTH'
  | 'MALFORMED_JSON'
  | 'PAYLOAD_TOO_LARGE'
  | 'RESPONSE_TOO_LARGE'
  | 'INVALID_PRORATION_REQUEST'
  | 'CALCULATION_FAILED';

export class UpgradeProrationBatchError extends Error {
  constructor(
    public readonly code: UpgradeProrationBatchErrorCode,
    message: string,
    public readonly field?: string,
    public readonly cause?: unknown
  ) {
    super(message);
    this.name = 'UpgradeProrationBatchError';
  }
}

export type UpgradeProrationRequestTuple = readonly [
  subscriptionId: string | null,
  currentPlanId: string,
  currentPlanName: string,
  currentPrice: number,
  currentCycle: BillingCycle,
  newPlanId: string,
  newPlanName: string,
  newPrice: number,
  newCycle: BillingCycle,
  cycleStartDate: number | string,
  cycleEndDate: number | string,
  effectiveDate: number | string | null,
  mode: ProrationMode | null,
  precision: 'day' | 'hour' | null,
  config: UpgradeProrationConfig | null,
];

export interface UpgradeProrationBatchFrame {
  version: typeof UPGRADE_PRORATION_SCHEMA_VERSION;
  rows: UpgradeProrationRequestTuple[];
}

export interface UpgradeProrationBatchResult extends ProrationCalculationResult {
  precision: ProrationPrecision;
  cycleTotalHours: number;
  hoursUsed: number;
  hoursRemaining: number;
  daysRemainingExact: number;
  daysUsedExact: number;
}

export interface UpgradeProrationBatchSuccessResponse {
  success: true;
  data: UpgradeProrationBatchResult[];
  meta: {
    timestamp: string;
    requestId: string;
    apiVersion: number;
    [key: string]: unknown;
  };
}

export interface UpgradeProrationBatchErrorResponse {
  success: false;
  error: {
    code: string;
    message: string;
    [key: string]: unknown;
  };
  meta: {
    timestamp: string;
    requestId: string;
    apiVersion: number;
    [key: string]: unknown;
  };
}

export type UpgradeProrationBatchResponse =
  UpgradeProrationBatchSuccessResponse | UpgradeProrationBatchErrorResponse;

export function upgradeProrationUtf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function invalidField(field: string, message: string): never {
  throw new UpgradeProrationBatchError('INVALID_FIELD', message, field);
}

function invalidConfig(field: string, message: string): never {
  throw new UpgradeProrationBatchError('INVALID_CONFIGURATION', message, field);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function validateDate(value: unknown, field: string): number {
  if (typeof value !== 'number' && typeof value !== 'string') {
    return invalidField(field, `${field} must be a timestamp or date string`);
  }
  if (typeof value === 'string' && value.length > MAX_UPGRADE_PRORATION_DATE_LENGTH) {
    return invalidField(field, `${field} exceeds the supported date length`);
  }
  const milliseconds = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(milliseconds) || Math.abs(milliseconds) > MAX_DATE_MILLISECONDS) {
    return invalidField(field, `${field} must be a valid date`);
  }
  return milliseconds;
}

function validateConfig(config: unknown): asserts config is UpgradeProrationConfig {
  if (!isPlainObject(config)) {
    invalidConfig('config', 'config must be an object');
  }

  const allowed = new Set(['includeTax', 'defaultTaxRate', 'currency']);
  if (Object.keys(config).some((key) => !allowed.has(key))) {
    invalidConfig('config', 'config contains an unsupported field');
  }

  if (config['includeTax'] !== undefined && typeof config['includeTax'] !== 'boolean') {
    invalidConfig('config.includeTax', 'config.includeTax must be a boolean');
  }
  if (
    config['defaultTaxRate'] !== undefined &&
    (typeof config['defaultTaxRate'] !== 'number' ||
      !Number.isFinite(config['defaultTaxRate']) ||
      config['defaultTaxRate'] < 0 ||
      config['defaultTaxRate'] > 100)
  ) {
    invalidConfig('config.defaultTaxRate', 'config.defaultTaxRate must be between 0 and 100');
  }
  if (
    config['currency'] !== undefined &&
    (typeof config['currency'] !== 'string' ||
      config['currency'].length === 0 ||
      config['currency'].length > MAX_UPGRADE_PRORATION_CURRENCY_LENGTH)
  ) {
    invalidConfig('config.currency', 'config.currency has an invalid length');
  }
}

export function validateUpgradeProrationRequest(
  request: unknown
): asserts request is ProrationCalculationRequest {
  if (!isPlainObject(request)) {
    throw new UpgradeProrationBatchError('INVALID_FIELD', 'Each batch item must be an object');
  }
  if (Object.keys(request).some((key) => !REQUEST_FIELD_SET.has(key))) {
    throw new UpgradeProrationBatchError(
      'INVALID_FIELD',
      'A batch item contains an unsupported field'
    );
  }

  for (const field of ['currentPlanId', 'newPlanId'] as const) {
    const value = request[field];
    if (
      typeof value !== 'string' ||
      value.length === 0 ||
      value.length > MAX_UPGRADE_PRORATION_IDENTIFIER_LENGTH
    ) {
      invalidField(
        field,
        `${field} must be a non-empty string of at most ${MAX_UPGRADE_PRORATION_IDENTIFIER_LENGTH} characters`
      );
    }
  }
  for (const field of ['currentPlanName', 'newPlanName'] as const) {
    const value = request[field];
    if (
      typeof value !== 'string' ||
      value.length === 0 ||
      value.length > MAX_UPGRADE_PRORATION_PLAN_NAME_LENGTH
    ) {
      invalidField(
        field,
        `${field} must be a non-empty string of at most ${MAX_UPGRADE_PRORATION_PLAN_NAME_LENGTH} characters`
      );
    }
  }
  for (const field of ['currentPrice', 'newPrice'] as const) {
    const value = request[field];
    if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      value < 0 ||
      value > MAX_UPGRADE_PRORATION_AMOUNT
    ) {
      invalidField(
        field,
        `${field} must be finite, non-negative, and within the supported monetary range`
      );
    }
  }
  for (const field of ['currentCycle', 'newCycle'] as const) {
    if (typeof request[field] !== 'string' || !BILLING_CYCLES.includes(request[field])) {
      invalidField(field, `${field} must be a supported billing cycle`);
    }
  }

  const start = validateDate(request['cycleStartDate'], 'cycleStartDate');
  const end = validateDate(request['cycleEndDate'], 'cycleEndDate');
  if (end <= start) invalidField('cycleEndDate', 'cycleEndDate must be after cycleStartDate');

  if (request['subscriptionId'] !== undefined) {
    const id = request['subscriptionId'];
    if (
      typeof id !== 'string' ||
      id.length === 0 ||
      id.length > MAX_UPGRADE_PRORATION_IDENTIFIER_LENGTH
    ) {
      invalidField(
        'subscriptionId',
        `subscriptionId must be a non-empty string of at most ${MAX_UPGRADE_PRORATION_IDENTIFIER_LENGTH} characters`
      );
    }
  }
  if (request['effectiveDate'] !== undefined) {
    validateDate(request['effectiveDate'], 'effectiveDate');
  }
  if (
    request['mode'] !== undefined &&
    (typeof request['mode'] !== 'string' || !PRORATION_MODES.includes(request['mode']))
  ) {
    invalidField('mode', 'mode is not supported');
  }
  if (
    request['precision'] !== undefined &&
    request['precision'] !== 'day' &&
    request['precision'] !== 'hour'
  ) {
    invalidField('precision', 'precision must be day or hour');
  }
  if (request['config'] !== undefined) validateConfig(request['config']);
}

export function validateUpgradeProrationBatch(
  requests: unknown
): asserts requests is readonly ProrationCalculationRequest[] {
  if (!Array.isArray(requests) || requests.length < 1) {
    throw new UpgradeProrationBatchError(
      'INVALID_BATCH',
      'Batch must contain at least one request'
    );
  }
  if (requests.length > MAX_UPGRADE_PRORATION_BATCH_SIZE) {
    throw new UpgradeProrationBatchError(
      'INVALID_BATCH',
      `Batch cannot contain more than ${MAX_UPGRADE_PRORATION_BATCH_SIZE} requests`
    );
  }
  for (let index = 0; index < requests.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(requests, index)) {
      throw new UpgradeProrationBatchError(
        'INVALID_BATCH',
        `Batch item at index ${index} is missing`
      );
    }
    const request: unknown = requests[index];
    validateUpgradeProrationRequest(request);
  }
}

function tupleForRequest(request: ProrationCalculationRequest): UpgradeProrationRequestTuple {
  const config = request.config
    ? {
        includeTax: request.config.includeTax,
        defaultTaxRate: request.config.defaultTaxRate,
        currency: request.config.currency,
      }
    : null;
  return [
    request.subscriptionId ?? null,
    request.currentPlanId,
    request.currentPlanName,
    request.currentPrice,
    request.currentCycle,
    request.newPlanId,
    request.newPlanName,
    request.newPrice,
    request.newCycle,
    request.cycleStartDate,
    request.cycleEndDate,
    request.effectiveDate ?? null,
    request.mode ?? null,
    request.precision ?? null,
    config,
  ];
}

export function encodeUpgradeProrationBatch(
  requests: readonly ProrationCalculationRequest[]
): string {
  validateUpgradeProrationBatch(requests);
  const body = JSON.stringify({
    version: UPGRADE_PRORATION_SCHEMA_VERSION,
    rows: requests.map(tupleForRequest),
  } satisfies UpgradeProrationBatchFrame);
  if (body === undefined) {
    throw new UpgradeProrationBatchError('INVALID_ENVELOPE', 'Unable to encode the batch request');
  }
  if (upgradeProrationUtf8ByteLength(body) > MAX_UPGRADE_PRORATION_REQUEST_BYTES) {
    throw new UpgradeProrationBatchError(
      'PAYLOAD_TOO_LARGE',
      `Encoded request exceeds ${MAX_UPGRADE_PRORATION_REQUEST_BYTES} bytes`
    );
  }
  return body;
}

function requestFromTuple(row: unknown): ProrationCalculationRequest {
  if (!Array.isArray(row) || row.length !== REQUEST_FIELDS.length) {
    throw new UpgradeProrationBatchError(
      'INVALID_ROW_WIDTH',
      `Each version ${UPGRADE_PRORATION_SCHEMA_VERSION} row must contain ${REQUEST_FIELDS.length} fields`
    );
  }
  const request: Record<string, unknown> = {};
  for (let index = 0; index < REQUEST_FIELDS.length; index += 1) {
    const field = REQUEST_FIELDS[index];
    const value: unknown = row[index];
    if (value === null && OPTIONAL_FIELDS.has(field)) continue;
    if (value === null) invalidField(field, `${field} cannot be null`);
    request[field] = value;
  }
  validateUpgradeProrationRequest(request);
  return request;
}

export function decodeUpgradeProrationBatch(encoded: unknown): ProrationCalculationRequest[] {
  if (typeof encoded !== 'string') {
    throw new UpgradeProrationBatchError('INVALID_ENVELOPE', 'Encoded request must be a string');
  }
  if (upgradeProrationUtf8ByteLength(encoded) > MAX_UPGRADE_PRORATION_REQUEST_BYTES) {
    throw new UpgradeProrationBatchError(
      'PAYLOAD_TOO_LARGE',
      `Encoded request exceeds ${MAX_UPGRADE_PRORATION_REQUEST_BYTES} bytes`
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(encoded) as unknown;
  } catch (error) {
    throw new UpgradeProrationBatchError(
      'MALFORMED_JSON',
      'Encoded request is not valid JSON',
      undefined,
      error
    );
  }
  if (!isPlainObject(parsed)) {
    throw new UpgradeProrationBatchError('INVALID_ENVELOPE', 'Batch envelope must be an object');
  }
  if (Object.keys(parsed).some((key) => key !== 'version' && key !== 'rows')) {
    throw new UpgradeProrationBatchError(
      'INVALID_ENVELOPE',
      'Batch envelope contains an unsupported field'
    );
  }
  if (parsed['version'] !== UPGRADE_PRORATION_SCHEMA_VERSION) {
    throw new UpgradeProrationBatchError(
      'UNSUPPORTED_VERSION',
      `Schema version ${String(parsed['version'])} is not supported`,
      'version'
    );
  }
  if (!Array.isArray(parsed['rows']) || parsed['rows'].length < 1) {
    throw new UpgradeProrationBatchError(
      'INVALID_BATCH',
      'Batch must contain at least one request'
    );
  }
  if (parsed['rows'].length > MAX_UPGRADE_PRORATION_BATCH_SIZE) {
    throw new UpgradeProrationBatchError(
      'INVALID_BATCH',
      `Batch cannot contain more than ${MAX_UPGRADE_PRORATION_BATCH_SIZE} requests`
    );
  }
  return parsed['rows'].map(requestFromTuple);
}

export function assertFiniteProrationResult(result: ProrationCalculationResult): void {
  const visit = (value: unknown, path: string): void => {
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new UpgradeProrationBatchError(
        'CALCULATION_FAILED',
        'Proration result contains a non-finite numeric value',
        path
      );
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${path}[${index}]`));
      return;
    }
    if (value !== null && typeof value === 'object') {
      for (const [key, nested] of Object.entries(value)) visit(nested, `${path}.${key}`);
    }
  };
  visit(result, 'result');
}

export function assertUpgradeProrationResponseSize(
  results: readonly ProrationCalculationResult[]
): number {
  const serialized = JSON.stringify(results);
  if (serialized === undefined) {
    throw new UpgradeProrationBatchError(
      'CALCULATION_FAILED',
      'Proration results are not serializable'
    );
  }
  const bytes = upgradeProrationUtf8ByteLength(serialized);
  if (bytes > MAX_UPGRADE_PRORATION_RESPONSE_BYTES) {
    throw new UpgradeProrationBatchError(
      'RESPONSE_TOO_LARGE',
      `Proration result data exceeds ${MAX_UPGRADE_PRORATION_RESPONSE_BYTES} bytes`
    );
  }
  return bytes;
}
