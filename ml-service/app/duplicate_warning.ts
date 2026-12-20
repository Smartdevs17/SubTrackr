import { canonicalJson, sha256Hex } from './canonical_json';

/**
 * Schema-aware batch encoding and duplicate-warning evaluation (issue #2478).
 *
 * Replaces per-record verbose JSON comparison with:
 *  1. Schema validation and deterministic field normalization.
 *  2. Columnar positional encoding with per-batch string/enum dictionary interning
 *     so repeated keys and values are transmitted once per batch.
 *  3. O(N) canonical key-hash bucketing for duplicate detection across both
 *     intra-batch records and optional existing fingerprints.
 */

export const DUPLICATE_WARNING_ENCODING_VERSION = 1;
export const DEFAULT_MAX_BATCH_SIZE = 500;

export const DuplicateWarningErrorCode = {
  INVALID_SCHEMA: 'DUPLICATE_WARNING_INVALID_SCHEMA',
  INVALID_RECORD: 'DUPLICATE_WARNING_INVALID_RECORD',
  INVALID_INPUT: 'DUPLICATE_WARNING_INVALID_INPUT',
  SCHEMA_MISMATCH: 'DUPLICATE_WARNING_SCHEMA_MISMATCH',
  MALFORMED_BATCH: 'DUPLICATE_WARNING_MALFORMED_BATCH',
  BATCH_TOO_LARGE: 'DUPLICATE_WARNING_BATCH_TOO_LARGE',
} as const;

export type DuplicateWarningErrorCode =
  (typeof DuplicateWarningErrorCode)[keyof typeof DuplicateWarningErrorCode];

export class DuplicateWarningError extends Error {
  readonly code: DuplicateWarningErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: DuplicateWarningErrorCode,
    message: string,
    details: Readonly<Record<string, unknown>> = {}
  ) {
    super(message);
    this.name = 'DuplicateWarningError';
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, DuplicateWarningError.prototype);
  }
}

export type DuplicateWarningFieldType = 'string' | 'number' | 'boolean' | 'enum';
export type DuplicateWarningNormalizeMode = 'none' | 'trim' | 'lower' | 'lower_trim' | 'upper_trim';

export interface DuplicateWarningFieldDef {
  readonly name: string;
  readonly type: DuplicateWarningFieldType;
  readonly required?: boolean;
  /** Whether this field participates in the canonical duplicate key hash. */
  readonly key?: boolean;
  readonly normalize?: DuplicateWarningNormalizeMode;
  readonly values?: readonly string[];
  /** Number of decimal places to round numeric values to (default: exact). */
  readonly precision?: number;
}

export interface DuplicateWarningSchema {
  readonly id: string;
  readonly version: number;
  readonly idField: string;
  readonly fields: readonly DuplicateWarningFieldDef[];
}

export const DEFAULT_SUBSCRIPTION_WARNING_SCHEMA: DuplicateWarningSchema = Object.freeze({
  id: 'subscription-duplicate-warning',
  version: 1,
  idField: 'subscriptionId',
  fields: Object.freeze([
    Object.freeze({
      name: 'subscriptionId',
      type: 'string',
      required: true,
      key: false,
      normalize: 'trim',
    }),
    Object.freeze({
      name: 'userId',
      type: 'string',
      required: true,
      key: true,
      normalize: 'trim',
    }),
    Object.freeze({
      name: 'merchant',
      type: 'string',
      required: true,
      key: true,
      normalize: 'lower_trim',
    }),
    Object.freeze({
      name: 'amountCents',
      type: 'number',
      required: true,
      key: true,
      precision: 0,
    }),
    Object.freeze({
      name: 'currency',
      type: 'string',
      required: true,
      key: true,
      normalize: 'upper_trim',
    }),
    Object.freeze({
      name: 'billingCycle',
      type: 'enum',
      required: true,
      key: true,
      normalize: 'lower_trim',
      values: Object.freeze(['weekly', 'monthly', 'quarterly', 'yearly']),
    }),
  ]),
});

