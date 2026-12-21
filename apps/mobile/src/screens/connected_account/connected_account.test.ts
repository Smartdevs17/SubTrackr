import {
  CONNECTED_ACCOUNT_JOB_MANIFEST,
  listConnectedAccountJobs,
  validateConnectedAccountManifest,
} from './index';

describe('connected account job manifest', () => {
  it('defines connect, sync, and disconnect jobs for each supported provider', () => {
    expect(validateConnectedAccountManifest(CONNECTED_ACCOUNT_JOB_MANIFEST)).toEqual([]);
    expect(listConnectedAccountJobs('quickbooks').map((job) => job.action)).toEqual([
      'connect',
      'sync',
      'disconnect',
    ]);
    expect(listConnectedAccountJobs('freshbooks')).toHaveLength(3);
  });

  it('returns all jobs when no provider filter is given', () => {
    expect(listConnectedAccountJobs()).toHaveLength(6);
  });

  it('reports duplicate IDs, missing actions, and unsafe retry settings', () => {
    const invalid = {
      version: 1 as const,
      jobs: [
        ...CONNECTED_ACCOUNT_JOB_MANIFEST.jobs.slice(0, 2),
        {
          ...CONNECTED_ACCOUNT_JOB_MANIFEST.jobs[2],
          id: CONNECTED_ACCOUNT_JOB_MANIFEST.jobs[0].id,
          timeoutMs: 0,
          retry: { maxAttempts: 0, delayMs: -1 },
        },
      ],
    };
    const errors = validateConnectedAccountManifest(invalid);

    expect(errors).toContain('Duplicate job id: quickbooks-connect.');
    expect(errors).toContain('Job at index 2 timeoutMs must be a positive integer.');
    expect(errors).toContain('Job at index 2 retry.maxAttempts must be a positive integer.');
    expect(errors).toContain('Job at index 2 retry.delayMs must be a non-negative integer.');
    expect(errors).toContain('Missing disconnect job for freshbooks.');
  });
});
