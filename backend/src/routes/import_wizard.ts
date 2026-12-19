export interface SubscriptionImportRow {
  name: string;
  amount: number;
  currency: string;
  billingCycle: 'monthly' | 'quarterly' | 'yearly' | 'weekly';
  nextBillingDate: string;
  category?: string;
  provider?: string;
  externalId?: string;
}

export interface RowError { row: number; field: string; message: string; }
export interface RowResult { row: number; status: 'ok' | 'error'; data?: SubscriptionImportRow; errors: RowError[]; }
export interface ImportSummary { total: number; ok: number; failed: number; }

const ALLOWED_CYCLES = new Set(['monthly', 'quarterly', 'yearly', 'weekly']);

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') { q = false; }
      else cur += ch;
    } else {
      if (ch === '"') q = true;
      else if (ch === ',') { out.push(cur); cur = ''; }
      else cur += ch;
    }
  }
  out.push(cur);
  return out;
}

export function parseCsv(text: string): Record<string, string>[] {
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').filter((l) => l.trim().length > 0);
  if (lines.length === 0) return [];
  const headers = splitCsvLine(lines[0]).map((h) => h.trim());
  return lines.slice(1).map((line) => {
    const cols = splitCsvLine(line);
    const out: Record<string, string> = {};
    headers.forEach((h, i) => { out[h] = (cols[i] ?? '').trim(); });
    return out;
  });
}

export function validateRow(raw: Record<string, string>, row: number): RowResult {
  const errors: RowError[] = [];
  const name = (raw.name || '').trim();
  if (!name) errors.push({ row, field: 'name', message: 'name is required' });

  const amount = Number(raw.amount);
  if (!raw.amount || !Number.isFinite(amount) || amount <= 0) {
    errors.push({ row, field: 'amount', message: 'amount must be a positive number' });
  }

  const currency = (raw.currency || '').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) errors.push({ row, field: 'currency', message: 'currency must be a 3-letter code' });

  const billingCycle = (raw.billingCycle || '').trim().toLowerCase() as SubscriptionImportRow['billingCycle'];
  if (!ALLOWED_CYCLES.has(billingCycle)) {
    errors.push({ row, field: 'billingCycle', message: 'billingCycle must be monthly|quarterly|yearly|weekly' });
  }

  const nextBillingDate = (raw.nextBillingDate || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}/.test(nextBillingDate) || Number.isNaN(Date.parse(nextBillingDate))) {
    errors.push({ row, field: 'nextBillingDate', message: 'nextBillingDate must be an ISO date' });
  }

  if (errors.length > 0) return { row, status: 'error', errors };
  return {
    row,
    status: 'ok',
    errors: [],
    data: { name, amount, currency, billingCycle, nextBillingDate, category: raw.category?.trim() || undefined, provider: raw.provider?.trim() || undefined, externalId: raw.externalId?.trim() || undefined },
  };
}

export function validateImportRows(rows: Record<string, string>[]): { results: RowResult[]; summary: ImportSummary } {
  const results = rows.map((r, i) => validateRow(r, i + 2));
  const ok = results.filter((r) => r.status === 'ok').length;
  return { results, summary: { total: results.length, ok, failed: results.length - ok } };
}

export function buildImportPreview(csvText: string): { results: RowResult[]; summary: ImportSummary } {
  return validateImportRows(parseCsv(csvText));
}

export interface ImportWizardOptions { dryRun?: boolean; skipDuplicates?: boolean; }
export interface ImportWizardResult {
  dryRun: boolean;
  summary: { total: number; imported: number; skipped: number; failed: number };
  rows: Array<{ row: number; status: 'imported' | 'skipped' | 'failed' | 'validated'; errors: { field: string; message: string }[] }>;
}
export type ExistingChecker = (externalId: string | undefined, name: string) => Promise<boolean> | boolean;
export type Importer = (row: SubscriptionImportRow) => Promise<void> | void;

export async function runImportWizard(
  csvText: string,
  opts: ImportWizardOptions,
  deps: { exists: ExistingChecker; importRow: Importer },
): Promise<ImportWizardResult> {
  const preview = buildImportPreview(csvText);
  const rows: ImportWizardResult['rows'] = [];
  let imported = 0;
  let skipped = 0;
  let failed = 0;

  for (const r of preview.results) {
    if (r.status === 'error' || !r.data) {
      failed++;
      rows.push({ row: r.row, status: 'failed', errors: r.errors.map((e) => ({ field: e.field, message: e.message })) });
      continue;
    }
    const isDup = await deps.exists(r.data.externalId, r.data.name);
    if (isDup && opts.skipDuplicates) {
      skipped++;
      rows.push({ row: r.row, status: 'skipped', errors: [] });
      continue;
    }
    if (opts.dryRun) {
      rows.push({ row: r.row, status: 'validated', errors: [] });
      imported++;
      continue;
    }
    await deps.importRow(r.data);
    imported++;
    rows.push({ row: r.row, status: 'imported', errors: [] });
  }

  return { dryRun: !!opts.dryRun, summary: { total: preview.summary.total, imported, skipped, failed }, rows };
}