export type DuplicateWarningRecord = Readonly<Record<string, unknown>>;
export type EncodedCell = string | number | boolean | null;

export interface EncodingStats {
  readonly recordCount: number;
  readonly rawBytes: number;
  readonly encodedBytes: number;
  readonly bytesSaved: number;
  readonly compressionRatio: number;
  readonly dictionaryEntries: number;
}

export interface EncodedDuplicateWarningBatch {
  readonly encodingVersion: number;
  readonly schemaId: string;
  readonly schemaVersion: number;
  readonly schemaHash: string;
  readonly fields: readonly string[];
  readonly dictionary: readonly string[];
  /** Each row stores `[fieldValues..., keyFingerprint]`. */
  readonly rows: readonly (readonly EncodedCell[])[];
  readonly stats: EncodingStats;
}

export interface EncodeBatchOptions {
  readonly useDictionary?: boolean;
  readonly maxBatchSize?: number;
}

export type DuplicateWarningSeverity = 'low' | 'medium' | 'high';

export interface DuplicateWarning {
  readonly recordId: string;
  readonly duplicateOfId: string;
  readonly matchedIds: readonly string[];
  readonly fingerprint: string;
  readonly source: 'batch' | 'existing';
  readonly severity: DuplicateWarningSeverity;
  readonly occurrences: number;
  readonly reason: string;
}

export interface DuplicateWarningMetricsSnapshot {
  readonly recordCount: number;
  readonly uniqueCount: number;
  readonly duplicateCount: number;
  readonly warningCount: number;
  readonly rawBytes: number;
  readonly encodedBytes: number;
  readonly bytesSaved: number;
  readonly savingsRatio: number;
  readonly durationMs: number;
}

export interface DuplicateWarningEvent {
  readonly type: 'batch_evaluated';
  readonly schemaId: string;
  readonly schemaVersion: number;
  readonly recordCount: number;
  readonly warningCount: number;
  readonly bytesSaved: number;
  readonly durationMs: number;
}

export interface EvaluateDuplicateWarningOptions {
  readonly schema?: DuplicateWarningSchema;
  readonly existingRecords?: readonly DuplicateWarningRecord[];
  readonly existingFingerprints?: ReadonlyMap<string, string>;
  readonly useDictionary?: boolean;
  readonly maxBatchSize?: number;
  readonly now?: () => number;
  readonly onEvent?: (event: DuplicateWarningEvent) => void;
  readonly onMetrics?: (metrics: DuplicateWarningMetricsSnapshot) => void;
}

export interface BatchDuplicateWarningResult {
  readonly schemaId: string;
  readonly schemaVersion: number;
  readonly encodedBatch: EncodedDuplicateWarningBatch;
  readonly warnings: readonly DuplicateWarning[];
  readonly uniqueCount: number;
  readonly duplicateCount: number;
  readonly metrics: DuplicateWarningMetricsSnapshot;
}

const VALID_FIELD_TYPES = new Set<DuplicateWarningFieldType>([
  'string',
  'number',
  'boolean',
  'enum',
]);

