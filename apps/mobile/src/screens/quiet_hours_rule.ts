/**
 * Quiet hours rule mobile screen adapter (issue #2427).
 *
 * Imports the quiet-hours evaluation logic from the existing script. The screen
 * adapter adds only a form-mapping helper, an immutable state machine and
 * display utilities: no React Native imports, no duplicated window arithmetic.
 */

import {
  evaluateQuietHours,
  DEFAULT_QUIET_HOURS_CONFIG,
  type QuietHoursConfig,
  type QuietHoursEvaluation,
} from '../../../../scripts/quiet_hours_rule/quiet-hours-rule';

export {
  evaluateQuietHours,
  DEFAULT_QUIET_HOURS_CONFIG,
  type QuietHoursConfig,
  type QuietHoursEvaluation,
};

// ---------------------------------------------------------------------------
// Screen state machine
// ---------------------------------------------------------------------------

export type QuietHoursScreenStatus =
  | 'idle'
  | 'checking'
  | 'blocked'
  | 'allowed'
  | 'error';

export interface QuietHoursScreenState {
  readonly status: QuietHoursScreenStatus;
  readonly evaluation: QuietHoursEvaluation | null;
  readonly error: string | null;
  readonly checkedAt: string | null;
}

export type QuietHoursScreenAction =
  | { readonly type: 'check' }
  | { readonly type: 'evaluated'; readonly evaluation: QuietHoursEvaluation; readonly checkedAt: string }
  | { readonly type: 'failed'; readonly error: string }
  | { readonly type: 'reset' };

export function createInitialQuietHoursScreenState(): QuietHoursScreenState {
  return {
    status: 'idle',
    evaluation: null,
    error: null,
    checkedAt: null,
  };
}

export function reduceQuietHoursScreenState(
  state: QuietHoursScreenState,
  action: QuietHoursScreenAction,
): QuietHoursScreenState {
  switch (action.type) {
    case 'check':
      return { ...state, status: 'checking', error: null };
    case 'evaluated':
      return {
        ...state,
        status: action.evaluation.inQuietHours ? 'blocked' : 'allowed',
        evaluation: action.evaluation,
        error: null,
        checkedAt: action.checkedAt,
      };
    case 'failed':
      return { ...state, status: 'error', error: action.error };
    case 'reset':
      return createInitialQuietHoursScreenState();
    default:
      return state;
  }
}

// ---------------------------------------------------------------------------
// Form values and mapping
// ---------------------------------------------------------------------------

export interface QuietHoursFormValues {
  readonly tenantId: string;
  readonly startTime: string;
  readonly endTime: string;
  readonly timezone: string;
  readonly enabled: boolean;
}

/** Build a QuietHoursConfig from screen form values. */
export function buildQuietHoursInput(values: QuietHoursFormValues): QuietHoursConfig {
  return {
    tenantId: values.tenantId,
    enabled: values.enabled,
    startTime: values.startTime,
    endTime: values.endTime,
    timezone: values.timezone,
  };
}

/** Evaluate quiet hours for display, using an injected clock (default: Date.now). */
export function evaluateQuietHoursForScreen(
  values: QuietHoursFormValues,
  now: Date = new Date(),
): QuietHoursEvaluation {
  const config = buildQuietHoursInput(values);
  return evaluateQuietHours(config, now);
}

// ---------------------------------------------------------------------------
// Display utilities
// ---------------------------------------------------------------------------

/** Human-readable label for the quiet-hours screen status. */
export function quietHoursStatusLabel(status: QuietHoursScreenStatus): string {
  switch (status) {
    case 'idle': return 'Not checked';
    case 'checking': return 'Checking…';
    case 'blocked': return 'In quiet hours — notification suppressed';
    case 'allowed': return 'Outside quiet hours — notification allowed';
    case 'error': return 'Check failed';
    default: return 'Unknown';
  }
}

/** Human-readable label for a quiet-hours evaluation reason. */
export function quietHoursReasonLabel(reason: QuietHoursEvaluation['reason']): string {
  switch (reason) {
    case 'disabled': return 'Quiet hours are disabled';
    case 'within-window': return 'Within the quiet-hours window';
    case 'outside-window': return 'Outside the quiet-hours window';
    default: return 'Unknown';
  }
}

export function quietHoursErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
