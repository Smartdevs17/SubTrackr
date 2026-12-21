import {
  ACCOUNT_RECOVERY_PLAN_SCHEMA_VERSION,
  AccountRecoveryManifestError,
  AccountRecoveryPlanError,
  assertRecoveryKitManifest,
  createAccountRecoveryPlan,
  findAccountRecoveryJob,
  type AccountRecoveryPlanLogEntry,
  type AccountRecoveryPlanMetric,
  type AccountRecoveryPlanTrace,
} from '../account_recovery_kit';

const at = '2026-01-01T00:00:00.000Z';

describe('subscription account recovery kit', () => {
  it('builds a plan from the canonical manifest with telemetry', () => {
    const logs: AccountRecoveryPlanLogEntry[] = [];
    const metrics: AccountRecoveryPlanMetric[] = [];
    const traces: AccountRecoveryPlanTrace[] = [];
    const job = findAccountRecoveryJob('sms', 'complete');

    const plan = createAccountRecoveryPlan(
      { requestId: 'req-1', userId: 'user-1', channel: 'sms', step: 'complete', requestedAt: at },
      {
        observability: {
          log: (entry) => logs.push(entry),
          metric: (entry) => metrics.push(entry),
          trace: (entry) => traces.push(entry),
        },
      }
    );

    expect(plan).toEqual({
      requestId: 'req-1',
      userId: 'user-1',
      jobId: 'sms-complete',
      channel: 'sms',
      step: 'complete',
      timeoutMs: job?.timeoutMs,
      retry: job?.retry,
      scheduledAt: at,
      schemaVersion: ACCOUNT_RECOVERY_PLAN_SCHEMA_VERSION,
    });
    expect(logs[0]).toMatchObject({ event: 'account_recovery.plan.created', requestId: 'req-1' });
    expect(metrics).toEqual([
      { name: 'account_recovery.plans', value: 1, tags: { channel: 'sms', step: 'complete' } },
    ]);
    expect(traces[0]).toMatchObject({ at, jobId: 'sms-complete' });
  });

  it('accepts an injected clock source when no timestamp is supplied', () => {
    const plan = createAccountRecoveryPlan(
      { requestId: 'req-2', userId: 'user-1', channel: 'email', step: 'initiate' },
      { now: () => new Date(at) }
    );
    expect(plan).toMatchObject({ jobId: 'email-initiate', scheduledAt: at });
  });

  it('rejects invalid requests with typed errors and rejection telemetry', () => {
    const metrics: AccountRecoveryPlanMetric[] = [];
    const observability = { metric: (entry: AccountRecoveryPlanMetric) => metrics.push(entry) };
    const request = {
      requestId: 'req-3',
      userId: 'user-1',
      channel: 'email',
      step: 'initiate' as const,
    };

    expect(() =>
      createAccountRecoveryPlan({ ...request, channel: 'carrier-pigeon' as any }, { observability })
    ).toThrow(
      new AccountRecoveryPlanError(
        'UNSUPPORTED_CHANNEL',
        'unsupported recovery channel: carrier-pigeon'
      )
    );
    expect(() =>
      createAccountRecoveryPlan({ ...request, step: 'renew' as any }, { observability })
    ).toThrow(new AccountRecoveryPlanError('UNSUPPORTED_STEP', 'unsupported recovery step: renew'));
    expect(() => createAccountRecoveryPlan({ ...request, userId: '' }, { observability })).toThrow(
      new AccountRecoveryPlanError('INVALID_INPUT', 'userId must be a non-empty string')
    );
    expect(() =>
      createAccountRecoveryPlan({ ...request, requestedAt: 'not-a-date' }, { observability })
    ).toThrow(new AccountRecoveryPlanError('INVALID_INPUT', 'requestedAt must be a valid date'));
    expect(() =>
      createAccountRecoveryPlan(request, {
        manifest: { version: 1, jobs: [] } as any,
        observability,
      })
    ).toThrow(AccountRecoveryPlanError);
    expect(metrics.every((entry) => entry.name === 'account_recovery.rejections')).toBe(true);
    expect(metrics).toHaveLength(5);
  });

  it('asserts the shared manifest instead of a second copy', () => {
    expect(() => assertRecoveryKitManifest()).not.toThrow();
    expect(() => assertRecoveryKitManifest({ version: 1, jobs: [] })).toThrow(
      AccountRecoveryManifestError
    );
  });
});
