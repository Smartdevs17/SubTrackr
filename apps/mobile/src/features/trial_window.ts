/**
 * Mobile trial-window form adapter (issue #2439).
 *
 * Reuses the worker handler's single transition table so the app and the
 * background worker cannot disagree about which trial changes are legal.
 * All clock reads are explicit via the `now` argument.
 */

import {
  createTrialWindow,
  createTrialWindowHandler,
  DAY_MS,
  evaluateTrialWindowTransition,
  InMemoryTrialWindowStore,
  TRIAL_DENIAL_MESSAGES,
  type TrialAction,
  type TrialDenialCode,
  type TrialWindowCommand,
  type TrialWindowController,
  type TrialWindowRecord,
  type TrialWindowStore,
} from '../../../../workers/src/handlers/trial_window';

export {
  createTrialWindow,
  createTrialWindowHandler,
  DAY_MS,
  evaluateTrialWindowTransition,
  InMemoryTrialWindowStore,
  MAX_TRIAL_DAYS,
  MIN_TRIAL_DAYS,
  TRIAL_DENIAL_MESSAGES,
  TRIAL_WINDOW_TRANSITIONS,
  type TrialAction,
  type TrialDenialCode,
  type TrialStatus,
  type TrialWindowCommand,
  type TrialWindowController,
  type TrialWindowEvent,
  type TrialWindowLogger,
  type TrialWindowMetrics,
  type TrialWindowRecord,
  type TrialWindowResult,
  type TrialWindowStore,
} from '../../../../workers/src/handlers/trial_window';

export interface TrialWindowFormValues {
  subscriptionId: string;
  planId: string;
  userId: string;
  durationDays?: number;
  action?: Exclude<TrialAction, 'START'>;
}

export interface TrialWindowValidation {
  allowed: boolean;
  codes: TrialDenialCode[];
  message?: string;
}

/** Map form values to the worker's command shape without reading the clock. */
export function buildTrialWindowCommand(
  values: TrialWindowFormValues,
  now: number,
  action: TrialAction = values.action ?? 'START'
): TrialWindowCommand {
  return {
    type: action,
    subscriptionId: values.subscriptionId,
    userId: values.userId,
    planId: values.planId,
    ...(values.durationDays === undefined ? {} : { durationDays: values.durationDays }),
    at: now,
  };
}

/** Validate a form action against an existing record using the shared guards. */
export function validateTrialWindowInput(
  values: TrialWindowFormValues,
  existing: TrialWindowRecord | undefined,
  now: number,
  action: TrialAction = values.action ?? 'START'
): TrialWindowValidation {
  const command = buildTrialWindowCommand(values, now, action);
  const result =
    action === 'START' && !existing
      ? createTrialWindow(command)
      : evaluateTrialWindowTransition(existing, command);
  if (result.ok) return { allowed: true, codes: [] };
  return { allowed: false, codes: [result.code], message: TRIAL_DENIAL_MESSAGES[result.code] };
}

export function describeTrialWindow(record: TrialWindowRecord, now: number): string {
  if (record.status !== 'trialing') return `Trial ${record.status}`;
  const remaining = Math.max(0, Math.ceil((record.endsAt - now) / DAY_MS));
  return remaining === 0 ? 'Trial ends today' : `${remaining} day${remaining === 1 ? '' : 's'} left in trial`;
}

export function createMobileTrialWindowController(
  store: TrialWindowStore = new InMemoryTrialWindowStore()
): TrialWindowController {
  return createTrialWindowHandler(store);
}