export function validateSchema(schema: DuplicateWarningSchema): void {
  if (!schema || typeof schema !== 'object') {
    throw new DuplicateWarningError(
      DuplicateWarningErrorCode.INVALID_SCHEMA,
      'Schema must be an object'
    );
  }
  if (typeof schema.id !== 'string' || schema.id.trim().length === 0) {
    throw new DuplicateWarningError(
      DuplicateWarningErrorCode.INVALID_SCHEMA,
      'Schema id must be a non-empty string'
    );
  }
  if (!Number.isInteger(schema.version) || schema.version <= 0) {
    throw new DuplicateWarningError(
      DuplicateWarningErrorCode.INVALID_SCHEMA,
      'Schema version must be a positive integer'
    );
  }
  if (!Array.isArray(schema.fields) || schema.fields.length === 0) {
    throw new DuplicateWarningError(
      DuplicateWarningErrorCode.INVALID_SCHEMA,
      'Schema must define at least one field'
    );
  }

  const seenNames = new Set<string>();
  let keyCount = 0;

  for (const field of schema.fields) {
    if (!field || typeof field.name !== 'string' || field.name.trim().length === 0) {
      throw new DuplicateWarningError(
        DuplicateWarningErrorCode.INVALID_SCHEMA,
        'Every schema field must have a non-empty name'
      );
    }
    if (seenNames.has(field.name)) {
      throw new DuplicateWarningError(
        DuplicateWarningErrorCode.INVALID_SCHEMA,
        `Duplicate field name in schema: ${field.name}`,
        { field: field.name }
      );
    }
    seenNames.add(field.name);

    if (!VALID_FIELD_TYPES.has(field.type)) {
      throw new DuplicateWarningError(
        DuplicateWarningErrorCode.INVALID_SCHEMA,
        `Unsupported field type "${String(field.type)}" for ${field.name}`,
        { field: field.name, type: field.type }
      );
    }

    if (field.type === 'enum') {
      if (!Array.isArray(field.values) || field.values.length === 0) {
        throw new DuplicateWarningError(
          DuplicateWarningErrorCode.INVALID_SCHEMA,
          `Enum field ${field.name} must define a non-empty values array`,
          { field: field.name }
        );
      }
    }

    if (field.key) {
      keyCount += 1;
    }
  }

  if (typeof schema.idField !== 'string' || !seenNames.has(schema.idField)) {
    throw new DuplicateWarningError(
      DuplicateWarningErrorCode.INVALID_SCHEMA,
      `Schema idField "${String(schema.idField)}" must reference a defined field`
    );
  }

  if (keyCount === 0) {
    throw new DuplicateWarningError(
      DuplicateWarningErrorCode.INVALID_SCHEMA,
      'Schema must mark at least one field with key: true'
    );
  }
}

export function computeSchemaHash(schema: DuplicateWarningSchema): string {
  validateSchema(schema);
  return sha256Hex(canonicalJson(schema)).slice(0, 16);
}

function normalizeString(value: string, mode: DuplicateWarningNormalizeMode | undefined): string {
  switch (mode) {
    case 'trim':
      return value.trim();
    case 'lower':
      return value.toLowerCase();
    case 'lower_trim':
      return value.trim().toLowerCase();
    case 'upper_trim':
      return value.trim().toUpperCase();
    default:
      return value;
  }
}

function normalizeFieldValue(
  rawValue: unknown,
  field: DuplicateWarningFieldDef,
  rowIndex: number
): EncodedCell {
  if (rawValue === undefined || rawValue === null) {
    if (field.required) {
      throw new DuplicateWarningError(
        DuplicateWarningErrorCode.INVALID_RECORD,
        `Missing required field "${field.name}" at record[${rowIndex}]`,
        { rowIndex, field: field.name }
      );
    }
    return null;
  }

  if (field.type === 'string' || field.type === 'enum') {
    if (typeof rawValue !== 'string') {
      throw new DuplicateWarningError(
        DuplicateWarningErrorCode.INVALID_RECORD,
        `Field "${field.name}" at record[${rowIndex}] must be a string`,
        { rowIndex, field: field.name }
      );
    }
    const normalized = normalizeString(rawValue, field.normalize);
    if (field.required && normalized.length === 0) {
      throw new DuplicateWarningError(
        DuplicateWarningErrorCode.INVALID_RECORD,
        `Required field "${field.name}" at record[${rowIndex}] cannot be empty`,
        { rowIndex, field: field.name }
      );
    }
    if (field.type === 'enum' && field.values && !field.values.includes(normalized)) {
      throw new DuplicateWarningError(
        DuplicateWarningErrorCode.INVALID_RECORD,
        `Field "${field.name}" at record[${rowIndex}] has invalid enum value "${normalized}"`,
        { rowIndex, field: field.name, value: normalized }
      );
    }
    return normalized;
  }

  if (field.type === 'number') {
    if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) {
      throw new DuplicateWarningError(
        DuplicateWarningErrorCode.INVALID_RECORD,
        `Field "${field.name}" at record[${rowIndex}] must be a finite number`,
        { rowIndex, field: field.name }
      );
    }
    if (field.precision !== undefined) {
      const factor = 10 ** field.precision;
      return Math.round(rawValue * factor) / factor;
    }
    return rawValue;
  }

  if (field.type === 'boolean') {
    if (typeof rawValue !== 'boolean') {
      throw new DuplicateWarningError(
        DuplicateWarningErrorCode.INVALID_RECORD,
        `Field "${field.name}" at record[${rowIndex}] must be a boolean`,
        { rowIndex, field: field.name }
      );
    }
    return rawValue;
  }

  return null;
}

