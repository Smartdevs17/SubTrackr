export type BillingCycle = 'weekly' | 'monthly' | 'quarterly' | 'yearly' | 'custom';

export type SubscriptionStatus = 'active' | 'trial' | 'paused' | 'cancelled';

export type DuplicateMatchSignal =
  | 'exact_merchant_amount'
  | 'alias_match'
  | 'fuzzy_merchant_name'
  | 'billing_cycle_overlap'
  | 'shared_payment_instrument';

export type DuplicateWarningSeverity = 'none' | 'low' | 'medium' | 'high';

export type DuplicateWarningStatus = 'open' | 'acknowledged' | 'dismissed';

export interface SubscriptionCandidate {
  id: string;
  userId: string;
  merchantName: string;
  amountMinor: number;
  currency: string;
  billingCycle: BillingCycle;
  nextBillingAt?: string;
  status: SubscriptionStatus;
  paymentMethodLast4?: string;
  workspaceId?: string;
}

export interface DuplicateMatch {
  existingSubscriptionId: string;
  existingMerchantName: string;
  score: number;
  signals: DuplicateMatchSignal[];
  normalizedMonthlyDeltaRatio: number;
}

export interface DuplicateWarningPolicy {
  version: number;
  amountToleranceRatio: number;
  fuzzyNameThreshold: number;
  billingWindowDays: number;
  ignoreCancelled: boolean;
  highSeverityThreshold: number;
  mediumSeverityThreshold: number;
  lowSeverityThreshold: number;
  merchantAliases: Record<string, string>;
}

export interface DuplicateWarningRecord {
  warningId: string;
  userId: string;
  candidateId: string;
  merchantName: string;
  severity: DuplicateWarningSeverity;
  highestScore: number;
  status: DuplicateWarningStatus;
  matches: DuplicateMatch[];
  policyVersion: number;
  createdAt: string;
  updatedAt: string;
  acknowledgedBy?: string;
  resolutionReason?: string;
}

export interface DuplicateWarningDecision {
  hasDuplicates: boolean;
  suppressed: boolean;
  severity: DuplicateWarningSeverity;
  highestScore: number;
  matches: DuplicateMatch[];
  warning?: DuplicateWarningRecord;
  evaluatedAt: string;
  policyVersion: number;
}

export interface DuplicateWarningLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface DuplicateWarningMetrics {
  increment(name: string, value?: number, tags?: Record<string, string>): void;
}

export interface DuplicateWarningTracer {
  onEvaluated?(decision: DuplicateWarningDecision, candidate: SubscriptionCandidate): void;
  onResolved?(warning: DuplicateWarningRecord): void;
}

export interface DuplicateWarningBoundaryOptions {
  policy?: Partial<DuplicateWarningPolicy>;
  now?: () => Date;
  logger?: DuplicateWarningLogger;
  metrics?: DuplicateWarningMetrics;
  tracer?: DuplicateWarningTracer;
}

export interface DuplicateWarningBoundary {
  evaluate(
    candidate: SubscriptionCandidate,
    existing: ReadonlyArray<SubscriptionCandidate>
  ): DuplicateWarningDecision;
  acknowledge(warningId: string, actorId: string, reason: string): DuplicateWarningRecord;
  dismiss(warningId: string, actorId: string, reason: string): DuplicateWarningRecord;
  listWarnings(userId: string, status?: DuplicateWarningStatus): DuplicateWarningRecord[];
}

export type DuplicateWarningErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_POLICY'
  | 'WARNING_NOT_FOUND'
  | 'ALREADY_RESOLVED';

export class DuplicateWarningError extends Error {
  readonly code: DuplicateWarningErrorCode;

  constructor(code: DuplicateWarningErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'DuplicateWarningError';
  }
}
