/**
 * Weekly digest web view-model adapter (issue #2437).
 *
 * The digest domain lives in `packages/subscriptions/weekly_digest.ts`.
 * This module only maps domain results into an immutable view state and
 * formats them for display; it performs no I/O and imports no UI framework.
 */

import type {
  CurrencyTotal,
  DigestEntry,
  WeeklyDigest,
  WeeklyDigestWindow,
} from '../../../../packages/subscriptions/weekly_digest';

export {
  buildWeeklyDigest,
  weekWindow,
  weeklyDigestId,
  WeeklyDigestError,
  type CurrencyTotal,
  type DigestEntry,
  type DigestSubscription,
  type WeeklyDigest,
  type WeeklyDigestOptions,
  type WeeklyDigestWindow,
} from '../../../../packages/subscriptions/weekly_digest';

export type WeeklyDigestStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface WeeklyDigestViewState {
  status: WeeklyDigestStatus;
  digest: WeeklyDigest | null;
  selectedCurrency: string | null;
  error: string | null;
}

export type WeeklyDigestAction =
  | { type: 'load' }
  | { type: 'success'; digest: WeeklyDigest }
  | { type: 'failure'; error: string }
  | { type: 'select-currency'; currency: string | null }
  | { type: 'clear' };

export function createInitialWeeklyDigestState(): WeeklyDigestViewState {
  return { status: 'idle', digest: null, selectedCurrency: null, error: null };
}

export function reduceWeeklyDigestState(
  state: WeeklyDigestViewState,
  action: WeeklyDigestAction
): WeeklyDigestViewState {
  switch (action.type) {
    case 'load':
      return { ...state, status: 'loading', error: null };
    case 'success':
      return {
        status: 'ready',
        digest: action.digest,
        selectedCurrency: null,
        error: null,
      };
    case 'failure':
      return { ...state, status: 'error', error: action.error };
    case 'select-currency':
      return { ...state, selectedCurrency: action.currency };
    case 'clear':
      return createInitialWeeklyDigestState();
    default:
      return state;
  }
}

/** Entries for the selected currency, or every entry when no filter is set. */
export function visibleDigestEntries(state: WeeklyDigestViewState): DigestEntry[] {
  if (!state.digest) return [];
  const { entries } = state.digest;
  if (!state.selectedCurrency) return entries;
  return entries.filter((entry) => entry.currency === state.selectedCurrency);
}

/** Totals for the selected currency, or all currency totals when unfiltered. */
export function visibleCurrencyTotals(state: WeeklyDigestViewState): CurrencyTotal[] {
  if (!state.digest) return [];
  const { totals } = state.digest;
  if (!state.selectedCurrency) return totals;
  return totals.filter((total) => total.currency === state.selectedCurrency);
}

export function formatDigestAmount(amount: number, currency: string): string {
  const sign = amount < 0 ? '-' : '';
  const fixed = Math.abs(amount).toFixed(2);
  return `${sign}${currency.toUpperCase()} ${fixed}`;
}

/** Human-readable, UTC-based week range used in the digest heading. */
export function formatWeekRange(window: WeeklyDigestWindow): string {
  const start = window.weekStart.slice(0, 10);
  const end = new Date(Date.parse(window.weekEndExclusive) - 1).toISOString().slice(0, 10);
  return `${start} – ${end}`;
}
