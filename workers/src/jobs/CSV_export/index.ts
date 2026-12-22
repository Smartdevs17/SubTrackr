/**
 * CSV export worker job (issue #2420).
 *
 * Validates queued CSV export payloads, builds CSV rows with jurisdiction
 * specific formatting (delimiter, decimal separator, date format, field
 * allowlist), and emits observability events. Callers decide whether to retry
 * based on the outcome's `retryable` flag.
 */

export type CsvExportJurisdiction = 'US' | 'EU' | 'GB' | 'CA' | 'AU' | 'UNKNOWN';

export interface CsvExportJurisdictionFormat {
  readonly jurisdiction: CsvExportJurisdiction;
  readonly delimiter: string;
  readonly decimalSeparator: string;
  readonly dateFormat: 'MM/DD/YYYY' | 'DD/MM/YYYY' | 'YYYY-MM-DD';
  readonly allowedFields: readonly string[];
}

export const CSV_EXPORT_FORMATS: ReadonlyMap<CsvExportJurisdiction, CsvExportJurisdictionFormat> = new Map([
  [
    'US',
    { jurisdiction: 'US', delimiter: ',', decimalSeparator: '.', dateFormat: 'MM/DD/YYYY', allowedFields: ['id', 'name', 'amount', 'currency', 'status', 'createdAt'] },
  ],
  [
    'EU',
    { jurisdiction: 'EU', delimiter: ';', decimalSeparator: ',', dateFormat: 'DD/MM/YYYY', allowedFields: ['id', 'name', 'amount', 'currency', 'status', 'createdAt', 'vatId'] },
  ],
  [
    'GB',
    { jurisdiction: 'GB', delimiter: ',', decimalSeparator: '.', dateFormat: 'DD/MM/YYYY', allowedFields: ['id', 'name', 'amount', 'currency', 'status', 'createdAt', 'vatNumber'] },
  ],
  [
    'CA',
    { jurisdiction: 'CA', delimiter: ',', decimalSeparator: '.', dateFormat: 'YYYY-MM-DD', allowedFields: ['id', 'name', 'amount', 'currency', 'status', 'createdAt', 'taxId'] },
  ],
  [
    'AU',
    { jurisdiction: 'AU', delimiter: ',', decimalSeparator: '.', dateFormat: 'DD/MM/YYYY', allowedFields: ['id', 'name', 'amount', 'currency', 'status', 'createdAt', 'abn'] },
  ],
  [
    'UNKNOWN',
    { jurisdiction: 'UNKNOWN', delimiter: ',', decimalSeparator: '.', dateFormat: 'YYYY-MM-DD', allowedFields: ['id', 'name', 'amount', 'currency', 'status', 'createdAt'] },
  ],
]);

export function resolveJurisdiction(origin?: string | string[] | undefined): CsvExportJurisdiction {
  const raw = Array.isArray(origin) ? origin[0] : origin;
  if (typeof raw !== 'string') return 'UNKNOWN';
  const host = raw.replace(/^https?:\/\//, '').split(':')[0].toLowerCase();
  if (host.endsWith('.eu') || host.includes('europa.eu')) return 'EU';
  if (host.endsWith('.co.uk') || host.endsWith('.uk')) return 'GB';
  if (host.endsWith('.ca')) return 'CA';
  if (host.endsWith('.com.au') || host.endsWith('.au')) return 'AU';
  if (host.endsWith('.us') || host.endsWith('.com')) return 'US';
  return 'UNKNOWN';
}

export function formatAmount(amountCents: number, format: CsvExportJurisdictionFormat): string {
  const units = amountCents / 100;
  const formatted = units.toFixed(2).replace('.', format.decimalSeparator);
  return formatted;
}

export function formatDate(isoString: string, format: CsvExportJurisdictionFormat): string {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return isoString;
  const pad = (n: number) => String(n).padStart(2, '0');
  const year = date.getUTCFullYear();
  const month = pad(date.getUTCMonth() + 1);
  const day = pad(date.getUTCDate());
  switch (format.dateFormat) {
    case 'MM/DD/YYYY': return `${month}/${day}/${year}`;
    case 'DD/MM/YYYY': return `${day}/${month}/${year}`;
    case 'YYYY-MM-DD': return `${year}-${month}-${day}`;
    default: return `${year}-${month}-${day}`;
  }
}

export function buildCsvRow(record: Record<string, unknown>, format: CsvExportJurisdictionFormat): string {
  const escapeCsv = (value: unknown): string => {
    const s = String(value);
    if (s.includes(format.delimiter) || s.includes('"') || s.includes('\n') || s.includes('\r')) {
      return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
  };

  return format.allowedFields
    .map((field) => {
      const value = record[field];
      if (value === undefined || value === null) return '';
      if (typeof value === 'number' && field === 'amount') return formatAmount(value as number, format);
      if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)) return formatDate(value, format);
      return escapeCsv(value);
    })
    .join(format.delimiter);
}

