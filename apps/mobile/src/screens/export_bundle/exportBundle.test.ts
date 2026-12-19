import { buildExportBundle, verifyExportBundle } from './index';
import type { ExportBundle } from './index';

describe('export bundle', () => {
  const data = [
    { id: 'sub_2', name: 'B', amount: 20 },
    { id: 'sub_1', name: 'A', amount: 10 },
  ];

  test('builds manifest with stable checksum', async () => {
    const a = await buildExportBundle({
      data,
      format: 'json',
      appVersion: '1.0.0',
      generatedAt: '2026-01-01T00:00:00.000Z',
    });
    const b = await buildExportBundle({
      data: [...data].reverse().reverse(),
      format: 'json',
      appVersion: '1.0.0',
      generatedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(a.manifest.name).toBe('subtrackr-export-bundle');
    expect(a.manifest.recordCount).toBe(2);
    expect(a.manifest.checksumSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(a.manifest.checksumSha256).toBe(b.manifest.checksumSha256);
  });

  test('verifies valid bundle', async () => {
    const bundle = await buildExportBundle({
      data,
      format: 'json',
      generatedAt: '2026-01-01T00:00:00.000Z',
    });
    await expect(verifyExportBundle(bundle)).resolves.toEqual({ ok: true });
  });

  test('detects tampering', async () => {
    const bundle = await buildExportBundle({
      data,
      format: 'json',
      generatedAt: '2026-01-01T00:00:00.000Z',
    });
    const tampered: ExportBundle = {
      ...bundle,
      data: [{ ...bundle.data[0], amount: 999 }, bundle.data[1]],
    };
    const res = await verifyExportBundle(tampered);
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('checksum_mismatch');
  });

  test('rejects count mismatch', async () => {
    const bundle = await buildExportBundle({
      data,
      format: 'json',
      generatedAt: '2026-01-01T00:00:00.000Z',
    });
    const bad: ExportBundle = { ...bundle, manifest: { ...bundle.manifest, recordCount: 99 } };
    await expect(verifyExportBundle(bad)).resolves.toEqual({
      ok: false,
      reason: 'record_count_mismatch',
    });
  });

  test('emits csv when requested', async () => {
    const bundle = await buildExportBundle({
      data,
      format: 'csv',
      generatedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(bundle.csv).toContain('amount,id,name');
    expect(bundle.csv).toContain('sub_1');
  });
});
