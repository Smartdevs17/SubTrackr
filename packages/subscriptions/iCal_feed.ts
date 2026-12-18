import { createHash } from 'crypto';

export const ICAL_CRLF = '\r\n';
export const DEFAULT_ICAL_PROD_ID = '-//SubTrackr//Subscription Renewals//EN';
export const DEFAULT_ICAL_CALENDAR_NAME = 'SubTrackr renewals';

export interface SubscriptionRenewal {
  id: string;
  name: string;
  renewsAt: Date | string | number;
  amount?: number;
  currency?: string;
  billingCycle?: string;
  description?: string;
  status?: string;
}

export interface ICalFeedOptions {
  calendarName?: string;
  prodId?: string;
  now?: Date | string | number;
  eventDurationMinutes?: number;
  alarmMinutesBefore?: number;
}

export interface ICalEvent {
  uid: string;
  summary: string;
  description?: string;
  start: Date;
  end: Date;
  stamp: Date;
}

export interface ICalFeedResult {
  ical: string;
  etag: string;
  eventCount: number;
  generatedAt: string;
}

export interface ICalValidationResult {
  valid: boolean;
  errors: string[];
}

export type ICalFeedErrorCode = 'INVALID_DATE' | 'INVALID_SUBSCRIPTION' | 'INVALID_OPTIONS';

export class ICalFeedError extends Error {
  readonly code: ICalFeedErrorCode;

  constructor(code: ICalFeedErrorCode, message: string) {
    super(message);
    this.name = 'ICalFeedError';
    this.code = code;
  }
}

function toDate(value: Date | string | number, field: string): Date {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new ICalFeedError('INVALID_DATE', `${field} must be a valid date`);
  }
  return date;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

export function formatICalDate(value: Date | string | number): string {
  const date = toDate(value, 'date');
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  );
}

