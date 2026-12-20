import type {
  TrialDurationCode,
  TrialFeatureAccess,
  TrialPaymentRequirement,
  TrialWindowPricingPolicy,
  TrialWindowTier,
} from '../../pricing/trial_window';

export type TrialWindowStatus = 'active' | 'converted' | 'expired' | 'cancelled' | 'grace';

export interface LegacyTrialWindowRecord {
  id: string;
  subscriptionId: string;
  planId: string;
  tier?: TrialWindowTier;
  duration?: TrialDurationCode | number;
  durationDays?: number;
  gracePeriodDays?: number;
  featureAccess?: TrialFeatureAccess;
  paymentRequirement?: TrialPaymentRequirement;
  autoConvertOnExpiry?: boolean;
  status: TrialWindowStatus;
  startDate: string;
  endDate?: string;
  graceEndDate?: string;
  schemaVersion?: number;
  appliedMigrations?: string[];
  metadata?: Record<string, string | number | boolean | null>;
}

export interface NormalizedTrialWindowRecord {
  id: string;
  subscriptionId: string;
  planId: string;
  tier: TrialWindowTier;
  durationDays: number;
  gracePeriodDays: number;
  featureAccess: TrialFeatureAccess;
  paymentRequirement: TrialPaymentRequirement;
  autoConvertOnExpiry: boolean;
  status: TrialWindowStatus;
  startDate: string;
  endDate: string;
  graceEndDate: string;
  schemaVersion: number;
  appliedMigrations: string[];
  metadata: Record<string, string | number | boolean | null>;
}

export type TrialMigrationDirection = 'up' | 'down';

export interface TrialWindowMigrationContext {
  dryRun: boolean;
  nowIso: string;
  policy: TrialWindowPricingPolicy;
}

export interface TrialWindowMigrationStep<
  TInput extends LegacyTrialWindowRecord = LegacyTrialWindowRecord,
  TOutput extends LegacyTrialWindowRecord = NormalizedTrialWindowRecord,
> {
  version: number;
  id: string;
  description: string;
  up(record: TInput, ctx: TrialWindowMigrationContext): TOutput;
  down?(record: TOutput, ctx: TrialWindowMigrationContext): TInput;
}

export type TrialMigrationRecordOutcome = 'applied' | 'skipped' | 'rolled_back' | 'failed';

export interface TrialWindowMigrationAuditEntry {
  version: number;
  migrationId: string;
  recordId: string;
  direction: TrialMigrationDirection;
  outcome: TrialMigrationRecordOutcome;
  dryRun: boolean;
  at: string;
  durationMs: number;
  errorMessage?: string;
}

export interface TrialWindowMigrationLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface TrialWindowMigrationMetrics {
  increment(name: string, value?: number, tags?: Record<string, string>): void;
  timing?(name: string, durationMs: number, tags?: Record<string, string>): void;
}

export interface TrialWindowMigrationTracer {
  onStepStart?(info: {
    version: number;
    migrationId: string;
    recordId: string;
    direction: TrialMigrationDirection;
  }): void;
  onStepComplete?(entry: TrialWindowMigrationAuditEntry): void;
}

export interface TrialWindowMigrationRunnerOptions {
  steps?: TrialWindowMigrationStep[];
  policy?: TrialWindowPricingPolicy;
  now?: () => Date;
  logger?: TrialWindowMigrationLogger;
  metrics?: TrialWindowMigrationMetrics;
  tracer?: TrialWindowMigrationTracer;
}

export interface TrialWindowMigrationRunOptions {
  targetVersion?: number;
  dryRun?: boolean;
  stopOnError?: boolean;
}

export interface TrialWindowMigrationErrorDetail {
  recordId: string;
  version: number;
  migrationId: string;
  message: string;
}

export interface TrialWindowMigrationRunResult<TRecord = NormalizedTrialWindowRecord> {
  direction: TrialMigrationDirection;
  dryRun: boolean;
  targetVersion: number;
  processedCount: number;
  appliedCount: number;
  skippedCount: number;
  failedCount: number;
  records: TRecord[];
  errors: TrialWindowMigrationErrorDetail[];
  audit: TrialWindowMigrationAuditEntry[];
}

export type TrialWindowMigrationErrorCode =
  | 'DUPLICATE_VERSION'
  | 'NON_MONOTONIC_VERSION'
  | 'INVALID_RECORD'
  | 'MIGRATION_FAILED'
  | 'ROLLBACK_UNSUPPORTED';

export class TrialWindowMigrationError extends Error {
  readonly code: TrialWindowMigrationErrorCode;

  constructor(code: TrialWindowMigrationErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'TrialWindowMigrationError';
  }
}
