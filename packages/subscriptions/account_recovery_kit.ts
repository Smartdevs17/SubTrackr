/**
 * Subscription-side account recovery kit (issue #2450).
 *
 * The job manifest lives in `apps/web/components/account_recovery_kit/index.ts`.
 * This adapter only validates it and turns a recovery request into a typed job
 * plan; it never declares a second channel, step, timeout or retry policy.
 */
import {
  ACCOUNT_RECOVERY_CHANNELS,
  ACCOUNT_RECOVERY_JOB_MANIFEST,
  ACCOUNT_RECOVERY_STEPS,
  AccountRecoveryManifestError,
  assertValidAccountRecoveryManifest,
  findAccountRecoveryJob,
  validateAccountRecoveryManifest,
  type AccountRecoveryChannel,
  type AccountRecoveryJobManifest,
  type AccountRecoveryStep,
} from '../../apps/web/components/account_recovery_kit/index';

export * from '../../apps/web/components/account_recovery_kit/index';

export const ACCOUNT_RECOVERY_PLAN_SCHEMA_VERSION = 1 as const;
export type AccountRecoveryPlanSchemaVersion = typeof ACCOUNT_RECOVERY_PLAN_SCHEMA_VERSION;

export interface AccountRecoveryPlanRequest {
  readonly requestId: string;
  readonly userId: string;
  readonly channel: AccountRecoveryChannel;
  readonly step: AccountRecoveryStep;
  /** Explicit clock snapshot; otherwise `options.now` supplies it. */
  readonly requestedAt?: string;
}

export interface AccountRecoveryJobPlan {
  readonly requestId: string;
  readonly userId: string;
  readonly jobId: string;
  readonly channel: AccountRecoveryChannel;
  readonly step: AccountRecoveryStep;
  readonly timeoutMs: number;
  readonly retry: { readonly maxAttempts: number; readonly delayMs: number };
  readonly scheduledAt: string;
  readonly schemaVersion: AccountRecoveryPlanSchemaVersion;
}

export type AccountRecoveryPlanErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_MANIFEST'
  | 'UNSUPPORTED_CHANNEL'
  | 'UNSUPPORTED_STEP'
  | 'JOB_NOT_FOUND';

export class AccountRecoveryPlanError extends Error {
  readonly code: AccountRecoveryPlanErrorCode;

  constructor(code: AccountRecoveryPlanErrorCode, message: string) {
    super(message);
    this.name = 'AccountRecoveryPlanError';
    this.code = code;
  }
}

export interface AccountRecoveryPlanLogEntry {
  readonly level: 'info' | 'error';
  readonly event: 'account_recovery.plan.created' | 'account_recovery.plan.rejected';
  readonly requestId: string;
  readonly details?: Record<string, unknown>;
}

export interface AccountRecoveryPlanMetric {
  readonly name: 'account_recovery.plans' | 'account_recovery.rejections';
  readonly value: number;
  readonly tags: Readonly<Record<string, string>>;
}

export interface AccountRecoveryPlanTrace {
  readonly event: 'account_recovery.plan.created' | 'account_recovery.plan.rejected';
  readonly requestId: string;
  readonly at: string;
  readonly jobId?: string;
  readonly reason?: string;
}

export interface AccountRecoveryPlanObservability {
  log?(entry: AccountRecoveryPlanLogEntry): void;
  metric?(entry: AccountRecoveryPlanMetric): void;
  trace?(entry: AccountRecoveryPlanTrace): void;
}

export interface AccountRecoveryPlanOptions {
  readonly now?: () => Date | string | number;
  readonly manifest?: AccountRecoveryJobManifest;
  readonly observability?: AccountRecoveryPlanObservability;
}

function reject(
  error: AccountRecoveryPlanError,
  requestId: string,
  at: string,
  observability: AccountRecoveryPlanObservability
): never {
  observability.log?.({
    level: 'error',
    event: 'account_recovery.plan.rejected',
    requestId,
    details: { code: error.code },
  });
  observability.metric?.({
    name: 'account_recovery.rejections',
    value: 1,
    tags: { code: error.code },
  });
  observability.trace?.({
    event: 'account_recovery.plan.rejected',
    requestId,
    at,
    reason: error.code,
  });
  throw error;
}

