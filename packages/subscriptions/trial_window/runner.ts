import { DEFAULT_TRIAL_WINDOW_PRICING_POLICY } from '../../pricing/trial_window';
import { createDefaultTrialWindowMigrations } from './migrations';
import {
  TrialWindowMigrationError,
  type LegacyTrialWindowRecord,
  type NormalizedTrialWindowRecord,
  type TrialWindowMigrationAuditEntry,
  type TrialWindowMigrationContext,
  type TrialWindowMigrationErrorDetail,
  type TrialWindowMigrationRunOptions,
  type TrialWindowMigrationRunResult,
  type TrialWindowMigrationRunnerOptions,
  type TrialWindowMigrationStep,
} from './types';

function validateSteps(steps: TrialWindowMigrationStep[]): TrialWindowMigrationStep[] {
  const seenVersions = new Set<number>();
  const seenIds = new Set<string>();
  const ordered: TrialWindowMigrationStep[] = [];
  let prevVersion = 0;

  for (const step of steps) {
    if (!Number.isInteger(step.version) || step.version < 1) {
      throw new TrialWindowMigrationError(
        'NON_MONOTONIC_VERSION',
        `Migration ${step.id} must use a positive integer version`
      );
    }
    if (seenVersions.has(step.version)) {
      throw new TrialWindowMigrationError(
        'DUPLICATE_VERSION',
        `Duplicate migration version: ${step.version}`
      );
    }
    if (seenIds.has(step.id)) {
      throw new TrialWindowMigrationError(
        'DUPLICATE_VERSION',
        `Duplicate migration id: ${step.id}`
      );
    }
    if (step.version <= prevVersion) {
      throw new TrialWindowMigrationError(
        'NON_MONOTONIC_VERSION',
        `Migration ${step.id} (${step.version}) must be strictly greater than ${prevVersion}`
      );
    }
    seenVersions.add(step.version);
    seenIds.add(step.id);
    prevVersion = step.version;
    ordered.push(step);
  }

  return ordered;
}

function cloneRecord<T extends LegacyTrialWindowRecord>(record: T): T {
  return {
    ...record,
    appliedMigrations: record.appliedMigrations ? [...record.appliedMigrations] : [],
    metadata: record.metadata ? { ...record.metadata } : {},
  };
}

export class TrialWindowMigrationRunner {
  private readonly steps: TrialWindowMigrationStep[];
  private readonly policy;
  private readonly now: () => Date;
  private readonly logger;
  private readonly metrics;
  private readonly tracer;
  private readonly history: TrialWindowMigrationAuditEntry[] = [];

  constructor(options: TrialWindowMigrationRunnerOptions = {}) {
    const rawSteps = options.steps ?? createDefaultTrialWindowMigrations();
    this.steps = validateSteps(rawSteps);
    this.policy = options.policy ?? DEFAULT_TRIAL_WINDOW_PRICING_POLICY;
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger;
    this.metrics = options.metrics;
    this.tracer = options.tracer;
  }

  getSteps(): ReadonlyArray<TrialWindowMigrationStep> {
    return this.steps;
  }

  getLatestVersion(): number {
    return this.steps.length === 0 ? 0 : this.steps[this.steps.length - 1].version;
  }

  getHistory(): ReadonlyArray<TrialWindowMigrationAuditEntry> {
    return [...this.history];
  }

  private recordAudit(entry: TrialWindowMigrationAuditEntry): void {
    this.history.push(entry);
    this.tracer?.onStepComplete?.(entry);
    this.metrics?.increment('trial_window.migration.step_total', 1, {
      direction: entry.direction,
      outcome: entry.outcome,
      migrationId: entry.migrationId,
    });
    if (this.metrics?.timing) {
      this.metrics.timing('trial_window.migration.duration_ms', entry.durationMs, {
        direction: entry.direction,
        migrationId: entry.migrationId,
      });
    }
  }

