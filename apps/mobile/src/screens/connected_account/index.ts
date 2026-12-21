export const CONNECTED_ACCOUNT_PROVIDERS = ['quickbooks', 'freshbooks'] as const;
export type ConnectedAccountProvider = (typeof CONNECTED_ACCOUNT_PROVIDERS)[number];

export const CONNECTED_ACCOUNT_ACTIONS = ['connect', 'sync', 'disconnect'] as const;
export type ConnectedAccountAction = (typeof CONNECTED_ACCOUNT_ACTIONS)[number];

export interface ConnectedAccountJob {
  id: string;
  provider: ConnectedAccountProvider;
  action: ConnectedAccountAction;
  timeoutMs: number;
  retry: {
    maxAttempts: number;
    delayMs: number;
  };
}

export interface ConnectedAccountJobManifest {
  version: 1;
  jobs: readonly ConnectedAccountJob[];
}

/** The single source of truth for connected accounting provider jobs. */
export const CONNECTED_ACCOUNT_JOB_MANIFEST: ConnectedAccountJobManifest = {
  version: 1,
  jobs: [
    {
      id: 'quickbooks-connect',
      provider: 'quickbooks',
      action: 'connect',
      timeoutMs: 30_000,
      retry: { maxAttempts: 3, delayMs: 1_000 },
    },
    {
      id: 'quickbooks-sync',
      provider: 'quickbooks',
      action: 'sync',
      timeoutMs: 120_000,
      retry: { maxAttempts: 5, delayMs: 5_000 },
    },
    {
      id: 'quickbooks-disconnect',
      provider: 'quickbooks',
      action: 'disconnect',
      timeoutMs: 30_000,
      retry: { maxAttempts: 1, delayMs: 0 },
    },
    {
      id: 'freshbooks-connect',
      provider: 'freshbooks',
      action: 'connect',
      timeoutMs: 30_000,
      retry: { maxAttempts: 3, delayMs: 1_000 },
    },
    {
      id: 'freshbooks-sync',
      provider: 'freshbooks',
      action: 'sync',
      timeoutMs: 120_000,
      retry: { maxAttempts: 5, delayMs: 5_000 },
    },
    {
      id: 'freshbooks-disconnect',
      provider: 'freshbooks',
      action: 'disconnect',
      timeoutMs: 30_000,
      retry: { maxAttempts: 1, delayMs: 0 },
    },
  ],
};

export function listConnectedAccountJobs(
  provider?: ConnectedAccountProvider
): readonly ConnectedAccountJob[] {
  return provider
    ? CONNECTED_ACCOUNT_JOB_MANIFEST.jobs.filter((job) => job.provider === provider)
    : CONNECTED_ACCOUNT_JOB_MANIFEST.jobs;
}

/** Returns actionable validation errors so both the screen and CLI can report them. */
export function validateConnectedAccountManifest(manifest: ConnectedAccountJobManifest): string[] {
  const errors: string[] = [];
  if (manifest.version !== 1) errors.push('Manifest version must be 1.');
  if (!Array.isArray(manifest.jobs) || manifest.jobs.length === 0) {
    return [...errors, 'Manifest must contain at least one job.'];
  }

  const ids = new Set<string>();
  const coverage = new Set<string>();
  for (const [index, job] of manifest.jobs.entries()) {
    const label = `Job at index ${index}`;
    if (!job.id.trim()) errors.push(`${label} must have an id.`);
    if (ids.has(job.id)) errors.push(`Duplicate job id: ${job.id}.`);
    ids.add(job.id);

    if (!CONNECTED_ACCOUNT_PROVIDERS.includes(job.provider)) {
      errors.push(`${label} has an unsupported provider.`);
    }
    if (!CONNECTED_ACCOUNT_ACTIONS.includes(job.action)) {
      errors.push(`${label} has an unsupported action.`);
    }
    if (!Number.isInteger(job.timeoutMs) || job.timeoutMs <= 0) {
      errors.push(`${label} timeoutMs must be a positive integer.`);
    }
    if (!Number.isInteger(job.retry.maxAttempts) || job.retry.maxAttempts < 1) {
      errors.push(`${label} retry.maxAttempts must be a positive integer.`);
    }
    if (!Number.isInteger(job.retry.delayMs) || job.retry.delayMs < 0) {
      errors.push(`${label} retry.delayMs must be a non-negative integer.`);
    }
    coverage.add(`${job.provider}:${job.action}`);
  }

  for (const provider of CONNECTED_ACCOUNT_PROVIDERS) {
    for (const action of CONNECTED_ACCOUNT_ACTIONS) {
      if (!coverage.has(`${provider}:${action}`)) {
        errors.push(`Missing ${action} job for ${provider}.`);
      }
    }
  }
  return errors;
}
