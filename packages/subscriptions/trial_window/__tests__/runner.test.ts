import {
  createTrialWindowMigrationRunner,
  TrialWindowMigrationError,
  type LegacyTrialWindowRecord,
  type TrialWindowMigrationStep,
} from '../index';

describe('TrialWindowMigrationRunner', () => {
  const now = () => new Date('2026-02-10T00:00:00.000Z');

  it('migrates legacy trial records across v1..v3 and emits observability hooks', () => {
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const metrics = { increment: jest.fn(), timing: jest.fn() };
    const tracer = { onStepStart: jest.fn(), onStepComplete: jest.fn() };

    const runner = createTrialWindowMigrationRunner({ now, logger, metrics, tracer });
    const legacy: LegacyTrialWindowRecord = {
      id: 'tw_1',
      subscriptionId: 'sub_1',
      planId: 'plan_pro',
      tier: 'pro',
      duration: 'fourteen_days',
      status: 'active',
      startDate: '2026-01-25T00:00:00.000Z',
    };

    const result = runner.up([legacy]);
    expect(result.failedCount).toBe(0);
    expect(result.appliedCount).toBe(3);

    const migrated = result.records[0];
    expect(migrated.schemaVersion).toBe(3);
    expect(migrated.durationDays).toBe(14);
    expect(migrated.gracePeriodDays).toBe(5);
    expect(migrated.endDate).toBe('2026-02-08T00:00:00.000Z');
    expect(migrated.graceEndDate).toBe('2026-02-13T00:00:00.000Z');
    expect(migrated.status).toBe('grace');
    expect(migrated.appliedMigrations).toHaveLength(3);

    expect(logger.info).toHaveBeenCalledTimes(3);
    expect(metrics.increment).toHaveBeenCalled();
    expect(tracer.onStepStart).toHaveBeenCalledTimes(3);
    expect(tracer.onStepComplete).toHaveBeenCalledTimes(3);
  });

  it('is idempotent when re-run on already migrated records and supports dryRun', () => {
    const runner = createTrialWindowMigrationRunner({ now });
    const legacy: LegacyTrialWindowRecord = {
      id: 'tw_2',
      subscriptionId: 'sub_2',
      planId: 'plan_free',
      tier: 'free',
      durationDays: 7,
      status: 'active',
      startDate: '2026-02-08T00:00:00.000Z',
    };

    const dry = runner.up([legacy], { dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(legacy.schemaVersion).toBeUndefined();

    const first = runner.up([legacy]);
    const second = runner.up(first.records);
    expect(second.appliedCount).toBe(0);
    expect(second.skippedCount).toBe(3);
  });

  it('supports rolling back via down() to a target version', () => {
    const runner = createTrialWindowMigrationRunner({ now });
    const legacy: LegacyTrialWindowRecord = {
      id: 'tw_3',
      subscriptionId: 'sub_3',
      planId: 'plan_starter',
      tier: 'starter',
      durationDays: 14,
      status: 'active',
      startDate: '2026-01-20T00:00:00.000Z',
    };

    const migrated = runner.up([legacy]);
    const rolledBack = runner.down(migrated.records, { targetVersion: 1 });
    expect(rolledBack.appliedCount).toBe(2);
    expect(rolledBack.records[0].schemaVersion).toBe(1);
    expect(rolledBack.records[0].graceEndDate).toBeUndefined();
    expect(rolledBack.records[0].appliedMigrations).toEqual([
      '2026_01_normalize_duration_and_bounds',
    ]);
  });

  it('fails closed on invalid records, duplicate versions, and missing down() handlers', () => {
    const duplicateSteps: TrialWindowMigrationStep[] = [
      {
        version: 1,
        id: 'step_a',
        description: 'a',
        up: (r) => r as never,
      },
      {
        version: 1,
        id: 'step_b',
        description: 'b',
        up: (r) => r as never,
      },
    ];
    expect(() => createTrialWindowMigrationRunner({ steps: duplicateSteps })).toThrow(
      TrialWindowMigrationError
    );

    const noDownRunner = createTrialWindowMigrationRunner({
      steps: [
        {
          version: 1,
          id: 'step_only_up',
          description: 'no down',
          up: (r) => ({ ...r, schemaVersion: 1 }) as never,
        },
      ],
    });
    expect(() =>
      noDownRunner.down([
        {
          id: 'tw_x',
          subscriptionId: 's',
          planId: 'p',
          status: 'active',
          startDate: '2026-01-01T00:00:00.000Z',
          schemaVersion: 1,
        },
      ])
    ).toThrow(TrialWindowMigrationError);

    const defaultRunner = createTrialWindowMigrationRunner({ now });
    expect(() =>
      defaultRunner.up([
        {
          id: '',
          subscriptionId: 'sub_bad',
          planId: 'plan_bad',
          status: 'active',
          startDate: '2026-01-01T00:00:00.000Z',
        },
      ])
    ).toThrow(TrialWindowMigrationError);
  });
});
