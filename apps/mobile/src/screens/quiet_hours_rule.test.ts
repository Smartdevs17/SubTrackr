import {
  buildQuietHoursInput,
  createInitialQuietHoursScreenState,
  evaluateQuietHoursForScreen,
  quietHoursErrorMessage,
  quietHoursReasonLabel,
  quietHoursStatusLabel,
  reduceQuietHoursScreenState,
  type QuietHoursFormValues,
} from './quiet_hours_rule';

// 14:30 UTC — outside a 22:00–06:00 window, inside a 10:00–18:00 window
const NOW = new Date('2026-12-21T14:30:00.000Z');

const outsideValues: QuietHoursFormValues = {
  tenantId: 'tenant-1',
  startTime: '22:00',
  endTime: '06:00',
  timezone: 'UTC',
  enabled: true,
};

const insideValues: QuietHoursFormValues = {
  tenantId: 'tenant-1',
  startTime: '10:00',
  endTime: '18:00',
  timezone: 'UTC',
  enabled: true,
};

const disabledValues: QuietHoursFormValues = {
  ...outsideValues,
  enabled: false,
};

describe('quiet hours rule mobile screen adapter', () => {
  it('builds a QuietHoursConfig from form values', () => {
    const config = buildQuietHoursInput(outsideValues);
    expect(config.tenantId).toBe('tenant-1');
    expect(config.startTime).toBe('22:00');
    expect(config.enabled).toBe(true);
  });

  it('evaluates outside the quiet hours window', () => {
    const evaluation = evaluateQuietHoursForScreen(outsideValues, NOW);
    expect(evaluation.inQuietHours).toBe(false);
    expect(evaluation.reason).toBe('outside-window');
  });

  it('evaluates inside the quiet hours window', () => {
    const evaluation = evaluateQuietHoursForScreen(insideValues, NOW);
    expect(evaluation.inQuietHours).toBe(true);
    expect(evaluation.reason).toBe('within-window');
  });

  it('evaluates disabled config as not in quiet hours', () => {
    const evaluation = evaluateQuietHoursForScreen(disabledValues, NOW);
    expect(evaluation.inQuietHours).toBe(false);
    expect(evaluation.reason).toBe('disabled');
  });

  it('runs the state machine through the full lifecycle', () => {
    const initial = createInitialQuietHoursScreenState();
    expect(initial.status).toBe('idle');

    const checking = reduceQuietHoursScreenState(initial, { type: 'check' });
    expect(checking.status).toBe('checking');
    expect(initial.status).toBe('idle'); // immutable

    const evaluation = evaluateQuietHoursForScreen(outsideValues, NOW);
    const checkedAt = NOW.toISOString();
    const allowed = reduceQuietHoursScreenState(checking, {
      type: 'evaluated',
      evaluation,
      checkedAt,
    });
    expect(allowed.status).toBe('allowed');
    expect(allowed.evaluation).toBe(evaluation);
    expect(allowed.checkedAt).toBe(checkedAt);

    expect(reduceQuietHoursScreenState(allowed, { type: 'reset' })).toEqual(initial);
  });

  it('transitions to blocked when inside quiet hours', () => {
    const initial = createInitialQuietHoursScreenState();
    const evaluation = evaluateQuietHoursForScreen(insideValues, NOW);
    const state = reduceQuietHoursScreenState(
      reduceQuietHoursScreenState(initial, { type: 'check' }),
      { type: 'evaluated', evaluation, checkedAt: NOW.toISOString() },
    );
    expect(state.status).toBe('blocked');
  });

  it('transitions to error on failure', () => {
    const state = reduceQuietHoursScreenState(
      createInitialQuietHoursScreenState(),
      { type: 'failed', error: 'invalid timezone' },
    );
    expect(state.status).toBe('error');
    expect(state.error).toBe('invalid timezone');
  });

  it('provides human-readable status and reason labels', () => {
    expect(quietHoursStatusLabel('blocked')).toContain('suppressed');
    expect(quietHoursStatusLabel('allowed')).toContain('allowed');
    expect(quietHoursStatusLabel('idle')).toBe('Not checked');
    expect(quietHoursReasonLabel('within-window')).toContain('window');
    expect(quietHoursReasonLabel('disabled')).toContain('disabled');
  });

  it('extracts message from error values', () => {
    expect(quietHoursErrorMessage(new Error('bad tz'))).toBe('bad tz');
    expect(quietHoursErrorMessage('raw string')).toBe('raw string');
  });
});
