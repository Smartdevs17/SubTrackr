import { createGoalTracker, GoalTrackerError } from '../index';

describe('goal tracker (ml-service domain model)', () => {
  it('creates goals and tracks contributions to completion', () => {
    const metrics = { increment: jest.fn() };
    const logger = { info: jest.fn(), warn: jest.fn() };
    const tracker = createGoalTracker({ now: () => new Date('2026-01-01T00:00:00.000Z'), metrics, logger });

    const goal = tracker.createGoal({
      id: 'goal_1',
      userId: 'user_1',
      name: 'Emergency fund',
      targetAmountCents: 10000,
      currency: 'usd',
    });
    expect(goal).toMatchObject({ status: 'active', currentAmountCents: 0, currency: 'USD' });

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
});
