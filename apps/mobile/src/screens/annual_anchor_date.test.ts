import {
  AnnualAnchorError,
  createAnnualAnchorClock,
  createInitialAnnualAnchorScreenState,
  currentAnnualAnchorYear,
  reduceAnnualAnchorScreenState,
  buildAnnualAnchorInput,
  formatAnnualAnchorForDisplay,
  annualAnchorErrorMessage,
  resolveAnnualAnchorForScreen,
} from './annual_anchor_date';
import type { AnnualAnchorMetric } from '../../../../packages/categorization/annual_anchor_date/index';

const at = '2026-11-30T12:00:00.000Z';
const clock = () => createAnnualAnchorClock(() => new Date(at));
const values = { subscriptionId: 'sub-1', anchorMonth: 12, anchorDay: 1, dueWindowDays: 7 };

describe('annual anchor date screen adapter', () => {
  it('builds input from exactly one clock snapshot', () => {
    const source = jest.fn(() => new Date(at));
    const input = buildAnnualAnchorInput(values, createAnnualAnchorClock(source));
    expect(source).toHaveBeenCalledTimes(1);
    expect(input).toEqual({ ...values, asOf: at });
  });

  it('resolves and formats a due anchor with canonical telemetry', () => {
    const metrics: AnnualAnchorMetric[] = [];
    const anchor = resolveAnnualAnchorForScreen(values, clock(), {
      metric: (entry) => metrics.push(entry),
    });
    expect(anchor).toMatchObject({ anchorDate: '2026-12-01', daysUntil: 1, due: true });
    expect(formatAnnualAnchorForDisplay(anchor)).toBe('December 1, 2026');
    expect(metrics).toEqual([
      { name: 'annual_anchor.due', value: 1, tags: { subscriptionId: 'sub-1', due: 'true' } },
    ]);
  });

  it('exposes an immutable screen state machine', () => {
    const initial = createInitialAnnualAnchorScreenState();
    const loading = reduceAnnualAnchorScreenState(initial, { type: 'preview', observedAt: at });
    expect(loading).toMatchObject({ status: 'loading', observedAt: at });
    expect(initial.status).toBe('idle');

    const anchor = resolveAnnualAnchorForScreen(values, clock());
    const ready = reduceAnnualAnchorScreenState(loading, { type: 'resolved', anchor });
    expect(ready).toMatchObject({ status: 'ready', anchor });

    const failed = reduceAnnualAnchorScreenState(ready, { type: 'failed', error: 'bad month' });
    expect(failed).toMatchObject({ status: 'error', error: 'bad month', anchor: null });
    expect(reduceAnnualAnchorScreenState(failed, { type: 'reset' })).toEqual(initial);
  });

  it('uses the shared clock for the current year and maps typed errors', () => {
    expect(currentAnnualAnchorYear(clock())).toBe(2026);
    expect(() => resolveAnnualAnchorForScreen({ ...values, anchorMonth: 13 }, clock())).toThrow(
      AnnualAnchorError
    );
    expect(annualAnchorErrorMessage(new AnnualAnchorError('INVALID_MONTH', 'bad month'))).toBe(
      'bad month'
    );
    expect(annualAnchorErrorMessage('plain failure')).toBe('plain failure');
  });
});
