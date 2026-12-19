export interface StatementTransaction {
  id: string;
  postedAt: string;
  description: string;
  merchant: string;
  amountCents: number;
  currency: string;
}

export interface StatementScrapeViewState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  source?: string;
  transactions: StatementTransaction[];
  selectedIds: string[];
  error?: string;
}

export function createInitialStatementScrapeState(): StatementScrapeViewState {
  return { status: 'idle', transactions: [], selectedIds: [] };
}

export function reduceStatementScrapeState(
  state: StatementScrapeViewState,
  action:
    | { type: 'start'; source: string }
    | { type: 'success'; source: string; transactions: StatementTransaction[] }
    | { type: 'failure'; error: string }
    | { type: 'toggle'; id: string }
    | { type: 'clear' }
): StatementScrapeViewState {
  switch (action.type) {
    case 'start':
      return { ...state, status: 'loading', source: action.source, error: undefined };
    case 'success':
      return {
        status: 'ready',
        source: action.source,
        transactions: action.transactions,
        selectedIds: [],
        error: undefined,
      };
    case 'failure':
      return { ...state, status: 'error', error: action.error };
    case 'toggle': {
      const selected = new Set(state.selectedIds);
      if (selected.has(action.id)) selected.delete(action.id);
      else selected.add(action.id);
      return { ...state, selectedIds: [...selected] };
    }
    case 'clear':
      return createInitialStatementScrapeState();
    default:
      return state;
  }
}

export function formatStatementAmount(amountCents: number, currency: string): string {
  const sign = amountCents < 0 ? '-' : '';
  const abs = Math.abs(amountCents);
  const whole = Math.floor(abs / 100);
  const cents = String(abs % 100).padStart(2, '0');
  return `${sign}${currency.toUpperCase()} ${whole}.${cents}`;
}
