import { buildImportPreview, runImportWizard } from '../../routes/import_wizard';

describe('import_wizard route/logic', () => {
  const csv = [
    'name,amount,currency,billingCycle,nextBillingDate,externalId',
    'Netflix,15.99,USD,monthly,2026-07-01,netflix-1',
    'Bad,0,US,yearly,not-a-date,',
  ].join('\n');

  test('preview reports row errors', () => {
    const preview = buildImportPreview(csv);
    expect(preview.summary.failed).toBe(1);
    expect(preview.summary.ok).toBe(1);
  });

  test('dry run does not import', async () => {
    const imported: any[] = [];
    const res = await runImportWizard(csv, { dryRun: true }, {
      exists: () => false,
      importRow: (r) => { imported.push(r); },
    });
    expect(imported).toHaveLength(0);
    expect(res.dryRun).toBe(true);
    expect(res.summary.imported).toBe(1);
    expect(res.summary.failed).toBe(1);
  });

  test('skips duplicates when requested', async () => {
    const imported: any[] = [];
    const res = await runImportWizard(
      'name,amount,currency,billingCycle,nextBillingDate,externalId\nNetflix,15.99,USD,monthly,2026-07-01,netflix-1',
      { skipDuplicates: true },
      { exists: (id) => id === 'netflix-1', importRow: (r) => { imported.push(r); } },
    );
    expect(imported).toHaveLength(0);
    expect(res.summary.skipped).toBe(1);
  });

  test('imports valid rows', async () => {
    const imported: any[] = [];
    const res = await runImportWizard(
      'name,amount,currency,billingCycle,nextBillingDate,externalId\nNetflix,15.99,USD,monthly,2026-07-01,netflix-1',
      {},
      { exists: () => false, importRow: (r) => { imported.push(r); } },
    );
    expect(imported).toHaveLength(1);
    expect(res.summary.imported).toBe(1);
  });
});
