import {
  buildTrialWindowCommand,
  createMobileTrialWindowController,
  DAY_MS,
  describeTrialWindow,
  validateTrialWindowInput,
  type TrialWindowFormValues,
} from '../trial_window';

const NOW = Date.parse('2026-12-19T00:00:00.000Z');
const values: TrialWindowFormValues = {
  subscriptionId: 'sub_1',
  planId: 'plan_1',
  userId: 'user_1',
  durationDays: 7,
};

describe('mobile trial window feature', () => {
  it('builds commands with an explicit clock and no ambient reads', () => {
    expect(buildTrialWindowCommand(values, NOW)).toEqual({
      type: 'START',
      subscriptionId: 'sub_1',
      userId: 'user_1',
      planId: 'plan_1',
      durationDays: 7,
      at: NOW,
    });
    expect(buildTrialWindowCommand(values, NOW, 'CONVERT').type).toBe('CONVERT');
  });

  it('validates a new trial and reports shared denial messages', () => {
    expect(validateTrialWindowInput(values, undefined, NOW)).toEqual({ allowed: true, codes: [] });
    const denied = validateTrialWindowInput({ ...values, durationDays: 0 }, undefined, NOW);
    expect(denied.allowed).toBe(false);
    expect(denied.codes).toContain('INVALID_INPUT');
    expect(denied.message).toContain('invalid');
  });

  it('shares the worker transition guards through one controller', () => {
    const controller = createMobileTrialWindowController();
    const started = controller.dispatch(buildTrialWindowCommand(values, NOW));
    expect(started.ok).toBe(true);
    if (started.ok) {
      expect(started.record.endsAt).toBe(NOW + 7 * DAY_MS);
      expect(describeTrialWindow(started.record, NOW)).toBe('7 days left in trial');
    }
    expect(
      validateTrialWindowInput(values, controller.get('sub_1'), NOW + 8 * DAY_MS, 'CONVERT')
    ).toMatchObject({ allowed: false, codes: ['WINDOW_ENDED'] });
  });
});
