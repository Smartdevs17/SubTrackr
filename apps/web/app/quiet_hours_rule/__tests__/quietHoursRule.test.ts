import {
  createQuietHoursRuleController,
  type QuietHoursConfig,
} from '../index';

// Fixed test clock: 14:30 UTC on 2026-12-21 (Monday)
const NOW_ISO = '2026-12-21T14:30:00.000Z';
const fixedNow = () => new Date(NOW_ISO);

const enabledConfig: QuietHoursConfig = {
  tenantId: 'tenant-1',
  enabled: true,
  startTime: '22:00',
  endTime: '06:00',
  timezone: 'UTC',
};

const disabledConfig: QuietHoursConfig = {
  ...enabledConfig,
  enabled: false,
};

// A config where current time (14:30 UTC) IS within quiet hours (10:00–18:00)
const insideConfig: QuietHoursConfig = {
  tenantId: 'tenant-1',
  enabled: true,
  startTime: '10:00',
  endTime: '18:00',
  timezone: 'UTC',
};

describe('createQuietHoursRuleController', () => {
  describe('checkQuietHours', () => {
    it('returns outside-window for time outside the window', () => {
      const ctrl = createQuietHoursRuleController({ now: fixedNow });
      const result = ctrl.checkQuietHours(enabledConfig);

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.data.inQuietHours).toBe(false);
      expect(result.data.reason).toBe('outside-window');
    });

    it('returns within-window when the current time is inside quiet hours', () => {
      const ctrl = createQuietHoursRuleController({ now: fixedNow });
      const result = ctrl.checkQuietHours(insideConfig);

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.data.inQuietHours).toBe(true);
      expect(result.data.reason).toBe('within-window');
    });

    it('returns disabled reason when quiet hours are turned off', () => {
      const ctrl = createQuietHoursRuleController({ now: fixedNow });
      const result = ctrl.checkQuietHours(disabledConfig);

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.data.inQuietHours).toBe(false);
      expect(result.data.reason).toBe('disabled');
    });

    it('returns ok:false for an empty tenantId', () => {
      const ctrl = createQuietHoursRuleController({ now: fixedNow });
      const result = ctrl.checkQuietHours({ ...enabledConfig, tenantId: '' });

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('expected error');
      expect(result.field).toBe('tenantId');
    });

    it('returns ok:false for a malformed startTime', () => {
      const ctrl = createQuietHoursRuleController({ now: fixedNow });
      const result = ctrl.checkQuietHours({ ...enabledConfig, startTime: 'bad' });

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('expected error');
      expect(result.field).toBe('startTime');
    });

    it('emits observability on each check', () => {
      const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
      const metrics = { increment: jest.fn() };
      const ctrl = createQuietHoursRuleController({ now: fixedNow, logger, metrics });

      ctrl.checkQuietHours(enabledConfig);

      expect(logger.info).toHaveBeenCalledWith(
        'quiet_hours_rule.checked',
        expect.objectContaining({ tenantId: 'tenant-1', inQuietHours: false }),
      );
      expect(metrics.increment).toHaveBeenCalledWith(
        'quiet_hours_rule.checked_total',
        1,
        { inQuietHours: 'false' },
      );
    });
  });

  describe('scheduleRetry', () => {
    it('schedules a retry when outside quiet hours', () => {
      const ctrl = createQuietHoursRuleController({ now: fixedNow });
      const result = ctrl.scheduleRetry(enabledConfig, 1, { baseDelayMs: 60_000 });

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.data.attempt).toBe(1);
      expect(result.data.retryAfterMs).toBeGreaterThan(new Date(NOW_ISO).getTime());
      expect(typeof result.data.retryAfterIso).toBe('string');
    });

    it('applies a longer delay when inside quiet hours', () => {
      const ctrl = createQuietHoursRuleController({ now: fixedNow });
      const outsideResult = ctrl.scheduleRetry(enabledConfig, 1, { baseDelayMs: 60_000 });
      const insideResult = ctrl.scheduleRetry(insideConfig, 1, { baseDelayMs: 60_000 });

      if (!outsideResult.ok || !insideResult.ok) throw new Error('expected ok');
      expect(insideResult.data.retryAfterMs).toBeGreaterThanOrEqual(outsideResult.data.retryAfterMs);
    });

    it('returns ok:false when maxAttempts is exceeded', () => {
      const ctrl = createQuietHoursRuleController({ now: fixedNow });
      const result = ctrl.scheduleRetry(enabledConfig, 6, { maxAttempts: 5 });

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('expected error');
      expect(result.error).toMatch(/Max retry attempts/);
    });

    it('returns ok:false for a non-positive attempt number', () => {
      const ctrl = createQuietHoursRuleController({ now: fixedNow });
      const result = ctrl.scheduleRetry(enabledConfig, 0);

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('expected error');
      expect(result.field).toBe('attempt');
    });
  });

  describe('listWindows', () => {
    it('returns the active window when quiet hours are enabled', () => {
      const ctrl = createQuietHoursRuleController({ now: fixedNow });
      const result = ctrl.listWindows(enabledConfig);

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.data).toEqual({
        enabled: true,
        start: '22:00',
        end: '06:00',
        timezone: 'UTC',
      });
    });

    it('returns null when quiet hours are disabled', () => {
      const ctrl = createQuietHoursRuleController({ now: fixedNow });
      const result = ctrl.listWindows(disabledConfig);

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.data).toBeNull();
    });
  });
});
