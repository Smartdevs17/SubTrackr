import {
  GOAL_PERSISTENCE_SCHEMA_VERSION,
  GOAL_TRACKER_SCHEMA_VERSION,
  GoalBoundaryError,
  createGoalClock,
  createGoalPersistenceTracker,
  createInMemoryGoalBoundary,
  type GoalBoundary,
  type GoalLogEntry,
  type GoalMetricEntry,
  type GoalTraceEntry,
} from '../index';
import { main, parseArgs, runGoalTrackerCheck } from '../cli';
import {
  createInitialWebGoalTrackerState,
  createWebGoalTracker,
  goalTrackerView,
  reduceWebGoalTrackerState,
} from '../../../apps/web/app/goal_tracker';

const at = () => new Date('2026-01-01T00:00:00.000Z');

describe('goal tracker persistence boundary', () => {
  it('runs create, capped contribution, progress, list and archive through the boundary', async () => {
    const boundary = createInMemoryGoalBoundary();
    const logs: GoalLogEntry[] = [];
    const metrics: GoalMetricEntry[] = [];
    const traces: GoalTraceEntry[] = [];
    const tracker = createGoalPersistenceTracker({
      boundary,
      clock: createGoalClock(at),
      telemetry: {
        log: (entry) => logs.push(entry),
        metric: (entry) => metrics.push(entry),
        trace: (entry) => traces.push(entry),
      },
    });

    const created = await tracker.create({
      commandId: 'cmd-create',
      id: 'goal-1',
      userId: 'user-1',
      name: 'Emergency fund',
      targetAmountCents: 100,
      currency: 'usd',
      strategy: 'capped',
    });
    expect(created.ok).toBe(true);
    expect(created.value).toMatchObject({
      id: 'goal-1',
      currency: 'USD',
      status: 'active',
      currentAmountCents: 0,
      strategy: 'capped',
      createdAt: at().toISOString(),
      updatedAt: at().toISOString(),
      schemaVersion: GOAL_PERSISTENCE_SCHEMA_VERSION,
    });

    const contributed = await tracker.contribute({
      commandId: 'cmd-contribute',
      goalId: 'goal-1',
      amountCents: 250,
    });
    expect(contributed.ok).toBe(true);
    expect(contributed.value).toMatchObject({ currentAmountCents: 100, status: 'completed' });

    const progress = await tracker.progress('goal-1');
    expect(progress.ok).toBe(true);
    expect(progress.value).toMatchObject({ percentComplete: 100, isComplete: true });
    expect((await tracker.listByUser('user-1')).value).toHaveLength(1);

    const archived = await tracker.archive({ commandId: 'cmd-archive', goalId: 'goal-1' });
    expect(archived.ok).toBe(true);
    expect(archived.value?.status).toBe('archived');

    expect(metrics).toContainEqual({
      name: 'goal_tracker.commands',
      value: 1,
      tags: { type: 'contribute', status: 'completed' },
    });
    expect(traces).toContainEqual({
      event: 'goal_tracker.command.completed',
      commandId: 'cmd-contribute',
      goalId: 'goal-1',
      at: at().toISOString(),
      replayed: false,
    });
    expect(logs.some((entry) => entry.event === 'goal_tracker.command.received')).toBe(true);
    expect(boundary.snapshot().receipts).toHaveLength(3);
    expect(boundary.snapshot().receipts.map((receipt) => receipt.type)).toEqual([
      'create',
      'contribute',
      'archive',
    ]);
  });

  it('replays a command id without writing twice', async () => {
    const boundary = createInMemoryGoalBoundary();
    const metrics: GoalMetricEntry[] = [];
    const tracker = createGoalPersistenceTracker({
      boundary,
      clock: createGoalClock(at),
      telemetry: { metric: (entry) => metrics.push(entry) },
    });
    await tracker.create({
      commandId: 'cmd-create',
      id: 'goal-1',
      userId: 'u',
      name: 'G',
      targetAmountCents: 100,
    });

    const first = await tracker.contribute({
      commandId: 'cmd-1',
      goalId: 'goal-1',
      amountCents: 25,
    });
    const replay = await tracker.contribute({
      commandId: 'cmd-1',
      goalId: 'goal-1',
      amountCents: 25,
    });

    expect(first.ok).toBe(true);
    expect(replay).toMatchObject({ ok: true, replayed: true, value: first.value });
    expect(boundary.snapshot().goals[0]?.currentAmountCents).toBe(25);
    expect(metrics).toContainEqual({
      name: 'goal_tracker.replays',
      value: 1,
      tags: { type: 'contribute' },
    });
  });

  it('maps store, conflict and strategy failures to typed results', async () => {
    const boundary = createInMemoryGoalBoundary();
    const logs: GoalLogEntry[] = [];
    const tracker = createGoalPersistenceTracker({
      boundary,
      clock: createGoalClock(at),
      telemetry: { log: (entry) => logs.push(entry) },
    });

    boundary.failNextWriteWith(new GoalBoundaryError('IO', 'disk down'));
    const writeFailure = await tracker.create({
      commandId: 'cmd-io',
      id: 'goal-io',
      userId: 'u',
      name: 'G',
      targetAmountCents: 100,
    });
    expect(writeFailure.error).toMatchObject({ code: 'STORE_SAVE_FAILED', retryable: true });
    expect(logs.some((entry) => entry.event === 'goal_tracker.boundary.failed')).toBe(true);

    const readBoundary: GoalBoundary = {
      ...boundary,
      async readGoal() {
        throw new GoalBoundaryError('IO', 'read down');
      },
    };
    const readTracker = createGoalPersistenceTracker({
      boundary: readBoundary,
      clock: createGoalClock(at),
    });
    expect((await readTracker.get('goal-io')).error?.code).toBe('STORE_LOAD_FAILED');

    const conflictTracker = createGoalPersistenceTracker({
      boundary: {
        ...boundary,
        async writeGoal() {
          throw new GoalBoundaryError('CONFLICT', 'stale revision');
        },
      },
      clock: createGoalClock(at),
    });
    expect(
      (
        await conflictTracker.create({
          commandId: 'cmd-conflict',
          id: 'goal-conflict',
          userId: 'u',
          name: 'G',
          targetAmountCents: 100,
        })
      ).error?.code
    ).toBe('CONFLICT');

    const invalid = await tracker.create({
      commandId: 'cmd-invalid',
      id: 'goal-invalid',
      userId: 'u',
      name: 'G',
      targetAmountCents: 100,
      strategy: 'unknown' as any,
    });
    expect(invalid.error?.code).toBe('UNSUPPORTED_STRATEGY');
    expect((await tracker.progress('missing')).error?.code).toBe('NOT_FOUND');
  });

  it('keeps the web adapter behind the boundary with immutable UI state', async () => {
    const initial = createInitialWebGoalTrackerState();
    expect(reduceWebGoalTrackerState(initial, { type: 'pending', commandId: 'c1' }).status).toBe(
      'loading'
    );
    expect(reduceWebGoalTrackerState({ ...initial, status: 'loading' }, { type: 'reset' })).toEqual(
      initial
    );

    const boundary = createInMemoryGoalBoundary();
    const web = createWebGoalTracker(boundary, { clock: createGoalClock(at) });
    const seen: string[] = [];
    const unsubscribe = web.subscribe((state) => seen.push(state.status));
    await web.create({
      commandId: 'web-create',
      id: 'goal-web',
      userId: 'user-web',
      name: 'Web goal',
      targetAmountCents: 100,
    });
    await web.contribute({ commandId: 'web-contribute', goalId: 'goal-web', amountCents: 40 });
    unsubscribe();

    expect(seen).toEqual(['loading', 'ready', 'loading', 'ready']);
    expect(web.getState().status).toBe('ready');
    expect(goalTrackerView(web.getState().goal as any)).toMatchObject({
      id: 'goal-web',
      percentComplete: 40,
      remainingAmountCents: 60,
      isComplete: false,
    });
    expect((await web.progress('goal-web')).value?.percentComplete).toBe(40);

    const failed = await web.contribute({
      commandId: 'web-invalid',
      goalId: 'goal-web',
      amountCents: -1,
    });
    expect(failed.error?.code).toBe('INVALID_INPUT');
    expect(web.getState()).toMatchObject({
      status: 'error',
      error: { code: 'INVALID_INPUT', retryable: false },
      commandId: 'web-invalid',
    });
  });

  it('exposes a check CLI and a single versioned boundary', async () => {
    expect(parseArgs(['--check', '--json'])).toEqual({ check: true, json: true, help: false });
    expect(parseArgs(['--help'])).toEqual({ check: false, json: false, help: true });
    expect(() => parseArgs(['--apply'])).toThrow('Unknown argument: --apply');
    expect(GOAL_TRACKER_SCHEMA_VERSION).toBe(1);
    expect(GOAL_PERSISTENCE_SCHEMA_VERSION).toBe(1);

    const result = await runGoalTrackerCheck(true);
    expect(result).toMatchObject({ ok: true, errors: [] });
    expect(JSON.parse(result.output)).toMatchObject({
      ok: true,
      strategySchemaVersion: 1,
      persistenceSchemaVersion: 1,
    });
    expect(result.events.logs).toBeGreaterThan(0);

    const write = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      expect(await main(['--check'])).toBe(0);
      expect(await main(['--help'])).toBe(0);
    } finally {
      write.mockRestore();
    }
  });
});