export function computeRecordFingerprint(
  record: DuplicateWarningRecord,
  schema: DuplicateWarningSchema = DEFAULT_SUBSCRIPTION_WARNING_SCHEMA,
  rowIndex = 0
): string {
  validateSchema(schema);
  const keyValues: EncodedCell[] = [];
  for (const field of schema.fields) {
    const normalized = normalizeFieldValue(record[field.name], field, rowIndex);
    if (field.key) {
      keyValues.push(normalized);
    }
  }
  return sha256Hex(canonicalJson(keyValues)).slice(0, 24);
}

export function encodeBatchWithSchema(
  records: readonly DuplicateWarningRecord[],
  schema: DuplicateWarningSchema = DEFAULT_SUBSCRIPTION_WARNING_SCHEMA,
  options: EncodeBatchOptions = {}
): EncodedDuplicateWarningBatch {
  validateSchema(schema);
  if (!Array.isArray(records)) {
    throw new DuplicateWarningError(
      DuplicateWarningErrorCode.INVALID_INPUT,
      'records must be an array'
    );
  }

  const maxBatchSize = options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE;
  if (!Number.isInteger(maxBatchSize) || maxBatchSize <= 0) {
    throw new DuplicateWarningError(
      DuplicateWarningErrorCode.INVALID_INPUT,
      'maxBatchSize must be a positive integer'
    );
  }
  if (records.length > maxBatchSize) {
    throw new DuplicateWarningError(
      DuplicateWarningErrorCode.BATCH_TOO_LARGE,
      `Batch size ${records.length} exceeds maxBatchSize ${maxBatchSize}`,
      { recordCount: records.length, maxBatchSize }
    );
  }

  const useDictionary = options.useDictionary ?? true;
  const schemaHash = computeSchemaHash(schema);
  const fieldNames = schema.fields.map((field) => field.name);
  const dictionary: string[] = [];
  const dictIndex = new Map<string, number>();
  const rows: EncodedCell[][] = [];

  const internString = (value: string): number => {
    const existing = dictIndex.get(value);
    if (existing !== undefined) {
      return existing;
    }
    const idx = dictionary.length;
    dictionary.push(value);
    dictIndex.set(value, idx);
    return idx;
  };

  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new DuplicateWarningError(
        DuplicateWarningErrorCode.INVALID_RECORD,
        `Record at index ${i} must be an object`,
        { rowIndex: i }
      );
    }

    const row: EncodedCell[] = [];
    const keyTuple: EncodedCell[] = [];

    for (const field of schema.fields) {
      const normalized = normalizeFieldValue(record[field.name], field, i);
      if (field.key) {
        keyTuple.push(normalized);
      }
      if (
        useDictionary &&
        typeof normalized === 'string' &&
        (field.type === 'enum' || field.key === true)
      ) {
        row.push(internString(normalized));
      } else {
        row.push(normalized);
      }
    }

    const fingerprint = sha256Hex(canonicalJson(keyTuple)).slice(0, 24);
    row.push(fingerprint);
    rows.push(row);
  }

  const rawBytes = Buffer.byteLength(JSON.stringify(records), 'utf8');
  const envelopeWithoutStats = {
    encodingVersion: DUPLICATE_WARNING_ENCODING_VERSION,
    schemaId: schema.id,
    schemaVersion: schema.version,
    schemaHash,
    fields: fieldNames,
    dictionary,
    rows,
  };
  const encodedBytes = Buffer.byteLength(JSON.stringify(envelopeWithoutStats), 'utf8');
  const bytesSaved = rawBytes - encodedBytes;
  const compressionRatio = rawBytes > 0 ? Number((encodedBytes / rawBytes).toFixed(4)) : 1;

  return {
    ...envelopeWithoutStats,
    stats: {
      recordCount: records.length,
      rawBytes,
      encodedBytes,
      bytesSaved,
      compressionRatio,
      dictionaryEntries: dictionary.length,
    },
  };
}