export function buildCsvHeader(format: CsvExportJurisdictionFormat): string {
  return format.allowedFields.join(format.delimiter);
}

export interface CsvExportPayload {
  requestId: string;
  userId: string;
  jurisdiction: CsvExportJurisdiction;
  records: readonly Record<string, unknown>[];
  origin?: string | string[] | undefined;
}

export interface CsvExportLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface CsvExportMetrics {
  increment(name: string, value?: number, tags?: Record<string, string>): void;
}

export interface CsvExportTrace {
  trace(operation: string, meta: { requestId: string; durationMs: number; status: 'ok' | 'error' }): void;
}

export interface CsvExportObservability {
  readonly log?: CsvExportLogger;
  readonly metric?: CsvExportMetrics;
  readonly trace?: CsvExportTrace;
}

export interface CsvExportResult {
  readonly ok: boolean;
  readonly requestId: string;
  readonly csv?: string;
  readonly byteLength?: number;
  readonly code?: string;
  readonly retryable?: boolean;
}

export interface CsvExportStore {
  save(requestId: string, csv: string): Promise<void> | void;
}

export interface CsvExportJobDeps {
  readonly format?: (jurisdiction: CsvExportJurisdiction) => CsvExportJurisdictionFormat;
  readonly store?: CsvExportStore;
  readonly observability?: CsvExportObservability;
  readonly now?: () => Date;
}

export class CsvExportValidationError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = 'CsvExportValidationError';
    this.code = code;
    this.retryable = retryable;
  }
}

export function createCsvExportJob(deps: CsvExportJobDeps = {}) {
  const { format: getFormat, store, observability, now } = deps;

  return {
    async export(payload: CsvExportPayload): Promise<CsvExportResult> {
      const requestId = typeof payload.requestId === 'string' ? payload.requestId : 'unknown';
      const startedAt = (now?.() ?? new Date()).getTime();

      try {
        if (!payload.userId || typeof payload.userId !== 'string') {
          throw new CsvExportValidationError('INVALID_INPUT', 'userId is required');
        }
        if (!Array.isArray(payload.records) || payload.records.length === 0) {
          throw new CsvExportValidationError('INVALID_INPUT', 'records must be a non-empty array');
        }

        const origin = Array.isArray(payload.origin) ? payload.origin[0] : payload.origin;
        const jurisdiction = resolveJurisdiction(origin);
        const fmt = getFormat?.(jurisdiction) ?? CSV_EXPORT_FORMATS.get(jurisdiction) ?? CSV_EXPORT_FORMATS.get('UNKNOWN')!;

        const lines = [buildCsvHeader(fmt), ...payload.records.map((r) => buildCsvRow(r, fmt))];
        const csv = lines.join('\n') + '\n';

        observability?.log?.({ level: 'info', event: 'csv_export.built', requestId, userId: payload.userId, jurisdiction, records: payload.records.length });

        if (store) {
          const storeStartedAt = (now?.() ?? new Date()).getTime();
          try {
            await store.save(requestId, csv);
            observability?.trace?.({ operation: 'csv_export.store', requestId, durationMs: (now?.() ?? new Date()).getTime() - storeStartedAt, status: 'ok' });
          } catch (error) {
            observability?.trace?.({ operation: 'csv_export.store', requestId, durationMs: (now?.() ?? new Date()).getTime() - storeStartedAt, status: 'error' });
            throw new CsvExportValidationError('STORAGE_FAILED', error instanceof Error ? error.message : String(error), true);
          }
        }

        observability?.metric?.({ name: 'csv_export.success_total', value: 1, tags: { jurisdiction } });
        observability?.trace?.({ operation: 'csv_export.build', requestId, durationMs: (now?.() ?? new Date()).getTime() - startedAt, status: 'ok' });

        return {
          ok: true,
          requestId,
          csv,
          byteLength: Buffer.byteLength(csv),
        };
      } catch (error) {
        observability?.metric?.({ name: 'csv_export.failure_total', value: 1, tags: { jurisdiction: payload.jurisdiction ?? 'UNKNOWN' } });
        observability?.trace?.({ operation: 'csv_export.build', requestId, durationMs: (now?.() ?? new Date()).getTime() - startedAt, status: 'error' });

        if (error instanceof CsvExportValidationError) {
          observability?.log?.({ level: 'error', event: 'csv_export.failed', requestId, userId: payload.userId, details: { code: error.code, message: error.message } });
          return { ok: false, requestId, code: error.code, retryable: error.retryable };
        }

        observability?.log?.({ level: 'error', event: 'csv_export.failed', requestId, userId: payload.userId, details: { message: error instanceof Error ? error.message : String(error) } });
        return { ok: false, requestId, code: 'INTERNAL', retryable: true };
      }
    },
  };
}

export type CsvExportJob = ReturnType<typeof createCsvExportJob>;

export function isCsvExportResult(value: unknown): value is CsvExportResult {
  return typeof value === 'object' && value !== null && 'ok' in value && 'requestId' in value;
}
