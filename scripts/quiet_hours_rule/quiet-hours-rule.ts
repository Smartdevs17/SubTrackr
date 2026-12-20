/**
 * Quiet Hours Rule — determines whether a given tenant is currently inside
 * their configured quiet-hours window, and if so, suppresses notifications.
 *
 * High-volume tenants can configure a daily quiet-hours window (start/end
 * times in a configured timezone). While inside that window, inbound
 * notifications are buffered and delivered after the window closes.
 *
 * This module is intentionally framework-free so it can be used from both the
 * backend (scripts/services) and any frontend context.
 */

export type QuietHoursConfig = {
  /** Tenant identifier. */
  tenantId: string;
  /** Whether quiet hours are enabled for this tenant. */
  enabled: boolean;
  /** Start time in "HH:mm" 24-hour format, local to `timezone`. */
  startTime: string;
  /** End time in "HH:mm" 24-hour format, local to `timezone`. */
  endTime: string;
  /** IANA timezone name, e.g. "America/New_York". */
  timezone: string;
};

export type QuietHoursEvaluation = {
  tenantId: string;
  inQuietHours: boolean;
  reason: 'disabled' | 'within-window' | 'outside-window';
  nowLocal: string; // "HH:mm"
  nextWindowStart?: string;
  nextWindowEnd?: string;
};

/** Parse "HH:mm" into minutes since midnight. */
function parseTime(value: string): number {
  const [hours, minutes] = value.split(':').map(Number);
  if (hours == null || minutes == null || hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    throw new Error(`Invalid time value: ${value}. Expected "HH:mm".`);
  }
  return hours * 60 + minutes;
}

/** Format minutes since midnight as "HH:mm". */
function formatTime(minutes: number): string {
  const h = Math.floor(minutes / 60) % 24;
  const m = minutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/**
 * Evaluate whether the given time (default: now) falls inside the quiet-hours
 * window for the provided config. Handles overnight windows (e.g. 22:00-06:00)
 * where endTime < startTime.
 */
export function evaluateQuietHours(
  config: QuietHoursConfig,
  now: Date = new Date(),
): QuietHoursEvaluation {
  if (!config.enabled) {
    return {
      tenantId: config.tenantId,
      inQuietHours: false,
      reason: 'disabled',
      nowLocal: formatTime(0), // placeholder; disabled means no local time needed
    };
  }

  const startMinutes = parseTime(config.startTime);
  const endMinutes = parseTime(config.endTime);

  // Compute local time in the tenant's timezone.
  const localTime = new Intl.DateTimeFormat('en-US', {
    timeZone: config.timezone,
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  }).format(now);
  const nowMinutes = parseTime(localTime);
  const nowLocal = formatTime(nowMinutes);

  let inQuietHours: boolean;
  if (startMinutes < endMinutes) {
    // Same-day window: start < now < end
    inQuietHours = nowMinutes >= startMinutes && nowMinutes < endMinutes;
  } else if (startMinutes > endMinutes) {
    // Overnight window: now >= start OR now < end
    inQuietHours = nowMinutes >= startMinutes || nowMinutes < endMinutes;
  } else {
    // start === end: full-day quiet hours (24/7)
    inQuietHours = true;
  }

  return {
    tenantId: config.tenantId,
    inQuietHours,
    reason: inQuietHours ? 'within-window' : 'outside-window',
    nowLocal,
  };
}

/** Default config used when no tenant-specific config is available. */
export const DEFAULT_QUIET_HOURS_CONFIG: QuietHoursConfig = {
  tenantId: 'default',
  enabled: false,
  startTime: '22:00',
  endTime: '06:00',
  timezone: 'UTC',
};

export { parseTime, formatTime };
