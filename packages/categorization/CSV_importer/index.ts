export type CsvImporterErrorCode =
  | 'INVALID_INPUT'
  | 'CONTENT_LENGTH_REQUIRED'
  | 'CONTENT_LENGTH_EXCEEDED'
  | 'ROW_LIMIT_EXCEEDED'
  | 'COLUMN_LIMIT_EXCEEDED'
  | 'CELL_LIMIT_EXCEEDED';

export class CsvImporterError extends Error {
  readonly code: CsvImporterErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: CsvImporterErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'CsvImporterError';
    this.code = code;
    this.details = Object.freeze({ ...details });
  }
}

export interface CsvImporterPolicy {
  /** Max bytes accepted for the raw CSV payload. */
  maxContentLengthBytes: number;
  /** Max data rows (excluding header). */
  maxRows: number;
  /** Max columns per row. */
  maxColumns: number;
  /** Max bytes per individual cell. */
  maxCellBytes: number;
  /** When true, missing content length is rejected before parsing. */
  requireContentLength: boolean;
}

export const DEFAULT_CSV_IMPORTER_POLICY: Readonly<CsvImporterPolicy> = Object.freeze({
  maxContentLengthBytes: 1024 * 1024,
  maxRows: 5000,
  maxColumns: 64,
  maxCellBytes: 8 * 1024,
  requireContentLength: true,
});

export interface CsvImportInput {
  content: string;
  /** Declared Content-Length in bytes. When absent, policy decides. */
  contentLengthBytes?: number | null;
  source?: string;
}

export interface CsvImportRow {
  index: number;
  values: string[];
  record: Record<string, string>;
}

export interface CsvImportResult {
  headers: string[];
  rows: CsvImportRow[];
  stats: {
    bytes: number;
    rowCount: number;
    columnCount: number;
  };
}

export interface CsvImporterLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface CsvImporterMetrics {
  increment(name: string, value?: number, tags?: Record<string, string>): void;
}

export interface CsvImporterOptions {
  policy?: Partial<CsvImporterPolicy>;
  logger?: CsvImporterLogger;
  metrics?: CsvImporterMetrics;
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function normalizePolicy(policy?: Partial<CsvImporterPolicy>): CsvImporterPolicy {
  const merged = { ...DEFAULT_CSV_IMPORTER_POLICY, ...(policy ?? {}) };
  for (const [key, value] of Object.entries(merged) as Array<[keyof CsvImporterPolicy, unknown]>) {
    if (typeof value === 'boolean') continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || !Number.isInteger(value)) {
      throw new CsvImporterError('INVALID_INPUT', `${key} must be a positive integer`, { [key]: value });
    }
  }
  return merged;
}

function assertContentLength(
  input: CsvImportInput,
  policy: CsvImporterPolicy,
  logger?: CsvImporterLogger,
  metrics?: CsvImporterMetrics,
): number {
  const actual = byteLength(input.content);
  const declared = input.contentLengthBytes;

  if (declared === undefined || declared === null) {
    if (policy.requireContentLength) {
      metrics?.increment('csv_import.rejected_total', 1, { reason: 'missing_content_length' });
      logger?.warn('csv_import.rejected', { reason: 'missing_content_length', source: input.source });
      throw new CsvImporterError('CONTENT_LENGTH_REQUIRED', 'Content-Length is required', {
        maxContentLengthBytes: policy.maxContentLengthBytes,
      });
    }
  } else {
    if (!Number.isInteger(declared) || declared < 0) {
      throw new CsvImporterError('INVALID_INPUT', 'contentLengthBytes must be a non-negative integer', {
        contentLengthBytes: declared,
      });
    }
    if (declared > policy.maxContentLengthBytes) {
      metrics?.increment('csv_import.rejected_total', 1, { reason: 'declared_content_length' });
      logger?.warn('csv_import.rejected', {
        reason: 'declared_content_length',
        contentLengthBytes: declared,
        maxContentLengthBytes: policy.maxContentLengthBytes,
        source: input.source,
      });
      throw new CsvImporterError('CONTENT_LENGTH_EXCEEDED', 'CSV payload exceeds content-length ceiling', {
        contentLengthBytes: declared,
        maxContentLengthBytes: policy.maxContentLengthBytes,
      });
    }
  }

  if (actual > policy.maxContentLengthBytes) {
    metrics?.increment('csv_import.rejected_total', 1, { reason: 'actual_content_length' });
    logger?.warn('csv_import.rejected', {
      reason: 'actual_content_length',
      contentLengthBytes: actual,
      maxContentLengthBytes: policy.maxContentLengthBytes,
      source: input.source,
    });
    throw new CsvImporterError('CONTENT_LENGTH_EXCEEDED', 'CSV payload exceeds content-length ceiling', {
      contentLengthBytes: actual,
      maxContentLengthBytes: policy.maxContentLengthBytes,
    });
  }

  return actual;
}

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else if (ch === ',') {
      out.push(current);
      current = '';
    } else if (ch === '"') {
      inQuotes = true;
    } else {
      current += ch;
    }
  }
  out.push(current);
  return out;
}

