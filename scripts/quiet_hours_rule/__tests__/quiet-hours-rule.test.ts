import {
  evaluateQuietHours,
  DEFAULT_QUIET_HOURS_CONFIG,
  type QuietHoursConfig,
} from '../quiet-hours-rule';

const baseConfig: QuietHoursConfig = {
  tenantId: 'tenant-1',
  enabled: true,
  startTime: '22:00',
  endTime: '06:00',
  timezone: 'UTC',
};

describe('Quiet Hours Rule', () => {
  describe('evaluateQuietHours', () => {
    it('returns disabled reason when quiet hours are disabled', () => {
      const config = { ...baseConfig, enabled: false };
      const result = evaluateQuietHours(config, new Date('2024-01-15T03:00:00Z'));
      expect(result.inQuietHours).toBe(false);
      expect(result.reason).toBe('disabled');
    });

    it('returns within-window when current time is inside the window', () => {
      const result = evaluateQuietHours(baseConfig, new Date('2024-01-15T03:00:00Z'));
      expect(result.inQuietHours).toBe(true);
      expect(result.reason).toBe('within-window');
      expect(result.nowLocal).toBe('03:00');
    });

    it('returns outside-window when current time is before the window starts', () => {
      const result = evaluateQuietHours(baseConfig, new Date('2024-01-15T21:00:00Z'));
      expect(result.inQuietHours).toBe(false);
      expect(result.reason).toBe('outside-window');
      expect(result.nowLocal).toBe('21:00');
    });

    it('returns outside-window when current time is after the window ends', () => {
      const result = evaluateQuietHours(baseConfig, new Date('2024-01-15T07:00:00Z'));
      expect(result.inQuietHours).toBe(false);
      expect(result.reason).toBe('outside-window');
      expect(result.nowLocal).toBe('07:00');
    });

    it('handles overnight windows crossing midnight', () => {
      // At 23:00, inside overnight window 22:00-06:00
      const late = evaluateQuietHours(baseConfig, new Date('2024-01-15T23:00:00Z'));
      expect(late.inQuietHours).toBe(true);

      // At 05:00, still inside overnight window
      const early = evaluateQuietHours(baseConfig, new Date('2024-01-16T05:00:00Z'));
      expect(early.inQuietHours).toBe(true);

      // At 06:00, just outside (end is exclusive)
      const boundary = evaluateQuietHours(baseConfig, new Date('2024-01-16T06:00:00Z'));
      expect(boundary.inQuietHours).toBe(false);
    });

    it('treats start === end as full-day quiet hours', () => {
      const config = { ...baseConfig, startTime: '12:00', endTime: '12:00' };
      const result = evaluateQuietHours(config, new Date('2024-01-15T12:00:00Z'));
      expect(result.inQuietHours).toBe(true);
    });

    it('respects the tenant timezone', () => {
      // America/New_York is UTC-5 (standard) or UTC-4 (DST).
      // 2024-01-15 is standard time (EST, UTC-5).
      // 03:00 UTC = 22:00 EST previous day — inside 22:00-06:00 EST window.
      const config = { ...baseConfig, timezone: 'America/New_York' };
      const result = evaluateQuietHours(config, new Date('2024-01-15T03:00:00Z'));
      expect(result.inQuietHours).toBe(true);
      expect(result.nowLocal).toBe('22:00');
    });

    it('includes tenant id in the evaluation result', () => {
      const config = { ...baseConfig, tenantId: 'tenant-42' };
      const result = evaluateQuietHours(config, new Date('2024-01-15T21:00:00Z'));
      expect(result.tenantId).toBe('tenant-42');
    });
  });

  describe('DEFAULT_QUIET_HOURS_CONFIG', () => {
    it('has quiet hours disabled by default', () => {
      expect(DEFAULT_QUIET_HOURS_CONFIG.enabled).toBe(false);
    });

    it('defaults to a 22:00-06:00 window in UTC', () => {
      expect(DEFAULT_QUIET_HOURS_CONFIG.startTime).toBe('22:00');
      expect(DEFAULT_QUIET_HOURS_CONFIG.endTime).toBe('06:00');
      expect(DEFAULT_QUIET_HOURS_CONFIG.timezone).toBe('UTC');
    });
  });
});