  up(
    records: ReadonlyArray<LegacyTrialWindowRecord>,
    options: TrialWindowMigrationRunOptions = {}
  ): TrialWindowMigrationRunResult<NormalizedTrialWindowRecord> {
    const dryRun = options.dryRun ?? false;
    const stopOnError = options.stopOnError ?? true;
    const targetVersion = options.targetVersion ?? this.getLatestVersion();
    const ctx: TrialWindowMigrationContext = {
      dryRun,
      nowIso: this.now().toISOString(),
      policy: this.policy,
    };

    const output: NormalizedTrialWindowRecord[] = [];
    const errors: TrialWindowMigrationErrorDetail[] = [];
    const audit: TrialWindowMigrationAuditEntry[] = [];
    let appliedCount = 0;
    let skippedCount = 0;
    let failedCount = 0;

    for (const source of records) {
      let current = cloneRecord(source);
      let currentVersion = current.schemaVersion ?? 0;

      for (const step of this.steps) {
        if (step.version > targetVersion) {
          continue;
        }
        const startMs = Date.now();
        const appliedList = current.appliedMigrations ?? [];
        if (currentVersion >= step.version || appliedList.includes(step.id)) {
          skippedCount += 1;
          const entry: TrialWindowMigrationAuditEntry = {
            version: step.version,
            migrationId: step.id,
            recordId: current.id || 'unknown',
            direction: 'up',
            outcome: 'skipped',
            dryRun,
            at: ctx.nowIso,
            durationMs: Date.now() - startMs,
          };
          audit.push(entry);
          this.recordAudit(entry);
          continue;
        }

        this.tracer?.onStepStart?.({
          version: step.version,
          migrationId: step.id,
          recordId: current.id || 'unknown',
          direction: 'up',
        });

        try {
          const next = step.up(current, ctx);
          const nextApplied = new Set([...(current.appliedMigrations ?? []), step.id]);
          current = {
            ...next,
            schemaVersion: step.version,
            appliedMigrations: [...nextApplied],
          };
          currentVersion = step.version;
          appliedCount += 1;

          const entry: TrialWindowMigrationAuditEntry = {
            version: step.version,
            migrationId: step.id,
            recordId: current.id,
            direction: 'up',
            outcome: 'applied',
            dryRun,
            at: ctx.nowIso,
            durationMs: Date.now() - startMs,
          };
          audit.push(entry);
          this.recordAudit(entry);
          this.logger?.info('trial_window.migration.applied', {
            recordId: current.id,
            version: step.version,
            migrationId: step.id,
            dryRun,
          });
        } catch (err) {
          failedCount += 1;
          const message = err instanceof Error ? err.message : String(err);
          const entry: TrialWindowMigrationAuditEntry = {
            version: step.version,
            migrationId: step.id,
            recordId: current.id || 'unknown',
            direction: 'up',
            outcome: 'failed',
            dryRun,
            at: ctx.nowIso,
            durationMs: Date.now() - startMs,
            errorMessage: message,
          };
          audit.push(entry);
          this.recordAudit(entry);
          errors.push({
            recordId: current.id || 'unknown',
            version: step.version,
            migrationId: step.id,
            message,
          });
          this.logger?.error('trial_window.migration.failed', {
            recordId: current.id,
            version: step.version,
            migrationId: step.id,
            error: message,
          });
          if (stopOnError) {
            throw err instanceof TrialWindowMigrationError
              ? err
              : new TrialWindowMigrationError(
                  'MIGRATION_FAILED',
                  `Migration ${step.id} failed for ${current.id}: ${message}`
                );
          }
          break;
        }
      }

      output.push(current as NormalizedTrialWindowRecord);
    }

    return {
      direction: 'up',
      dryRun,
      targetVersion,
      processedCount: records.length,
      appliedCount,
      skippedCount,
      failedCount,
      records: output,
      errors,
      audit,
    };
  }