export function parseCsvWithCeilings(
  input: CsvImportInput,
  options: CsvImporterOptions = {},
): CsvImportResult {
  if (!input || typeof input.content !== 'string') {
    throw new CsvImporterError('INVALID_INPUT', 'content must be a string');
  }
  const policy = normalizePolicy(options.policy);
  const bytes = assertContentLength(input, policy, options.logger, options.metrics);

  const lines = input.content
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
  if (lines.length === 0) {
    throw new CsvImporterError('INVALID_INPUT', 'CSV content must include a header row');
  }

  const headers = splitCsvLine(lines[0]).map((h) => h.trim());
  if (headers.length === 0 || headers.some((h) => h.length === 0)) {
    throw new CsvImporterError('INVALID_INPUT', 'CSV header must contain non-empty column names');
  }
  if (headers.length > policy.maxColumns) {
    options.metrics?.increment('csv_import.rejected_total', 1, { reason: 'column_limit' });
    throw new CsvImporterError('COLUMN_LIMIT_EXCEEDED', 'CSV column count exceeds ceiling', {
      columnCount: headers.length,
      maxColumns: policy.maxColumns,
    });
  }

  const dataLines = lines.slice(1);
  if (dataLines.length > policy.maxRows) {
    options.metrics?.increment('csv_import.rejected_total', 1, { reason: 'row_limit' });
    throw new CsvImporterError('ROW_LIMIT_EXCEEDED', 'CSV row count exceeds ceiling', {
      rowCount: dataLines.length,
      maxRows: policy.maxRows,
    });
  }

  const rows = dataLines.map((line, index) => {
    const values = splitCsvLine(line);
    if (values.length > policy.maxColumns) {
      throw new CsvImporterError('COLUMN_LIMIT_EXCEEDED', 'CSV column count exceeds ceiling', {
        row: index + 1,
        columnCount: values.length,
        maxColumns: policy.maxColumns,
      });
    }
    for (const value of values) {
      if (byteLength(value) > policy.maxCellBytes) {
        options.metrics?.increment('csv_import.rejected_total', 1, { reason: 'cell_limit' });
        throw new CsvImporterError('CELL_LIMIT_EXCEEDED', 'CSV cell exceeds content-length ceiling', {
          row: index + 1,
          maxCellBytes: policy.maxCellBytes,
        });
      }
    }
    const record: Record<string, string> = {};
    headers.forEach((header, i) => {
      record[header] = values[i] ?? '';
    });
    return { index: index + 1, values, record };
  });

  options.metrics?.increment('csv_import.accepted_total', 1, { source: input.source ?? 'unknown' });
  options.logger?.info('csv_import.accepted', {
    source: input.source ?? 'unknown',
    bytes,
    rowCount: rows.length,
    columnCount: headers.length,
  });

  return {
    headers,
    rows,
    stats: { bytes, rowCount: rows.length, columnCount: headers.length },
  };
}
