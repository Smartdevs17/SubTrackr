/**
 * Account recovery kit job manifest (issue #2450).
 *
 * This directory owns the one canonical manifest of recovery jobs. The
 * subscription adapter imports it instead of defining its own channels,
 * steps, timeouts or retry policy. No runtime I/O happens here.
 */

export const ACCOUNT_RECOVERY_MANIFEST_VERSION = 1 as const;
export type AccountRecoveryManifestVersion = typeof ACCOUNT_RECOVERY_MANIFEST_VERSION;

export const ACCOUNT_RECOVERY_CHANNELS = ['email', 'sms', 'backup_code', 'support'] as const;
export type AccountRecoveryChannel = (typeof ACCOUNT_RECOVERY_CHANNELS)[number];

export const ACCOUNT_RECOVERY_STEPS = ['initiate', 'complete'] as const;
export type AccountRecoveryStep = (typeof ACCOUNT_RECOVERY_STEPS)[number];

export interface AccountRecoveryRetryPolicy {
  readonly maxAttempts: number;
  readonly delayMs: number;
}

export interface AccountRecoveryJob {
  readonly id: string;
  readonly channel: AccountRecoveryChannel;
  readonly step: AccountRecoveryStep;
  readonly timeoutMs: number;
  readonly retry: AccountRecoveryRetryPolicy;
}

export interface AccountRecoveryJobManifest {
  readonly version: AccountRecoveryManifestVersion;
  readonly jobs: readonly AccountRecoveryJob[];
}

export type AccountRecoveryManifestErrorCode =
  | 'INVALID_MANIFEST'
  | 'INVALID_VERSION'
  | 'DUPLICATE_JOB'
  | 'UNSUPPORTED_CHANNEL'
  | 'UNSUPPORTED_STEP'
  | 'INVALID_TIMEOUT'
  | 'INVALID_RETRY'
  | 'MISSING_JOB';

export class AccountRecoveryManifestError extends Error {
  readonly code: AccountRecoveryManifestErrorCode;

  constructor(code: AccountRecoveryManifestErrorCode, message: string) {
    super(message);
    this.name = 'AccountRecoveryManifestError';
    this.code = code;
  }
}

/** The single source of truth for recovery jobs and their policies. */
export const ACCOUNT_RECOVERY_JOB_MANIFEST: AccountRecoveryJobManifest = Object.freeze({
  version: ACCOUNT_RECOVERY_MANIFEST_VERSION,
  jobs: Object.freeze([
    {
      id: 'email-initiate',
      channel: 'email',
      step: 'initiate',
      timeoutMs: 15_000,
      retry: { maxAttempts: 3, delayMs: 1_000 },
    },
    {
      id: 'email-complete',
      channel: 'email',
      step: 'complete',
      timeoutMs: 15_000,
      retry: { maxAttempts: 3, delayMs: 1_000 },
    },
    {
      id: 'sms-initiate',
      channel: 'sms',
      step: 'initiate',
      timeoutMs: 20_000,
      retry: { maxAttempts: 3, delayMs: 2_000 },
    },
    {
      id: 'sms-complete',
      channel: 'sms',
      step: 'complete',
      timeoutMs: 20_000,
      retry: { maxAttempts: 3, delayMs: 2_000 },
    },
    {
      id: 'backup_code-initiate',
      channel: 'backup_code',
      step: 'initiate',
      timeoutMs: 10_000,
      retry: { maxAttempts: 2, delayMs: 0 },
    },
    {
      id: 'backup_code-complete',
      channel: 'backup_code',
      step: 'complete',
      timeoutMs: 10_000,
      retry: { maxAttempts: 2, delayMs: 0 },
    },
    {
      id: 'support-initiate',
      channel: 'support',
      step: 'initiate',
      timeoutMs: 120_000,
      retry: { maxAttempts: 5, delayMs: 5_000 },
    },
    {
      id: 'support-complete',
      channel: 'support',
      step: 'complete',
      timeoutMs: 120_000,
      retry: { maxAttempts: 5, delayMs: 5_000 },
    },
  ]) as readonly AccountRecoveryJob[],
});

export function listAccountRecoveryJobs(
  channel?: AccountRecoveryChannel,
  step?: AccountRecoveryStep,
  manifest: AccountRecoveryJobManifest = ACCOUNT_RECOVERY_JOB_MANIFEST
): readonly AccountRecoveryJob[] {
  return manifest.jobs.filter(
    (job) =>
      (channel === undefined || job.channel === channel) &&
      (step === undefined || job.step === step)
  );
}

export function findAccountRecoveryJob(
  channel: AccountRecoveryChannel,
  step: AccountRecoveryStep,
  manifest: AccountRecoveryJobManifest = ACCOUNT_RECOVERY_JOB_MANIFEST
): AccountRecoveryJob | undefined {
  return listAccountRecoveryJobs(channel, step, manifest)[0];
}

/** Actionable validation errors, shared by the adapter and any check command. */
export function validateAccountRecoveryManifest(manifest: AccountRecoveryJobManifest): string[] {
  const errors: string[] = [];
  if (!manifest || typeof manifest !== 'object') return ['Manifest is required.'];
  if (manifest.version !== ACCOUNT_RECOVERY_MANIFEST_VERSION) {
    errors.push(`Manifest version must be ${ACCOUNT_RECOVERY_MANIFEST_VERSION}.`);
  }
  if (!Array.isArray(manifest.jobs) || manifest.jobs.length === 0) {
    return [...errors, 'Manifest must contain at least one job.'];
  }

  const ids = new Set<string>();
  const coverage = new Set<string>();
  for (const [index, job] of manifest.jobs.entries()) {
    const label = `Job at index ${index}`;
    if (typeof job.id !== 'string' || job.id.trim() === '')
      errors.push(`${label} must have an id.`);
    else if (ids.has(job.id)) errors.push(`Duplicate job id: ${job.id}.`);
    else ids.add(job.id);

    if (!ACCOUNT_RECOVERY_CHANNELS.includes(job.channel)) {
      errors.push(`${label} has an unsupported channel.`);
    }
    if (!ACCOUNT_RECOVERY_STEPS.includes(job.step)) {
      errors.push(`${label} has an unsupported step.`);
    }
    if (!Number.isInteger(job.timeoutMs) || job.timeoutMs <= 0) {
      errors.push(`${label} timeoutMs must be a positive integer.`);
    }
    if (!Number.isInteger(job.retry?.maxAttempts) || job.retry.maxAttempts < 1) {
      errors.push(`${label} retry.maxAttempts must be a positive integer.`);
    }
    if (!Number.isInteger(job.retry?.delayMs) || job.retry.delayMs < 0) {
      errors.push(`${label} retry.delayMs must be a non-negative integer.`);
    }
    coverage.add(`${job.channel}:${job.step}`);
  }

  for (const channel of ACCOUNT_RECOVERY_CHANNELS) {
    for (const step of ACCOUNT_RECOVERY_STEPS) {
      if (!coverage.has(`${channel}:${step}`)) {
        errors.push(`Missing ${step} job for ${channel}.`);
      }
    }
  }
  return errors;
}

export function assertValidAccountRecoveryManifest(
  manifest: AccountRecoveryJobManifest = ACCOUNT_RECOVERY_JOB_MANIFEST
): void {
  const errors = validateAccountRecoveryManifest(manifest);
  if (errors.length > 0) {
    throw new AccountRecoveryManifestError('INVALID_MANIFEST', errors.join(' '));
  }
}
