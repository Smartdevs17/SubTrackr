import {
  ACCOUNT_RECOVERY_CHANNELS,
  ACCOUNT_RECOVERY_JOB_MANIFEST,
  ACCOUNT_RECOVERY_MANIFEST_VERSION,
  ACCOUNT_RECOVERY_STEPS,
  AccountRecoveryManifestError,
  assertValidAccountRecoveryManifest,
  findAccountRecoveryJob,
  listAccountRecoveryJobs,
  validateAccountRecoveryManifest,
  type AccountRecoveryJobManifest,
} from '../index';

describe('account recovery kit manifest', () => {
  it('defines one complete, versioned job catalogue', () => {
    expect(ACCOUNT_RECOVERY_MANIFEST_VERSION).toBe(1);
    expect(ACCOUNT_RECOVERY_CHANNELS).toEqual(['email', 'sms', 'backup_code', 'support']);
    expect(ACCOUNT_RECOVERY_STEPS).toEqual(['initiate', 'complete']);
    expect(validateAccountRecoveryManifest(ACCOUNT_RECOVERY_JOB_MANIFEST)).toEqual([]);
    expect(ACCOUNT_RECOVERY_JOB_MANIFEST.jobs).toHaveLength(8);
    expect(assertValidAccountRecoveryManifest).not.toThrow();
  });

  it('lists and finds jobs from the same manifest', () => {
    const sms = listAccountRecoveryJobs('sms');
    expect(sms.map((job) => job.step)).toEqual(['initiate', 'complete']);
    expect(listAccountRecoveryJobs('sms', 'complete')).toHaveLength(1);
    expect(findAccountRecoveryJob('email', 'initiate')).toMatchObject({
      id: 'email-initiate',
      timeoutMs: 15_000,
      retry: { maxAttempts: 3, delayMs: 1_000 },
    });
    expect(findAccountRecoveryJob('email', 'initiate', { version: 1, jobs: [] })).toBeUndefined();
  });

  it('reports duplicate IDs, coverage gaps and invalid policies', () => {
    const jobs = [...ACCOUNT_RECOVERY_JOB_MANIFEST.jobs];
    const duplicate: AccountRecoveryJobManifest = { version: 1, jobs: [jobs[0]!, jobs[0]!] };
    expect(validateAccountRecoveryManifest(duplicate)).toContain(
      `Duplicate job id: ${jobs[0]!.id}.`
    );
    expect(validateAccountRecoveryManifest({ version: 1, jobs: [] })).toContain(
      'Manifest must contain at least one job.'
    );
    expect(validateAccountRecoveryManifest({ version: 2 as any, jobs })).toContain(
      'Manifest version must be 1.'
    );

    const incomplete: AccountRecoveryJobManifest = { version: 1, jobs: jobs.slice(0, -1) };
    expect(validateAccountRecoveryManifest(incomplete)).toContain(
      'Missing complete job for support.'
    );

    const malformed: AccountRecoveryJobManifest = {
      version: 1,
      jobs: [{ ...jobs[0]!, timeoutMs: 0, retry: { maxAttempts: 0, delayMs: -1 } }],
    };
    const errors = validateAccountRecoveryManifest(malformed);
    expect(errors).toContain('Job at index 0 timeoutMs must be a positive integer.');
    expect(errors).toContain('Job at index 0 retry.maxAttempts must be a positive integer.');
    expect(errors).toContain('Job at index 0 retry.delayMs must be a non-negative integer.');
  });

  it('rejects an invalid manifest with a typed error', () => {
    expect(() => assertValidAccountRecoveryManifest({ version: 1, jobs: [] })).toThrow(
      AccountRecoveryManifestError
    );
  });
});