  down(
    records: ReadonlyArray<LegacyTrialWindowRecord>,
    options: TrialWindowMigrationRunOptions = {}
  ): TrialWindowMigrationRunResult<LegacyTrialWindowRecord> {
    const dryRun = options.dryRun ?? false;
    const stopOnError = options.stopOnError ?? true;
    const targetVersion = options.targetVersion ?? 0;
    const ctx: TrialWindowMigrationContext = {
      dryRun,
      nowIso: this.now().toISOString(),
      policy: this.policy,
    };

    const output: LegacyTrialWindowRecord[] = [];
    const errors: TrialWindowMigrationErrorDetail[] = [];
    const audit: TrialWindowMigrationAuditEntry[] = [];
    let appliedCount = 0;
    let skippedCount = 0;
    let failedCount = 0;

    const reversedSteps = [...this.steps].reverse();

    for (const source of records) {
      let current = cloneRecord(source);
      let currentVersion = current.schemaVersion ?? this.getLatestVersion();

      for (const step of reversedSteps) {
        if (currentVersion < step.version || step.version <= targetVersion) {
          continue;
        }
        const startMs = Date.now();
        if (!step.down) {
          const message = `Migration ${step.id} (v${step.version}) does not define down()`;
          failedCount += 1;
          const entry: TrialWindowMigrationAuditEntry = {
            version: step.version,
            migrationId: step.id,
            recordId: current.id || 'unknown',
            direction: 'down',
            outcome: 'failed',
            dryRun,
            at: ctx.nowIso,
            durationMs: Date.now() - startMs,
            errorMessage: message,
          };
          audit.push(entry);
          this.recordAudit(entry);
          errors.push({
            recordId: current.id || 'unknown',
            version: step.version,
            migrationId: step.id,
            message,
          });
          if (stopOnError) {
            throw new TrialWindowMigrationError('ROLLBACK_UNSUPPORTED', message);
          }
          break;
        }

        this.tracer?.onStepStart?.({
          version: step.version,
          migrationId: step.id,
          recordId: current.id || 'unknown',
          direction: 'down',
        });

        try {
          const reverted = step.down(current as NormalizedTrialWindowRecord, ctx);
          const remaining = (current.appliedMigrations ?? []).filter((id) => id !== step.id);
          current = {
            ...reverted,
            appliedMigrations: remaining,
          };
          currentVersion = reverted.schemaVersion ?? step.version - 1;
          appliedCount += 1;

          const entry: TrialWindowMigrationAuditEntry = {
            version: step.version,
            migrationId: step.id,
            recordId: current.id,
            direction: 'down',
            outcome: 'rolled_back',
            dryRun,
            at: ctx.nowIso,
            durationMs: Date.now() - startMs,
          };
          audit.push(entry);
          this.recordAudit(entry);
        } catch (err) {
          failedCount += 1;
          const message = err instanceof Error ? err.message : String(err);
          const entry: TrialWindowMigrationAuditEntry = {
            version: step.version,
            migrationId: step.id,
            recordId: current.id || 'unknown',
            direction: 'down',
            outcome: 'failed',
            dryRun,
            at: ctx.nowIso,
            durationMs: Date.now() - startMs,
            errorMessage: message,
          };
          audit.push(entry);
          this.recordAudit(entry);
          errors.push({
            recordId: current.id || 'unknown',
            version: step.version,
            migrationId: step.id,
            message,
          });
          if (stopOnError) {
            throw err instanceof TrialWindowMigrationError
              ? err
              : new TrialWindowMigrationError(
                  'MIGRATION_FAILED',
                  `Rollback ${step.id} failed for ${current.id}: ${message}`
                );
          }
          break;
        }
      }

      if (currentVersion === targetVersion) {
        skippedCount += 0;
      }
      output.push(current);
    }

    return {
      direction: 'down',
      dryRun,
      targetVersion,
      processedCount: records.length,
      appliedCount,
      skippedCount,
      failedCount,
      records: output,
      errors,
      audit,
    };
  }
}

export function createTrialWindowMigrationRunner(
  options: TrialWindowMigrationRunnerOptions = {}
): TrialWindowMigrationRunner {
  return new TrialWindowMigrationRunner(options);
}
