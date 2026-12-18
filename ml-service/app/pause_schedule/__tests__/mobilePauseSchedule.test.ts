import {
  buildPauseScheduleRequest,
  DEFAULT_PAUSE_LIMITS,
  validatePauseScheduleInput,
  type PauseScheduleFormValues,
} from '../../../../apps/mobile/src/features/pause_schedule';

const NOW = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

const values: PauseScheduleFormValues = {
  subscriptionId: 'sub-1',
  days: 14,
  startAt: NOW + 14 * DAY,
  reason: 'travel',
  role: 'admin',
  nextRenewalAt: NOW + 45 * DAY,
};

describe('mobile pause schedule helper', () => {
  it('builds a request with safe defaults', () => {
    expect(buildPauseScheduleRequest(values, 'user-1')).toEqual({
      subscriptionId: 'sub-1',
      userId: 'user-1',
      role: 'admin',
      startAt: NOW + 14 * DAY,
      days: 14,
      reason: 'travel',
      pausesUsedThisYear: 0,
      activePauses: 0,
      nextRenewalAt: NOW + 45 * DAY,
    });
    expect(DEFAULT_PAUSE_LIMITS.maxPausesPerYear).toBe(2);
  });

  it('validates input and returns a user-facing message for denials', () => {
    const request = buildPauseScheduleRequest(values, 'user-1');
    expect(validatePauseScheduleInput(request, NOW)).toEqual({
      allowed: true,
      codes: [],
    });

    const denied = validatePauseScheduleInput({ ...request, days: 2, overlappingPause: true }, NOW);
    expect(denied.allowed).toBe(false);
    expect(denied.codes).toContain('INVALID_DURATION');
    expect(denied.codes).toContain('OVERLAPPING_PAUSE');
    expect(denied.message).toContain('Pause duration');
  });
});
