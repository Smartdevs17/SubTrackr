export type ExportFormat = 'json' | 'csv';

export interface ExportBundleManifest {
  name: 'subtrackr-export-bundle';
  version: 1;
  generatedAt: string;
  appVersion?: string;
  format: ExportFormat;
  filters?: Record<string, unknown>;
  recordCount: number;
  checksumSha256: string;
}

export interface ExportBundle<T = unknown> {
  manifest: ExportBundleManifest;
  data: T[];
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => JSON.stringify(k) + ':' + stableStringify(obj[k])).join(',')}}`;
}

export async function sha256Hex(input: string): Promise<string> {
  const g = globalThis as unknown as { crypto?: { subtle?: SubtleCrypto } };
  if (g.crypto?.subtle) {
    const data = new TextEncoder().encode(input);
    const hash = await g.crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(hash))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  const { createHash } = await import('crypto');
  return createHash('sha256').update(input).digest('hex');
}

export function toCsv(rows: Record<string, unknown>[]): string {
  if (rows.length === 0) return '';
  const headers = Array.from(
    rows.reduce((s, r) => {
      Object.keys(r).forEach((k) => s.add(k));
      return s;
    }, new Set<string>())
  ).sort();
  const escape = (v: unknown) => {
    if (v === null || v === undefined) return '';
    const s = typeof v === 'string' ? v : JSON.stringify(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [headers.join(',')];
  for (const row of rows) {
    lines.push(headers.map((h) => escape((row as Record<string, unknown>)[h])).join(','));
  }
  return lines.join('\n');
}

export async function buildExportBundle<T extends Record<string, unknown>>(opts: {
  data: T[];
  format?: ExportFormat;
  appVersion?: string;
  filters?: Record<string, unknown>;
  generatedAt?: string;
}): Promise<ExportBundle<T> & { csv?: string }> {
  const format = opts.format ?? 'json';
  const generatedAt = opts.generatedAt ?? new Date().toISOString();
  const payload = stableStringify(opts.data);
  const checksumSha256 = await sha256Hex(payload);
  const manifest: ExportBundleManifest = {
    name: 'subtrackr-export-bundle',
    version: 1,
    generatedAt,
    appVersion: opts.appVersion,
    format,
    filters: opts.filters,
    recordCount: opts.data.length,
    checksumSha256,
  };
  return {
    manifest,
    data: opts.data,
    ...(format === 'csv' ? { csv: toCsv(opts.data) } : {}),
  };
}

export async function verifyExportBundle(
  bundle: ExportBundle
): Promise<{ ok: boolean; reason?: string }> {
  if (!bundle || bundle.manifest?.name !== 'subtrackr-export-bundle')
    return { ok: false, reason: 'invalid_manifest' };
  if (bundle.manifest.version !== 1) return { ok: false, reason: 'unsupported_version' };
  if (!Array.isArray(bundle.data)) return { ok: false, reason: 'invalid_data' };
  if (bundle.data.length !== bundle.manifest.recordCount)
    return { ok: false, reason: 'record_count_mismatch' };
  const checksum = await sha256Hex(stableStringify(bundle.data));
  if (checksum !== bundle.manifest.checksumSha256)
    return { ok: false, reason: 'checksum_mismatch' };
  return { ok: true };
}
