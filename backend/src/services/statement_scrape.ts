/**
 * Statement scrape / normalization service.
 *
 * Parses raw statement rows (CSV-like objects) into normalized transactions.
 * Designed for CI validation: deterministic, no network, injected clock/logging.
 */
export interface RawStatementRow {
  date?: string;
  description?: string;
  amount?: string | number;
  currency?: string;
  merchant?: string;
  [key: string]: unknown;
}

export interface NormalizedStatementTransaction {
  id: string;
  postedAt: string;
  description: string;
  merchant: string;
  amountCents: number;
  currency: string;
  raw: RawStatementRow;
}

export interface StatementScrapeResult {
  source: string;
  transactions: NormalizedStatementTransaction[];
  errors: Array<{ index: number; message: string }>;
  stats: { total: number; parsed: number; failed: number };
}

export interface StatementScrapeLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface StatementScrapeMetrics {
  increment(name: string, value?: number, tags?: Record<string, string>): void;
}

export interface StatementScrapeOptions {
  source?: string;
  defaultCurrency?: string;
  logger?: StatementScrapeLogger;
  metrics?: StatementScrapeMetrics;
}

export class StatementScrapeError extends Error {
  readonly code = 'STATEMENT_SCRAPE_ERROR';
  constructor(message: string) {
    super(message);
    this.name = 'StatementScrapeError';
  }
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseAmountCents(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.round(value * 100);
  if (typeof value !== 'string') throw new StatementScrapeError('amount must be a number or string');
  const cleaned = value.replace(/[$,\s]/g, '').replace(/^\((.*)\)$/, '-$1');
  if (!/^[-+]?\d+(\.\d{1,2})?$/.test(cleaned)) {
    throw new StatementScrapeError(`invalid amount: ${value}`);
  }
  return Math.round(Number.parseFloat(cleaned) * 100);
}

function parseIsoDate(value: unknown): string {
  const raw = asNonEmptyString(value);
  if (!raw) throw new StatementScrapeError('date is required');
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) throw new StatementScrapeError(`invalid date: ${raw}`);
  return new Date(ms).toISOString();
}

function stableId(source: string, index: number, row: RawStatementRow): string {
  const basis = [source, index, row.date ?? '', row.amount ?? '', row.description ?? row.merchant ?? ''].join('|');
  let hash = 2166136261;
  for (const ch of basis) {
    hash ^= ch.charCodeAt(0);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return `stmt_${hash.toString(16).padStart(8, '0')}`;
}

export function normalizeStatementRows(
  rows: RawStatementRow[],
  options: StatementScrapeOptions = {},
): StatementScrapeResult {
  if (!Array.isArray(rows)) throw new StatementScrapeError('rows must be an array');
  const source = options.source ?? 'manual';
  const defaultCurrency = (options.defaultCurrency ?? 'USD').toUpperCase();
  const transactions: NormalizedStatementTransaction[] = [];
  const errors: Array<{ index: number; message: string }> = [];

  rows.forEach((row, index) => {
    try {
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        throw new StatementScrapeError('row must be an object');
      }
      const description = asNonEmptyString(row.description) ?? asNonEmptyString(row.merchant) ?? 'Unknown transaction';
      const merchant = asNonEmptyString(row.merchant) ?? description;
      const currency = (asNonEmptyString(row.currency) ?? defaultCurrency).toUpperCase();
      if (!/^[A-Z]{3}$/.test(currency)) throw new StatementScrapeError(`invalid currency: ${currency}`);
      const tx: NormalizedStatementTransaction = {
        id: stableId(source, index, row),
        postedAt: parseIsoDate(row.date),
        description,
        merchant,
        amountCents: parseAmountCents(row.amount),
        currency,
        raw: row,
      };
      transactions.push(tx);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push({ index, message });
      options.logger?.warn('statement_scrape.row_failed', { source, index, message });
      options.metrics?.increment('statement_scrape.row_failed_total', 1, { source });
    }
  });

  options.metrics?.increment('statement_scrape.rows_total', rows.length, { source });
  options.metrics?.increment('statement_scrape.rows_parsed_total', transactions.length, { source });
  options.logger?.info('statement_scrape.completed', {
    source,
    total: rows.length,
    parsed: transactions.length,
    failed: errors.length,
  });

  return {
    source,
    transactions,
    errors,
    stats: { total: rows.length, parsed: transactions.length, failed: errors.length },
  };
}

export function parseStatementCsv(csv: string, options: StatementScrapeOptions = {}): StatementScrapeResult {
  if (typeof csv !== 'string') throw new StatementScrapeError('csv must be a string');
  const lines = csv
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return normalizeStatementRows([], options);
  const headers = splitCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
  const rows: RawStatementRow[] = lines.slice(1).map((line) => {
    const values = splitCsvLine(line);
    const row: RawStatementRow = {};
    headers.forEach((header, i) => {
      row[header] = values[i] ?? '';
    });
    return row;
  });
  return normalizeStatementRows(rows, options);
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