export function escapeICalText(value: string): string {
  return String(value)
    .replace(/\r\n?/g, '\n')
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

export function foldICalLine(line: string, maxOctets = 75): string {
  if (Buffer.byteLength(line, 'utf8') <= maxOctets) {
    return line;
  }
  const folded: string[] = [];
  let current = '';
  let bytes = 0;
  for (const character of line) {
    const size = Buffer.byteLength(character, 'utf8');
    const limit = maxOctets - (folded.length === 0 ? 0 : 1);
    if (bytes + size > limit && current.length > 0) {
      folded.push(current);
      current = character;
      bytes = size;
    } else {
      current += character;
      bytes += size;
    }
  }
  if (current.length > 0) {
    folded.push(current);
  }
  return folded.join(`${ICAL_CRLF} `);
}

function stableUid(id: string, calendarName: string): string {
  const digest = createHash('sha256').update(`${calendarName}:${id}`).digest('hex').slice(0, 24);
  return `${digest}@subtrackr`;
}

function describeRenewal(subscription: SubscriptionRenewal): string {
  const parts: string[] = [];
  if (subscription.amount !== undefined && subscription.currency) {
    parts.push(`${subscription.currency} ${subscription.amount.toFixed(2)}`);
  } else if (subscription.amount !== undefined) {
    parts.push(String(subscription.amount));
  }
  if (subscription.billingCycle) {
    parts.push(subscription.billingCycle);
  }
  if (subscription.description) {
    parts.push(subscription.description);
  }
  return parts.join(' - ');
}

export function buildSubscriptionEvents(
  subscriptions: readonly SubscriptionRenewal[],
  options: ICalFeedOptions = {}
): ICalEvent[] {
  const calendarName = options.calendarName ?? DEFAULT_ICAL_CALENDAR_NAME;
  const durationMinutes = options.eventDurationMinutes ?? 30;
  if (!Number.isFinite(durationMinutes) || durationMinutes <= 0) {
    throw new ICalFeedError('INVALID_OPTIONS', 'eventDurationMinutes must be positive');
  }
  const stamp = toDate(options.now ?? new Date(0), 'now');

  return subscriptions.map((subscription) => {
    if (!subscription || typeof subscription.id !== 'string' || subscription.id.length === 0) {
      throw new ICalFeedError('INVALID_SUBSCRIPTION', 'A subscription id is required');
    }
    if (typeof subscription.name !== 'string' || subscription.name.length === 0) {
      throw new ICalFeedError('INVALID_SUBSCRIPTION', 'A subscription name is required');
    }
    const start = toDate(subscription.renewsAt, 'renewsAt');
    return {
      uid: stableUid(subscription.id, calendarName),
      summary: `${subscription.name} renewal`,
      description: describeRenewal(subscription),
      start,
      end: new Date(start.getTime() + durationMinutes * 60_000),
      stamp,
    };
  });
}

export function buildICalendar(
  events: readonly ICalEvent[],
  options: ICalFeedOptions = {}
): string {
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:${options.prodId ?? DEFAULT_ICAL_PROD_ID}`,
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeICalText(options.calendarName ?? DEFAULT_ICAL_CALENDAR_NAME)}`,
    'X-WR-TIMEZONE:UTC',
  ];

  for (const event of events) {
    lines.push(
      'BEGIN:VEVENT',
      `UID:${event.uid}`,
      `DTSTAMP:${formatICalDate(event.stamp)}`,
      `DTSTART:${formatICalDate(event.start)}`,
      `DTEND:${formatICalDate(event.end)}`,
      `SUMMARY:${escapeICalText(event.summary)}`
    );
    if (event.description) {
      lines.push(`DESCRIPTION:${escapeICalText(event.description)}`);
    }
    lines.push('STATUS:CONFIRMED', 'TRANSP:OPAQUE');
    if (options.alarmMinutesBefore !== undefined && options.alarmMinutesBefore > 0) {
      lines.push(
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        `DESCRIPTION:${escapeICalText(event.summary)}`,
        `TRIGGER:-PT${Math.floor(options.alarmMinutesBefore)}M`,
        'END:VALARM'
      );
    }
    lines.push('END:VEVENT');
  }

  lines.push('END:VCALENDAR');
  return `${lines.map((line) => foldICalLine(line)).join(ICAL_CRLF)}${ICAL_CRLF}`;
}

export function buildSubscriptionFeed(
  subscriptions: readonly SubscriptionRenewal[],
  options: ICalFeedOptions = {}
): ICalFeedResult {
  const eligible = subscriptions.filter(
    (subscription) => subscription && subscription.status !== 'cancelled'
  );
  const events = buildSubscriptionEvents(eligible, options);
  const ical = buildICalendar(events, options);
  return {
    ical,
    etag: createHash('sha256').update(ical).digest('hex'),
    eventCount: events.length,
    generatedAt: formatICalDate(options.now ?? new Date(0)),
  };
}

export function validateICalFeed(ical: string): ICalValidationResult {
  const errors: string[] = [];
  const lines = ical.split(/\r?\n/);
  if (lines[0] !== 'BEGIN:VCALENDAR') {
    errors.push('Missing BEGIN:VCALENDAR');
  }
  if (lines[lines.length - 2] !== 'END:VCALENDAR' && lines[lines.length - 1] !== 'END:VCALENDAR') {
    errors.push('Missing END:VCALENDAR');
  }
  if (!lines.includes('VERSION:2.0')) {
    errors.push('Missing VERSION:2.0');
  }
  const starts = lines.filter((line) => line === 'BEGIN:VEVENT').length;
  const ends = lines.filter((line) => line === 'END:VEVENT').length;
  if (starts !== ends) {
    errors.push('Unbalanced VEVENT blocks');
  }
  for (const required of ['UID:', 'DTSTAMP:', 'DTSTART:', 'SUMMARY:']) {
    if (!lines.some((line) => line.startsWith(required))) {
      errors.push(`Missing ${required.slice(0, -1)} in at least one event`);
    }
  }
  return { valid: errors.length === 0 && starts > 0, errors };
}
