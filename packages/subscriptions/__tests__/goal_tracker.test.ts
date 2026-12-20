import { applyGoalContribution, calculateGoalProgress } from '../goal_tracker';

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
});
