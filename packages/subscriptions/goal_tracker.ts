/**
 * Subscription-side goal tracker contract.
 *
 * Keeps subscription flows decoupled from the ML/service implementation while
 * sharing the same progress math and validation rules.
 */
export type SubscriptionGoalStatus = 'active' | 'completed' | 'archived';

export interface SubscriptionGoal {
  id: string;
  userId: string;
  name: string;
  targetAmountCents: number;
  currentAmountCents: number;
  currency: string;
  deadline?: string;
  status: SubscriptionGoalStatus;
}

export interface SubscriptionGoalProgress {
  goalId: string;
  percentComplete: number;
  remainingAmountCents: number;
  isComplete: boolean;
}

export function calculateGoalProgress(goal: SubscriptionGoal): SubscriptionGoalProgress {
  if (!goal || typeof goal !== 'object') throw new Error('goal is required');
  if (!Number.isInteger(goal.targetAmountCents) || goal.targetAmountCents <= 0) {
    throw new Error('targetAmountCents must be a positive integer');
  }
  if (!Number.isInteger(goal.currentAmountCents) || goal.currentAmountCents < 0) {
    throw new Error('currentAmountCents must be a non-negative integer');
  }
  const remainingAmountCents = Math.max(0, goal.targetAmountCents - goal.currentAmountCents);
  const percentComplete = Math.min(
    100,
    Math.round((goal.currentAmountCents / goal.targetAmountCents) * 10000) / 100
  );
  return {
    goalId: goal.id,
    percentComplete,
    remainingAmountCents,
    isComplete: goal.status === 'completed' || remainingAmountCents === 0,
  };
}

export function applyGoalContribution(
  goal: SubscriptionGoal,
  amountCents: number
): SubscriptionGoal {
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    throw new Error('amountCents must be a positive integer');
  }
  if (goal.status !== 'active') throw new Error('goal is not active');
  const next = { ...goal, currentAmountCents: goal.currentAmountCents + amountCents };
  if (next.currentAmountCents >= next.targetAmountCents) next.status = 'completed';
  return next;
}
