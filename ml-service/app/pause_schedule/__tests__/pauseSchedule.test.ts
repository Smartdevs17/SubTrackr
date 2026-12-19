import {
  createPauseScheduleService,
  DEFAULT_PAUSE_LIMITS,
  evaluatePauseSchedule,
  PAUSE_LOG_GENESIS_HASH,
  PauseDecisionLog,
  type PauseScheduleEvent,
  type PauseScheduleRequest,
} from '../index';

const NOW = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

const validRequest: PauseScheduleRequest = {
  subscriptionId: 'sub-1',
  userId: 'user-1',
  role: 'owner',
  startAt: NOW + 14 * DAY,
  days: 14,
  reason: 'financial',
  pausesUsedThisYear: 0,
  activePauses: 0,
  nextRenewalAt: NOW + 45 * DAY,
};

describe('pause schedule policy', () => {
  it('allows a compliant schedule', () => {
    const decision = evaluatePauseSchedule(validRequest, DEFAULT_PAUSE_LIMITS, NOW);
    expect(decision).toMatchObject({ allowed: true, code: 'ALLOWED', codes: [], messages: [] });
    expect(decision.evaluatedAt).toBe(NOW);
  });

  it('reports every applicable restriction', () => {
    const cases: Array<[Partial<PauseScheduleRequest>, string]> = [
      [{ days: 3 }, 'INVALID_DURATION'],
      [{ days: 120 }, 'INVALID_DURATION'],
      [{ role: 'member' }, 'INVALID_ROLE'],
      [{ reason: 'other' }, 'INVALID_REASON'],
      [{ startAt: NOW - DAY }, 'PAST_START'],
      [{ nextRenewalAt: NOW + 15 * DAY }, 'TOO_CLOSE_TO_RENEWAL'],
      [{ pausesUsedThisYear: 2 }, 'PAUSE_LIMIT_REACHED'],
      [{ overlappingPause: true }, 'OVERLAPPING_PAUSE'],
    ];
    for (const [override, code] of cases) {
      const decision = evaluatePauseSchedule({ ...validRequest, ...override }, undefined, NOW);
      expect(decision.codes).toContain(code);
      expect(decision.messages.length).toBeGreaterThan(0);
    }
    expect(evaluatePauseSchedule(null as never, undefined, NOW).codes).toContain(
      'INVALID_INPUT',
    );
  });
});

describe('pause decision log', () => {
  it('records allowed and denied decisions with a verifiable chain', () => {
    const log = new PauseDecisionLog();
    const events: PauseScheduleEvent[] = [];
    const service = createPauseScheduleService({
      log,
      now: () => NOW,
      onEvent: (event) => events.push(event),
    });

    const allowed = service.evaluateAndRecord(validRequest);
    const denied = service.evaluateAndRecord({ ...validRequest, reason: 'other' });

    expect(allowed.decision.allowed).toBe(true);
    expect(denied.decision.codes).toContain('INVALID_REASON');
    expect(denied.entry.prevHash).toBe(allowed.entry.hash);
    expect(log.getChain()[0].prevHash).toBe(PAUSE_LOG_GENESIS_HASH);
    expect(log.verify()).toEqual({ valid: true, firstInvalidIndex: null });
    expect(events.map((event) => event.type)).toEqual(['allowed', 'denied']);
    expect(service.getMetrics()).toEqual({ evaluated: 2, allowed: 1, denied: 1 });

    log.getChain()[1].codes.push('INVALID_ROLE');
    expect(log.verify()).toEqual({ valid: false, firstInvalidIndex: 1 });
    service.resetMetrics();
    expect(service.getMetrics().evaluated).toBe(0);
  });
});
