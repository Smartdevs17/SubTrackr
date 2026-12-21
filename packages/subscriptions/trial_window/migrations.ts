import {
  computeTrialWindowBounds,
  planTrialWindowForTier,
  resolveDurationDays,
  type TrialWindowTier,
} from '../../pricing/trial_window';
import {
  TrialWindowMigrationError,
  type LegacyTrialWindowRecord,
  type NormalizedTrialWindowRecord,
  type TrialWindowMigrationContext,
  type TrialWindowMigrationStep,
} from './types';

function assertRecordIdentity(record: LegacyTrialWindowRecord): void {
  if (!record || typeof record !== 'object') {
    throw new TrialWindowMigrationError('INVALID_RECORD', 'record must be a non-null object');
  }
  for (const field of ['id', 'subscriptionId', 'planId', 'startDate'] as const) {
    if (typeof record[field] !== 'string' || record[field].trim().length === 0) {
      throw new TrialWindowMigrationError('INVALID_RECORD', `${field} must be a non-empty string`);
    }
  }
}

export function createDefaultTrialWindowMigrations(): TrialWindowMigrationStep[] {
  const step1: TrialWindowMigrationStep<LegacyTrialWindowRecord, LegacyTrialWindowRecord> = {
    version: 1,
    id: '2026_01_normalize_duration_and_bounds',
    description: 'Normalizes legacy duration codes into explicit durationDays and endDate bounds',
    up(record, ctx) {
      assertRecordIdentity(record);
      const tier: TrialWindowTier = record.tier ?? 'starter';
      const durationInput = record.durationDays ?? record.duration ?? 14;
      const durationDays = resolveDurationDays(durationInput);
      const spec = planTrialWindowForTier(
        record.planId,
        tier,
        {
          durationDays,
          gracePeriodDays: record.gracePeriodDays ?? 0,
          featureAccess: record.featureAccess ?? 'full',
          paymentRequirement: record.paymentRequirement ?? 'deferred',
          autoConvertOnExpiry: record.autoConvertOnExpiry ?? false,
          version: 1,
        },
        ctx.policy
      );
      const bounds = computeTrialWindowBounds(spec, record.startDate, ctx.policy);
      return {
        ...record,
        tier,
        durationDays: bounds.durationDays,
        startDate: bounds.startsAtIso,
        endDate: bounds.endsAtIso,
        schemaVersion: 1,
      };
    },
    down(record) {
      assertRecordIdentity(record);
      const next: LegacyTrialWindowRecord = { ...record, schemaVersion: 0 };
      delete next.endDate;
      return next;
    },
  };

  const step2: TrialWindowMigrationStep<LegacyTrialWindowRecord, LegacyTrialWindowRecord> = {
    version: 2,
    id: '2026_02_attach_grace_period_and_auto_convert',
    description: 'Applies tier-default grace window and computes graceEndDate',
    up(record, ctx) {
      assertRecordIdentity(record);
      const tier: TrialWindowTier = record.tier ?? 'starter';
      const defaults = planTrialWindowForTier(record.planId, tier, undefined, ctx.policy);
      const gracePeriodDays = record.gracePeriodDays ?? defaults.gracePeriodDays;
      const autoConvertOnExpiry = record.autoConvertOnExpiry ?? defaults.autoConvertOnExpiry;
      const spec = planTrialWindowForTier(
        record.planId,
        tier,
        {
          durationDays: record.durationDays ?? defaults.durationDays,
          gracePeriodDays,
          featureAccess: record.featureAccess ?? defaults.featureAccess,
          paymentRequirement: record.paymentRequirement ?? defaults.paymentRequirement,
          autoConvertOnExpiry,
          version: 2,
        },
        ctx.policy
      );
      const bounds = computeTrialWindowBounds(spec, record.startDate, ctx.policy);
      return {
        ...record,
        tier,
        durationDays: bounds.durationDays,
        gracePeriodDays: bounds.gracePeriodDays,
        autoConvertOnExpiry,
        endDate: bounds.endsAtIso,
        graceEndDate: bounds.graceEndsAtIso,
        schemaVersion: 2,
      };
    },
    down(record) {
      assertRecordIdentity(record);
      const next: LegacyTrialWindowRecord = { ...record, schemaVersion: 1 };
      delete next.graceEndDate;
      return next;
    },
  };

  const step3: TrialWindowMigrationStep<LegacyTrialWindowRecord, NormalizedTrialWindowRecord> = {
    version: 3,
    id: '2026_03_enforce_payment_and_grace_status',
    description: 'Enforces payment requirements and moves elapsed active trials into grace',
    up(record, ctx) {
      assertRecordIdentity(record);
      const tier: TrialWindowTier = record.tier ?? 'starter';
      const spec = planTrialWindowForTier(
        record.planId,
        tier,
        {
          durationDays: record.durationDays ?? 14,
          gracePeriodDays: record.gracePeriodDays ?? 0,
          featureAccess: record.featureAccess ?? 'full',
          paymentRequirement: record.paymentRequirement ?? 'deferred',
          autoConvertOnExpiry: record.autoConvertOnExpiry ?? false,
          version: 3,
        },
        ctx.policy
      );
      const bounds = computeTrialWindowBounds(spec, record.startDate, ctx.policy);
      const nowMs = Date.parse(ctx.nowIso);
      let nextStatus = record.status;
      if (record.status === 'active' && nowMs >= bounds.endsAtMs) {
        nextStatus =
          bounds.gracePeriodDays > 0 && nowMs < bounds.graceEndsAtMs ? 'grace' : 'expired';
      }

      return {
        id: record.id.trim(),
        subscriptionId: record.subscriptionId.trim(),
        planId: spec.planId,
        tier,
        durationDays: bounds.durationDays,
        gracePeriodDays: bounds.gracePeriodDays,
        featureAccess: spec.featureAccess,
        paymentRequirement: spec.paymentRequirement,
        autoConvertOnExpiry: spec.autoConvertOnExpiry,
        status: nextStatus,
        startDate: bounds.startsAtIso,
        endDate: bounds.endsAtIso,
        graceEndDate: bounds.graceEndsAtIso,
        schemaVersion: 3,
        appliedMigrations: [...(record.appliedMigrations ?? [])],
        metadata: { ...(record.metadata ?? {}) },
      };
    },
    down(record) {
      assertRecordIdentity(record);
      return {
        ...record,
        status: record.status === 'grace' ? 'active' : record.status,
        schemaVersion: 2,
      };
    },
  };

  return [
    step1 as unknown as TrialWindowMigrationStep,
    step2 as unknown as TrialWindowMigrationStep,
    step3,
  ];
}
