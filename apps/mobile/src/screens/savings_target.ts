/**
 * Savings target mobile screen adapter (issue #2421).
 *
 * Imports the canonical validation logic from the backend savings-target route
 * and the worker job. The screen adds only a form-mapping helper, an immutable
 * state machine, jurisdictional routing, and display utilities: no React
 * Native imports, no duplicated validation arithmetic.
 */

import {
  validateSavingsTargetBody,
  validateSavingsTargetClaims,
  type SavingsTargetPolicy,
  type SavingsTargetErrorCode,
} from '../../../../backend/src/routes/savings_target';

export type SavingsTargetJurisdiction =
  | 'US'
  | 'EU'
  | 'GB'
  | 'CA'
  | 'AU'
  | 'UNKNOWN';

export interface SavingsTargetJurisdictionRule {
  readonly jurisdiction: SavingsTargetJurisdiction;
  readonly maxAmountCents: number;
  readonly allowedCurrencies: readonly string[];
  readonly maxDeadlineDays: number;
}

export const JURISDICTION_RULES: ReadonlyMap<SavingsTargetJurisdiction, SavingsTargetJurisdictionRule> = new Map([
  ['US', { jurisdiction: 'US', maxAmountCents: 50_000_000, allowedCurrencies: ['USD'], maxDeadlineDays: 3650 }],
  ['EU', { jurisdiction: 'EU', maxAmountCents: 45_000_000, allowedCurrencies: ['EUR'], maxDeadlineDays: 3650 }],
  ['GB', { jurisdiction: 'GB', maxAmountCents: 40_000_000, allowedCurrencies: ['GBP'], maxDeadlineDays: 3650 }],
  ['CA', { jurisdiction: 'CA', maxAmountCents: 35_000_000, allowedCurrencies: ['CAD'], maxDeadlineDays: 3650 }],
  ['AU', { jurisdiction: 'AU', maxAmountCents: 30_000_000, allowedCurrencies: ['AUD'], maxDeadlineDays: 3650 }],
  ['UNKNOWN', { jurisdiction: 'UNKNOWN', maxAmountCents: 10_000_000, allowedCurrencies: ['USD', 'EUR', 'GBP', 'CAD', 'AUD'], maxDeadlineDays: 90 }],
]);

export function resolveJurisdiction(origin?: string | string[] | undefined): SavingsTargetJurisdiction {
  const raw = Array.isArray(origin) ? origin[0] : origin;
  if (typeof raw !== 'string') return 'UNKNOWN';
  const host = raw.replace(/^https?:\/\//, '').split(':')[0].toLowerCase();
  if (host.endsWith('.eu') || host.includes('europa.eu')) return 'EU';
  if (host.endsWith('.co.uk') || host.endsWith('.uk')) return 'GB';
  if (host.endsWith('.ca')) return 'CA';
  if (host.endsWith('.com.au') || host.endsWith('.au')) return 'AU';
  if (host.endsWith('.us') || host.endsWith('.com')) return 'US';
  return 'UNKNOWN';
}

export function applyJurisdictionalLimits(
  body: { amountCents: number; currency: string; deadline?: string },
  jurisdiction: SavingsTargetJurisdiction,
): { ok: true } | { ok: false; code: SavingsTargetErrorCode; message: string } {
  const rule = JURISDICTION_RULES.get(jurisdiction) ?? JURISDICTION_RULES.get('UNKNOWN')!;

  if (!rule.allowedCurrencies.includes(body.currency)) {
    return { ok: false, code: 'INVALID_INPUT', message: `Currency ${body.currency} not allowed for jurisdiction ${jurisdiction}` };
  }

  if (body.amountCents > rule.maxAmountCents) {
    return { ok: false, code: 'INVALID_INPUT', message: `Amount exceeds jurisdictional cap for ${jurisdiction}` };
  }

  if (body.deadline) {
    const deadlineMs = Date.parse(body.deadline);
    if (Number.isNaN(deadlineMs)) {
      return { ok: false, code: 'INVALID_INPUT', message: 'deadline must be an ISO-8601 date' };
    }
    const maxDaysMs = rule.maxDeadlineDays * 24 * 60 * 60 * 1000;
    if (deadlineMs - Date.now() > maxDaysMs) {
      return { ok: false, code: 'INVALID_INPUT', message: `Deadline exceeds ${rule.maxDeadlineDays} days for jurisdiction ${jurisdiction}` };
    }
  }

  return { ok: true };
}

export interface SavingsTargetFormValues {
  readonly targetId: string;
  readonly userId: string;
  readonly amountCents: number;
  readonly currency: string;
  readonly deadline?: string;
  readonly origin?: string;
}

export interface SavingsTargetScreenState {
  readonly status: 'idle' | 'loading' | 'accepted' | 'rejected' | 'error';
  readonly targetId: string | null;
  readonly jurisdiction: SavingsTargetJurisdiction | null;
  readonly error: string | null;
}

export type SavingsTargetScreenAction =
  | { readonly type: 'submit'; readonly values: SavingsTargetFormValues }
  | { readonly type: 'accepted'; readonly targetId: string; readonly jurisdiction: SavingsTargetJurisdiction }
  | { readonly type: 'rejected'; readonly code: string; readonly message: string }
  | { readonly type: 'failed'; readonly error: string }
  | { readonly type: 'reset' };

export function createInitialSavingsTargetScreenState(): SavingsTargetScreenState {
  return { status: 'idle', targetId: null, jurisdiction: null, error: null };
}

export function reduceSavingsTargetScreenState(
  state: SavingsTargetScreenState,
  action: SavingsTargetScreenAction,
): SavingsTargetScreenState {
  switch (action.type) {
    case 'submit':
      return { ...state, status: 'loading', error: null };
    case 'accepted':
      return { ...state, status: 'accepted', targetId: action.targetId, jurisdiction: action.jurisdiction, error: null };
    case 'rejected':
      return { ...state, status: 'rejected', error: `${action.code}: ${action.message}` };
    case 'failed':
      return { ...state, status: 'error', error: action.error };
    case 'reset':
      return createInitialSavingsTargetScreenState();
    default:
      return state;
  }
}

export function buildSavingsTargetBody(values: SavingsTargetFormValues) {
  return {
    targetId: values.targetId,
    userId: values.userId,
    amountCents: values.amountCents,
    currency: values.currency,
    ...(values.deadline ? { deadline: values.deadline } : {}),
  };
}

export function savingsTargetErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type SavingsTargetPolicyInput = SavingsTargetPolicy;

export function createDefaultPolicy(): SavingsTargetPolicy {
  return {
    allowedAudiences: ['savings-api'],
    allowedOrigins: ['https://app.subtrackr.test'],
    requireAudience: true,
    requireOrigin: true,
  };
}
