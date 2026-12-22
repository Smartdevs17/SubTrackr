/**
 * Split billing allocation mobile screen adapter (issue #2419).
 *
 * Imports no backend client directly; it defines the allocation domain model,
 * a scheduled retry policy, and an immutable screen state machine. The screen
 * maps form values to allocation commands and displays retry status.
 */

export type AllocationStatus = 'pending' | 'allocated' | 'failed' | 'retried' | 'terminal';

export interface PayerAllocation {
  readonly payerId: string;
  readonly payerName: string;
  readonly shareCents: number;
  readonly currency: string;
  readonly status: AllocationStatus;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly nextRetryAt?: string;
  readonly error: string | null;
}

export interface SplitBillingAllocation {
  readonly allocationId: string;
  readonly totalAmountCents: number;
  readonly currency: string;
  readonly payers: readonly PayerAllocation[];
  readonly createdAt: string;
  readonly completedAt?: string;
}

export type SplitStrategy = 'percentage' | 'fixed';

export interface SplitAllocationInput {
  readonly totalAmountCents: number;
  readonly currency: string;
  readonly strategy: SplitStrategy;
  readonly payers: readonly { payerId: string; payerName: string; percentage?: number; amountCents?: number }[];
}

export interface SplitAllocationResult {
  readonly allocationId: string;
  readonly payers: readonly PayerAllocation[];
  readonly totalAllocatedCents: number;
  readonly remainderCents: number;
}

export interface SplitBillingErrorCode {
  readonly code: 'INVALID_INPUT' | 'ALLOCATION_FAILED' | 'RETRY_EXHAUSTED';
  readonly message: string;
  readonly retryable: boolean;
}

export const DEFAULT_MAX_ATTEMPTS = 5;
export const DEFAULT_BASE_DELAY_MS = 1_000;
export const DEFAULT_MAX_DELAY_MS = 60_000;

export function computePercentageShares(
  totalAmountCents: number,
  payers: readonly { percentage: number }[],
): { shares: readonly number[]; remainderCents: number } {
  const totalPercentage = payers.reduce((sum, p) => sum + p.percentage, 0);
  if (totalPercentage <= 0 || totalPercentage > 100) {
    throw new Error('Percentages must sum to between 1 and 100');
  }

  const shares = payers.map((p) => Math.floor((totalAmountCents * p.percentage) / 100));
  const allocated = shares.reduce((sum, s) => sum + s, 0);
  const remainderCents = totalAmountCents - allocated;

  // Distribute remainder to the first payer (largest remainder method variant)
  const adjustedShares = [...shares];
  if (remainderCents > 0 && adjustedShares.length > 0) {
    adjustedShares[0] += remainderCents;
  }

  return { shares: adjustedShares, remainderCents: 0 };
}

export function computeFixedShares(
  totalAmountCents: number,
  payers: readonly { amountCents: number }[],
): { shares: readonly number[]; remainderCents: number } {
  const totalAllocated = payers.reduce((sum, p) => sum + p.amountCents, 0);
  if (totalAllocated > totalAmountCents) {
    throw new Error('Fixed allocations exceed total amount');
  }
  const shares = payers.map((p) => p.amountCents);
  const remainderCents = totalAmountCents - totalAllocated;
  return { shares, remainderCents };
}

export function buildAllocation(input: SplitAllocationInput): SplitAllocationResult {
  const allocationId = `alloc-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;

  let shares: number[];
  let remainderCents = 0;

  if (input.strategy === 'percentage') {
    const result = computePercentageShares(input.totalAmountCents, input.payers as any);
    shares = result.shares;
    remainderCents = result.remainderCents;
  } else {
    const result = computeFixedShares(input.totalAmountCents, input.payers as any);
    shares = result.shares;
    remainderCents = result.remainderCents;
  }

  const now = new Date().toISOString();
  const payers: PayerAllocation[] = input.payers.map((p, i) => ({
    payerId: p.payerId,
    payerName: p.payerName,
    shareCents: shares[i] ?? 0,
    currency: input.currency,
    status: 'pending',
    attempt: 0,
    maxAttempts: DEFAULT_MAX_ATTEMPTS,
    error: null,
  }));

  return {
    allocationId,
    payers,
    totalAllocatedCents: input.totalAmountCents - remainderCents,
    remainderCents,
  };
}

export function computeRetryDelayMs(attempt: number): number {
  const base = DEFAULT_BASE_DELAY_MS;
  const max = DEFAULT_MAX_DELAY_MS;
  const exponential = base * Math.pow(2, attempt - 1);
  const jitter = Math.floor(Math.random() * 1_000);
  return Math.min(max, exponential + jitter);
}

export function computeNextRetryAt(attempt: number): string {
  return new Date(Date.now() + computeRetryDelayMs(attempt)).toISOString();
}

export interface SplitScreenState {
  readonly status: 'idle' | 'building' | 'submitting' | 'allocated' | 'failed' | 'error';
  readonly allocation: SplitBillingAllocation | null;
  readonly error: string | null;
}

export type SplitScreenAction =
  | { readonly type: 'build'; readonly allocation: SplitBillingAllocation }
  | { readonly type: 'submitting' }
  | { readonly type: 'allocated'; readonly allocation: SplitBillingAllocation }
  | { readonly type: 'failed'; readonly code: string; readonly message: string; readonly retryable: boolean }
  | { readonly type: 'error'; readonly error: string }
  | { readonly type: 'reset' };

export function createInitialSplitScreenState(): SplitScreenState {
  return { status: 'idle', allocation: null, error: null };
}

export function reduceSplitScreenState(
  state: SplitScreenState,
  action: SplitScreenAction,
): SplitScreenState {
  switch (action.type) {
    case 'build':
      return { ...state, status: 'building', allocation: action.allocation, error: null };
    case 'submitting':
      return { ...state, status: 'submitting', error: null };
    case 'allocated':
      return { ...state, status: 'allocated', allocation: action.allocation, error: null };
    case 'failed':
      return { ...state, status: 'failed', error: `${action.code}: ${action.message} (retryable: ${action.retryable})` };
    case 'error':
      return { ...state, status: 'error', error: action.error };
    case 'reset':
      return createInitialSplitScreenState();
    default:
      return state;
  }
}

export function formatAllocationStatus(status: AllocationStatus): string {
  switch (status) {
    case 'pending': return 'Pending';
    case 'allocated': return 'Allocated';
    case 'failed': return 'Failed';
    case 'retried': return 'Retrying';
    case 'terminal': return 'Terminal';
    default: return 'Unknown';
  }
}

export function splitBillingErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
