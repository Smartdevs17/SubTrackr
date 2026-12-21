import {
  GOAL_STRATEGY_KINDS,
  GOAL_TRACKER_SCHEMA_VERSION,
  GoalStrategyError,
  applyGoalContribution,
  calculateGoalProgress,
  dispatchGoalContribution,
  normalizeGoalDefinition,
  resolveGoalStrategy,
  type SubscriptionGoal,
} from '../goal_tracker';

function goal(overrides: Partial<SubscriptionGoal> = {}): SubscriptionGoal {
  return {
    id: 'g1',
    userId: 'u1',
    name: 'Save',
    targetAmountCents: 200,
    currentAmountCents: 50,
    currency: 'USD',
    status: 'active',
    ...overrides,
  };
}

describe('subscription goal tracker', () => {
  it('calculates progress', () => {
    expect(
      calculateGoalProgress({
        id: 'g1',
        userId: 'u1',
        name: 'Save',
        targetAmountCents: 200,
        currentAmountCents: 50,
        currency: 'USD',
        status: 'active',
      })
    ).toEqual({ goalId: 'g1', percentComplete: 25, remainingAmountCents: 150, isComplete: false });
  });

  it('applies contribution and completes goal', () => {
    const next = applyGoalContribution(
      {
        id: 'g1',
        userId: 'u1',
        name: 'Save',
        targetAmountCents: 100,
        currentAmountCents: 80,
        currency: 'USD',
        status: 'active',
      },
      20
    );
    expect(next.status).toBe('completed');
    expect(next.currentAmountCents).toBe(100);
  });

  it('rejects invalid input', () => {
    expect(() => applyGoalContribution({} as any, 1)).toThrow();
    expect(() =>
      calculateGoalProgress({
        id: 'g',
        userId: 'u',
        name: 'n',
        targetAmountCents: 0,
        currentAmountCents: 0,
        currency: 'USD',
        status: 'active',
      })
    ).toThrow('targetAmountCents must be a positive integer');
  });

  it('owns one versioned strategy catalogue', () => {
    expect(GOAL_TRACKER_SCHEMA_VERSION).toBe(1);
    expect(GOAL_STRATEGY_KINDS).toEqual(['standard', 'deadline', 'capped']);
    expect(resolveGoalStrategy(goal()).name).toBe('standard');
    expect(resolveGoalStrategy(goal({ strategy: 'capped' })).name).toBe('capped');
  });

  it('dispatches standard contributions with an injected clock', () => {
    const decision = dispatchGoalContribution(
      goal(),
      { amountCents: 50, occurredAt: '2026-01-01T00:00:00.000Z' },
      { now: '2026-01-01T00:00:00.000Z' }
    );
    expect(decision).toMatchObject({
      strategy: 'standard',
      creditedAmountCents: 50,
      currentAmountCents: 100,
      remainingAmountCents: 100,
      status: 'active',
      reason: 'contribution_applied',
    });
  });

  it('caps overfunding with the capped strategy', () => {
    const decision = dispatchGoalContribution(
      goal({ currentAmountCents: 190, strategy: 'capped' }),
      { amountCents: 50 },
      { now: '2026-01-01T00:00:00.000Z' }
    );
    expect(decision).toMatchObject({
      strategy: 'capped',
      creditedAmountCents: 10,
      currentAmountCents: 200,
      remainingAmountCents: 0,
      status: 'completed',
      reason: 'goal_completed',
    });
  });

  it('accepts deadline contributions on time and rejects late ones', () => {
    const withDeadline = goal({
      deadline: '2026-01-31T00:00:00.000Z',
      strategy: 'deadline',
    });
    const accepted = dispatchGoalContribution(
      withDeadline,
      { amountCents: 25, occurredAt: '2026-01-30T00:00:00.000Z' },
      { now: '2026-01-30T00:00:00.000Z' }
    );
    expect(accepted.reason).toBe('deadline_reached');

    expect(() =>
      dispatchGoalContribution(
        withDeadline,
        { amountCents: 25, occurredAt: '2026-02-01T00:00:00.000Z' },
        { now: '2026-02-01T00:00:00.000Z' }
      )
    ).toThrow(new GoalStrategyError('DEADLINE_PASSED', 'goal deadline has passed', 'occurredAt'));
  });

  it('fails closed for unsupported strategies, missing deadlines and invalid goals', () => {
    expect(() =>
      dispatchGoalContribution(
        goal({ strategy: 'nope' as any }),
        { amountCents: 1 },
        { now: '2026-01-01T00:00:00.000Z' }
      )
    ).toThrow(/unsupported goal strategy/);
    expect(() =>
      dispatchGoalContribution(
        goal({ strategy: 'deadline' }),
        { amountCents: 1 },
        { now: '2026-01-01T00:00:00.000Z' }
      )
    ).toThrow(/deadline is required/);
    expect(() =>
      dispatchGoalContribution(
        goal({ status: 'archived' }),
        { amountCents: 1 },
        { now: '2026-01-01T00:00:00.000Z' }
      )
    ).toThrow(/goal is not active/);
    expect(calculateGoalProgress(goal({ status: 'archived' })).isComplete).toBe(false);
  });

  it('normalises goal definitions once', () => {
    expect(
      normalizeGoalDefinition({
        id: ' g1 ',
        userId: ' u1 ',
        name: ' Save ',
        targetAmountCents: 100,
        currency: 'usd',
      })
    ).toMatchObject({
      id: 'g1',
      userId: 'u1',
      name: 'Save',
      currency: 'USD',
      strategy: 'standard',
    });
    expect(() =>
      normalizeGoalDefinition({
        id: 'g1',
        userId: 'u1',
        name: 'n',
        targetAmountCents: 100,
        strategy: 'invalid' as any,
      })
    ).toThrow(/unsupported goal strategy/);
  });
});
