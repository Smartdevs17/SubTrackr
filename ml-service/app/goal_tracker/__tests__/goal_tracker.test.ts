import {
  createGoalTracker,
  GoalTrackerError,
  GOAL_TRACKER_SCHEMA_VERSION,
  dispatchGoalContribution,
} from '../index';

const at = '2026-01-01T00:00:00.000Z';

describe('goal tracker (ml-service domain model)', () => {
  it('creates goals and tracks contributions to completion', () => {
    const metrics = { increment: jest.fn() };
    const logger = { info: jest.fn(), warn: jest.fn() };
    const tracker = createGoalTracker({ now: () => new Date(at), metrics, logger });

    const goal = tracker.createGoal({
      id: 'goal_1',
      userId: 'user_1',
      name: 'Emergency fund',
      targetAmountCents: 10000,
      currency: 'usd',
    });
    expect(goal).toMatchObject({ status: 'active', currentAmountCents: 0, currency: 'USD', strategy: 'standard' });

    const after = tracker.contribute({ goalId: 'goal_1', amountCents: 2500 });
    expect(after.currentAmountCents).toBe(2500);
    expect(tracker.progress('goal_1')).toMatchObject({
      remainingAmountCents: 7500,
      percentComplete: 25,
      isComplete: false,
    });

    const done = tracker.contribute({ goalId: 'goal_1', amountCents: 7500 });
    expect(done.status).toBe('completed');
    expect(tracker.progress('goal_1').isComplete).toBe(true);
    expect(metrics.increment).toHaveBeenCalledWith('goal_tracker.completed_total', 1, { currency: 'USD' });
  });

  it('validates inputs and state', () => {
    const tracker = createGoalTracker();
    expect(() => tracker.createGoal({ id: '', userId: 'u', name: 'n', targetAmountCents: 100 })).toThrow(GoalTrackerError);
    tracker.createGoal({ id: 'g1', userId: 'u', name: 'n', targetAmountCents: 100 });
    expect(() => tracker.createGoal({ id: 'g1', userId: 'u', name: 'n', targetAmountCents: 100 })).toThrow(/already exists/);
    expect(() => tracker.contribute({ goalId: 'missing', amountCents: 1 })).toThrow('not found');
    expect(() => tracker.contribute({ goalId: 'g1', amountCents: -1 })).toThrow('positive integer');
    tracker.contribute({ goalId: 'g1', amountCents: 100 });
    expect(() => tracker.contribute({ goalId: 'g1', amountCents: 1 })).toThrow('not active');
  });

  it('lists goals per user', () => {
    const tracker = createGoalTracker();
    tracker.createGoal({ id: 'g1', userId: 'u1', name: 'A', targetAmountCents: 100 });
    tracker.createGoal({ id: 'g2', userId: 'u2', name: 'B', targetAmountCents: 100 });
    expect(tracker.listByUser('u1').map((g) => g.id)).toEqual(['g1']);
  });

  it('dispatches contributions through the shared strategy catalogue with telemetry', () => {
    const metrics = { increment: jest.fn() };
    const logger = { info: jest.fn(), warn: jest.fn() };
    const trace = jest.fn();
    const tracker = createGoalTracker({
      now: () => new Date(at),
      metrics,
      logger,
      trace,
    });
    tracker.createGoal({ id: 'g1', userId: 'u1', name: 'Capped', targetAmountCents: 100, strategy: 'capped' });

    const result = tracker.contribute({ goalId: 'g1', amountCents: 250 });
    expect(result).toMatchObject({ currentAmountCents: 100, status: 'completed', strategy: 'capped' });
    expect(metrics.increment).toHaveBeenCalledWith('goal_tracker.dispatch_total', 1, {
      strategy: 'capped',
      reason: 'goal_completed',
    });
    expect(trace).toHaveBeenCalledWith({
      event: 'goal_tracker.strategy.dispatched',
      goalId: 'g1',
      strategy: 'capped',
      at,
      reason: 'goal_completed',
    });
    expect(logger.info).toHaveBeenCalledWith(
      'goal_tracker.contribution',
      expect.objectContaining({ goalId: 'g1', amountCents: 100, strategy: 'capped' })
    );
  });

  it('rejects late deadline contributions and reports the rejection', () => {
    const trace = jest.fn();
    const logger = { info: jest.fn(), warn: jest.fn() };
    const tracker = createGoalTracker({ now: () => new Date(at), trace, logger });
    tracker.createGoal({
      id: 'g1',
      userId: 'u1',
      name: 'Deadline',
      targetAmountCents: 100,
      deadline: '2026-01-31T00:00:00.000Z',
      strategy: 'deadline',
    });

    expect(() =>
      tracker.contribute({ goalId: 'g1', amountCents: 10, occurredAt: '2026-02-01T00:00:00.000Z' })
    ).toThrow(new GoalTrackerError('INVALID_STATE', 'goal deadline has passed'));
    expect(trace).toHaveBeenCalledWith({
      event: 'goal_tracker.contribution.rejected',
      goalId: 'g1',
      strategy: 'deadline',
      at,
      reason: 'DEADLINE_PASSED',
    });
    expect(logger.warn).toHaveBeenCalledWith(
      'goal_tracker.contribution.rejected',
      expect.objectContaining({ goalId: 'g1', code: 'INVALID_STATE' })
    );
  });

  it('rejects unsupported strategies and exposes a single versioned catalogue', () => {
    const tracker = createGoalTracker();
    expect(() =>
      tracker.createGoal({
        id: 'g1',
        userId: 'u1',
        name: 'Bad',
        targetAmountCents: 100,
        strategy: 'surprise' as any,
      })
    ).toThrow(new GoalTrackerError('UNSUPPORTED_STRATEGY', 'unsupported goal strategy: surprise'));
    expect(GOAL_TRACKER_SCHEMA_VERSION).toBe(1);
    expect(typeof dispatchGoalContribution).toBe('function');
  });
});