export function decodeBatchWithSchema(
  encoded: EncodedDuplicateWarningBatch,
  schema: DuplicateWarningSchema = DEFAULT_SUBSCRIPTION_WARNING_SCHEMA
): DuplicateWarningRecord[] {
  validateSchema(schema);
  if (!encoded || typeof encoded !== 'object') {
    throw new DuplicateWarningError(
      DuplicateWarningErrorCode.MALFORMED_BATCH,
      'Encoded batch must be an object'
    );
  }
  const expectedHash = computeSchemaHash(schema);
  if (
    encoded.schemaId !== schema.id ||
    encoded.schemaVersion !== schema.version ||
    encoded.schemaHash !== expectedHash
  ) {
    throw new DuplicateWarningError(
      DuplicateWarningErrorCode.SCHEMA_MISMATCH,
      `Encoded batch schema (${encoded.schemaId}@v${encoded.schemaVersion}) does not match expected schema (${schema.id}@v${schema.version})`,
      {
        expectedId: schema.id,
        expectedVersion: schema.version,
        actualId: encoded.schemaId,
        actualVersion: encoded.schemaVersion,
      }
    );
  }
  if (!Array.isArray(encoded.rows) || !Array.isArray(encoded.dictionary)) {
    throw new DuplicateWarningError(
      DuplicateWarningErrorCode.MALFORMED_BATCH,
      'Encoded batch must contain rows and dictionary arrays'
    );
  }

  const expectedArity = schema.fields.length + 1;
  const decoded: DuplicateWarningRecord[] = [];

  for (let rowIndex = 0; rowIndex < encoded.rows.length; rowIndex++) {
    const row = encoded.rows[rowIndex];
    if (!Array.isArray(row) || row.length !== expectedArity) {
      throw new DuplicateWarningError(
        DuplicateWarningErrorCode.MALFORMED_BATCH,
        `Row ${rowIndex} has arity ${Array.isArray(row) ? row.length : 'invalid'}, expected ${expectedArity}`,
        { rowIndex }
      );
    }

    const record: Record<string, unknown> = {};
    for (let col = 0; col < schema.fields.length; col++) {
      const field = schema.fields[col];
      const cell = row[col];
      if (cell === null) {
        record[field.name] = null;
        continue;
      }
      if ((field.type === 'string' || field.type === 'enum') && typeof cell === 'number') {
        if (!Number.isInteger(cell) || cell < 0 || cell >= encoded.dictionary.length) {
          throw new DuplicateWarningError(
            DuplicateWarningErrorCode.MALFORMED_BATCH,
            `Dictionary index ${cell} out of bounds at row ${rowIndex}, col ${col}`,
            { rowIndex, col, cell }
          );
        }
        record[field.name] = encoded.dictionary[cell];
      } else {
        record[field.name] = cell;
      }
    }
    decoded.push(record);
  }

  return decoded;
}

function resolveSeverity(occurrences: number, source: 'batch' | 'existing'): DuplicateWarningSeverity {
  if (source === 'existing' || occurrences >= 3) {
    return 'high';
  }
  return 'medium';
}

