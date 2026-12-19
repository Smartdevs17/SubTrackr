/**
 * Mobile adapter for signed billing cadences.
 *
 * The app never holds a signing key. It validates what the user entered with
 * the same rules the server uses, sends the cadence for signing, and stores the
 * returned token. Tokens are read here for display only; the server verifies
 * them before any charge is scheduled.
 */
import {
  BILLING_INTERVALS,
  BillingCadenceError,
  CADENCE_ISSUE_MESSAGES,
  inspectBillingCadenceToken,
  MAX_INTERVAL_COUNT,
  validateBillingCadence,
  type BillingCadence,
  type BillingCadenceInput,
  type BillingInterval,
  type CadenceIssue,
  type CadenceIssueCode,
  type SignedBillingCadence,
} from '../../../../../ml-service/app/billing_cadence';

export {
  BILLING_INTERVALS,
  CADENCE_ISSUE_MESSAGES,
  MAX_INTERVAL_COUNT,
  validateBillingCadence,
  type BillingCadence,
  type BillingCadenceInput,
  type BillingInterval,
  type CadenceIssue,
  type CadenceIssueCode,
  type SignedBillingCadence,
};

/** The app's `BillingCycle` values (src/types/subscription.ts and src/types/plan.ts). */
const CYCLE_TO_CADENCE: Readonly<
  Record<string, { interval: BillingInterval; intervalCount: number }>
> = {
  weekly: { interval: 'week', intervalCount: 1 },
  monthly: { interval: 'month', intervalCount: 1 },
  quarterly: { interval: 'month', intervalCount: 3 },
  yearly: { interval: 'year', intervalCount: 1 },
  annual: { interval: 'year', intervalCount: 1 },
};

export interface BillingCadenceFormValues {
  subscriptionId: string;
  /** One of the app's billing cycles, or `custom` with `customInterval`/`customCount`. */
  billingCycle: string;
  customInterval?: string;
  customCount?: number;
  /** First charge date: a Date, epoch milliseconds, or an ISO-8601 UTC string. */
  anchorAt: Date | number | string;
}

const FIELD_LABELS: Readonly<Record<string, string>> = {
  subscriptionId: 'Subscription',
  interval: 'Billing cycle',
  intervalCount: 'Repeat every',
  anchorAt: 'First charge date',
  billingCycle: 'Billing cycle',
};

export interface BillingCadenceFormResult {
  ok: boolean;
  cadence?: BillingCadence;
  issues: CadenceIssue[];
  /** One user-facing line per issue, in field order. */
  messages: string[];
}

function toFormResult(issues: CadenceIssue[], cadence?: BillingCadence): BillingCadenceFormResult {
  return {
    ok: issues.length === 0,
    ...(cadence ? { cadence } : {}),
    issues,
    messages: issues.map(
      (issue) =>
        `${FIELD_LABELS[issue.field] ?? 'Billing cadence'}: ${CADENCE_ISSUE_MESSAGES[issue.code]}`
    ),
  };
}

/** Build the request body to send for signing, with the same rules as the server. */
export function buildBillingCadenceRequest(
  values: BillingCadenceFormValues
): BillingCadenceFormResult {
  if (values === null || typeof values !== 'object') {
    return toFormResult([{ field: '', code: 'NOT_AN_OBJECT' }]);
  }
  let interval: unknown;
  let intervalCount: unknown;
  if (values.billingCycle === 'custom') {
    interval = values.customInterval;
    intervalCount = values.customCount;
  } else if (
    typeof values.billingCycle === 'string' &&
    Object.prototype.hasOwnProperty.call(CYCLE_TO_CADENCE, values.billingCycle)
  ) {
    ({ interval, intervalCount } = CYCLE_TO_CADENCE[values.billingCycle]);
  } else {
    return toFormResult([{ field: 'billingCycle', code: 'INVALID_FORMAT' }]);
  }

  const anchorAt =
    values.anchorAt instanceof Date
      ? Number.isNaN(values.anchorAt.getTime())
        ? 'invalid'
        : values.anchorAt.getTime()
      : values.anchorAt;

  const result = validateBillingCadence({
    subscriptionId: values.subscriptionId,
    interval,
    intervalCount,
    anchorAt,
  });
  return result.ok ? toFormResult([], result.cadence) : toFormResult(result.issues);
}

export interface StoredCadenceSummary {
  cadence: BillingCadence;
  keyId: string;
  expiresAt: Date;
  /** True when the token should be re-signed before it is next used. */
  needsRefresh: boolean;
  /** Always false: the app cannot verify signatures. */
  verified: false;
}

export const DEFAULT_REFRESH_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * Read a stored token for display. Returns null for anything unreadable, so a
 * corrupted cache entry falls back to fetching a fresh token.
 */
export function readStoredCadence(
  token: string,
  now: number = Date.now(),
  refreshWindowMs: number = DEFAULT_REFRESH_WINDOW_MS
): StoredCadenceSummary | null {
  let claims: SignedBillingCadence;
  try {
    claims = inspectBillingCadenceToken(token);
  } catch (error) {
    if (error instanceof BillingCadenceError) return null;
    throw error;
  }
  const expiresAtMs = claims.expiresAt * 1000;
  return {
    cadence: claims.cadence,
    keyId: claims.keyId,
    expiresAt: new Date(expiresAtMs),
    needsRefresh: expiresAtMs - now <= refreshWindowMs,
    verified: false,
  };
}

/** Short label for the cadence, e.g. "Every 3 months". */
export function describeCadence(
  cadence: Pick<BillingCadence, 'interval' | 'intervalCount'>
): string {
  return cadence.intervalCount === 1
    ? `Every ${cadence.interval}`
    : `Every ${cadence.intervalCount} ${cadence.interval}s`;
}