function parseAt(value: Date | string | number): string {
  const date =
    value instanceof Date
      ? new Date(value.getTime())
      : new Date(typeof value === 'number' ? value : String(value));
  if (Number.isNaN(date.getTime()))
    throw new AccountRecoveryPlanError('INVALID_INPUT', 'requestedAt must be a valid date');
  return date.toISOString();
}

/**
 * Build one deterministic job plan from the canonical manifest.
 * `requestedAt` (or `options.now`) is the only timestamp source.
 */
export function createAccountRecoveryPlan(
  request: AccountRecoveryPlanRequest,
  options: AccountRecoveryPlanOptions = {}
): AccountRecoveryJobPlan {
  const requestId = request?.requestId ?? 'unknown';
  const manifest = options.manifest ?? ACCOUNT_RECOVERY_JOB_MANIFEST;
  const observability = options.observability ?? {};

  let at: string;
  try {
    at = parseAt(request?.requestedAt ?? (options.now ? options.now() : new Date()));
  } catch (error) {
    const planError =
      error instanceof AccountRecoveryPlanError
        ? error
        : new AccountRecoveryPlanError(
            'INVALID_INPUT',
            error instanceof Error ? error.message : String(error)
          );
    return reject(planError, requestId, 'unknown', observability);
  }

  try {
    if (typeof request?.userId !== 'string' || request.userId.trim() === '') {
      throw new AccountRecoveryPlanError('INVALID_INPUT', 'userId must be a non-empty string');
    }
    if (!ACCOUNT_RECOVERY_CHANNELS.includes(request.channel)) {
      throw new AccountRecoveryPlanError(
        'UNSUPPORTED_CHANNEL',
        `unsupported recovery channel: ${String(request.channel)}`
      );
    }
    if (!ACCOUNT_RECOVERY_STEPS.includes(request.step)) {
      throw new AccountRecoveryPlanError(
        'UNSUPPORTED_STEP',
        `unsupported recovery step: ${String(request.step)}`
      );
    }

    const manifestErrors = validateAccountRecoveryManifest(manifest);
    if (manifestErrors.length > 0) {
      throw new AccountRecoveryPlanError('INVALID_MANIFEST', manifestErrors.join(' '));
    }

    const job = findAccountRecoveryJob(request.channel, request.step, manifest);
    if (!job) {
      throw new AccountRecoveryPlanError(
        'JOB_NOT_FOUND',
        `no recovery job for ${request.channel}:${request.step}`
      );
    }

    const plan: AccountRecoveryJobPlan = {
      requestId,
      userId: request.userId,
      jobId: job.id,
      channel: job.channel,
      step: job.step,
      timeoutMs: job.timeoutMs,
      retry: { maxAttempts: job.retry.maxAttempts, delayMs: job.retry.delayMs },
      scheduledAt: at,
      schemaVersion: ACCOUNT_RECOVERY_PLAN_SCHEMA_VERSION,
    };

    observability.log?.({
      level: 'info',
      event: 'account_recovery.plan.created',
      requestId,
      details: { jobId: job.id, channel: job.channel, step: job.step },
    });
    observability.metric?.({
      name: 'account_recovery.plans',
      value: 1,
      tags: { channel: job.channel, step: job.step },
    });
    observability.trace?.({
      event: 'account_recovery.plan.created',
      requestId,
      at,
      jobId: job.id,
    });
    return plan;
  } catch (error) {
    if (error instanceof AccountRecoveryPlanError)
      return reject(error, requestId, at, observability);
    if (error instanceof AccountRecoveryManifestError) {
      return reject(
        new AccountRecoveryPlanError('INVALID_MANIFEST', error.message),
        requestId,
        at,
        observability
      );
    }
    return reject(
      new AccountRecoveryPlanError(
        'INVALID_INPUT',
        error instanceof Error ? error.message : String(error)
      ),
      requestId,
      at,
      observability
    );
  }
}

/** Assert the shared manifest without duplicating any of its rules. */
export function assertRecoveryKitManifest(
  manifest: AccountRecoveryJobManifest = ACCOUNT_RECOVERY_JOB_MANIFEST
): void {
  assertValidAccountRecoveryManifest(manifest);
}
