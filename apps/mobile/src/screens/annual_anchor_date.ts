/**
 * Annual anchor date mobile screen adapter (issue #2449).
 *
 * Imports the canonical clock and resolver from the categorisation package.
 * The screen adds only form mapping, an immutable state machine and display
 * formatting: no React Native imports, no second clock and no duplicated
 * anchor-date arithmetic.
 */
import {
  AnnualAnchorError,
  createAnnualAnchorClock,
  formatAnnualAnchor,
  resolveAnnualAnchor,
  type AnnualAnchor,
  type AnnualAnchorClock,
  type AnnualAnchorInput,
  type AnnualAnchorObservability,
} from '../../../../packages/categorization/annual_anchor_date/index';

export * from '../../../../packages/categorization/annual_anchor_date/index';

export type AnnualAnchorScreenStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface AnnualAnchorScreenState {
  readonly status: AnnualAnchorScreenStatus;
  readonly anchor: AnnualAnchor | null;
  readonly error: string | null;
  readonly observedAt: string | null;
}

export type AnnualAnchorScreenAction =
  | { readonly type: 'preview'; readonly observedAt: string }
  | { readonly type: 'resolved'; readonly anchor: AnnualAnchor }
  | { readonly type: 'failed'; readonly error: string }
  | { readonly type: 'reset' };

export interface AnnualAnchorFormValues {
  readonly subscriptionId: string;
  readonly anchorMonth: number;
  readonly anchorDay: number;
  readonly dueWindowDays?: number;
}

export function createInitialAnnualAnchorScreenState(): AnnualAnchorScreenState {
  return { status: 'idle', anchor: null, error: null, observedAt: null };
}

export function reduceAnnualAnchorScreenState(
  state: AnnualAnchorScreenState,
  action: AnnualAnchorScreenAction
): AnnualAnchorScreenState {
  switch (action.type) {
    case 'preview':
      return { ...state, status: 'loading', error: null, observedAt: action.observedAt };
    case 'resolved':
      return { ...state, status: 'ready', anchor: action.anchor, error: null };
    case 'failed':
      return { ...state, status: 'error', error: action.error, anchor: null };
    case 'reset':
      return createInitialAnnualAnchorScreenState();
    default:
      return state;
  }
}

/** Build the resolver input with the one clock snapshot for this operation. */
export function buildAnnualAnchorInput(
  values: AnnualAnchorFormValues,
  clock: AnnualAnchorClock = createAnnualAnchorClock()
): AnnualAnchorInput {
  return {
    subscriptionId: values.subscriptionId,
    anchorMonth: values.anchorMonth,
    anchorDay: values.anchorDay,
    ...(values.dueWindowDays === undefined ? {} : { dueWindowDays: values.dueWindowDays }),
    asOf: clock.toISOString(),
  };
}

/** Resolve an anchor for display. Observability is emitted by the resolver. */
export function resolveAnnualAnchorForScreen(
  values: AnnualAnchorFormValues,
  clock: AnnualAnchorClock = createAnnualAnchorClock(),
  observability: AnnualAnchorObservability = {}
): AnnualAnchor {
  return resolveAnnualAnchor(buildAnnualAnchorInput(values, clock), clock, observability);
}

export function formatAnnualAnchorForDisplay(anchor: AnnualAnchor, locale = 'en-US'): string {
  return formatAnnualAnchor(anchor.anchorDate, locale);
}

/** The current anchor year, read from the same injected clock. */
export function currentAnnualAnchorYear(
  clock: AnnualAnchorClock = createAnnualAnchorClock()
): number {
  return clock.year();
}

export function annualAnchorErrorMessage(error: unknown): string {
  if (error instanceof AnnualAnchorError) return error.message;
  return error instanceof Error ? error.message : String(error);
}