export function evaluateDuplicateWarningBatch(
  records: readonly DuplicateWarningRecord[],
  options: EvaluateDuplicateWarningOptions = {}
): BatchDuplicateWarningResult {
  const now = options.now ?? (() => Date.now());
  const startedAt = now();
  const schema = options.schema ?? DEFAULT_SUBSCRIPTION_WARNING_SCHEMA;

  const encodedBatch = encodeBatchWithSchema(records, schema, {
    useDictionary: options.useDictionary,
    maxBatchSize: options.maxBatchSize,
  });

  const existingByFingerprint = new Map<string, string>();
  if (options.existingFingerprints) {
    for (const [fp, id] of options.existingFingerprints.entries()) {
      existingByFingerprint.set(fp, id);
    }
  }
  if (options.existingRecords) {
    for (let i = 0; i < options.existingRecords.length; i++) {
      const rec = options.existingRecords[i];
      const id = String(rec[schema.idField] ?? `existing-${i}`);
      const fp = computeRecordFingerprint(rec, schema, i);
      if (!existingByFingerprint.has(fp)) {
        existingByFingerprint.set(fp, id);
      }
    }
  }

  const idColIndex = schema.fields.findIndex((f) => f.name === schema.idField);
  const fingerprintColIndex = schema.fields.length;

  const seenInBatch = new Map<string, string[]>();
  const warnings: DuplicateWarning[] = [];

  for (let i = 0; i < encodedBatch.rows.length; i++) {
    const row = encodedBatch.rows[i];
    const rawId = row[idColIndex];
    const recordId =
      typeof rawId === 'number' ? encodedBatch.dictionary[rawId] : String(rawId ?? `row-${i}`);
    const fingerprint = String(row[fingerprintColIndex]);

    const existingId = existingByFingerprint.get(fingerprint);
    const batchMatches = seenInBatch.get(fingerprint);

    if (existingId !== undefined) {
      const matchedIds = batchMatches ? [existingId, ...batchMatches] : [existingId];
      const occurrences = matchedIds.length + 1;
      warnings.push({
        recordId,
        duplicateOfId: existingId,
        matchedIds,
        fingerprint,
        source: 'existing',
        severity: resolveSeverity(occurrences, 'existing'),
        occurrences,
        reason: `Matches existing record ${existingId} on schema ${schema.id}`,
      });
    } else if (batchMatches !== undefined && batchMatches.length > 0) {
      const occurrences = batchMatches.length + 1;
      warnings.push({
        recordId,
        duplicateOfId: batchMatches[0],
        matchedIds: [...batchMatches],
        fingerprint,
        source: 'batch',
        severity: resolveSeverity(occurrences, 'batch'),
        occurrences,
        reason: `Matches earlier batch record ${batchMatches[0]} on schema ${schema.id}`,
      });
    }

    if (batchMatches) {
      batchMatches.push(recordId);
    } else {
      seenInBatch.set(fingerprint, [recordId]);
    }
  }

  const durationMs = Math.max(0, now() - startedAt);
  const savingsRatio =
    encodedBatch.stats.rawBytes > 0
      ? Number((encodedBatch.stats.bytesSaved / encodedBatch.stats.rawBytes).toFixed(4))
      : 0;

  const metrics: DuplicateWarningMetricsSnapshot = {
    recordCount: records.length,
    uniqueCount: seenInBatch.size,
    duplicateCount: warnings.length,
    warningCount: warnings.length,
    rawBytes: encodedBatch.stats.rawBytes,
    encodedBytes: encodedBatch.stats.encodedBytes,
    bytesSaved: encodedBatch.stats.bytesSaved,
    savingsRatio,
    durationMs,
  };

  options.onEvent?.({
    type: 'batch_evaluated',
    schemaId: schema.id,
    schemaVersion: schema.version,
    recordCount: records.length,
    warningCount: warnings.length,
    bytesSaved: encodedBatch.stats.bytesSaved,
    durationMs,
  });
  options.onMetrics?.(metrics);

  return {
    schemaId: schema.id,
    schemaVersion: schema.version,
    encodedBatch,
    warnings,
    uniqueCount: seenInBatch.size,
    duplicateCount: warnings.length,
    metrics,
  };
}
