/**
 * workers/src/jobs/Google_Calendar_push/migrations.ts
 *
 * Issue #2460 — the Google Calendar push expressed as ordered, versioned
 * migration steps over a per-user `CalendarPushState`:
 *
 *   v1 create-renewals-calendar   create the dedicated "SubTrackr renewals" calendar
 *   v2 push-renewal-events        insert one all-day event per renewal, using a
 *                                 stable idempotency key as the Google event id
 *   v3 attach-reminders           attach popup reminders and backfill
 *                                 extendedProperties on every pushed event
 *
 * Every step is re-entrant: a step that failed half-way can be retried without
 * duplicating remote side effects (existing events are detected by id, 409 on
 * insert and 404/410 on delete are treated as success).
 */

import { createHash } from 'crypto';
import { EVENT_TYPE_LABELS } from '../../../../backend/calendar/domain/types';
import {
  GoogleCalendarPushError,
  GoogleCalendarPushErrorCode,
  type CalendarPushState,
  type GoogleCalendarEventInput,
  type MigrationStep,
  type PushedEventRecord,
  type RenewalItem,
} from './types';

export const RENEWALS_CALENDAR_SUMMARY = 'SubTrackr renewals';
export const DEFAULT_REMINDER_MINUTES: readonly number[] = Object.freeze([1440]);

/** HTTP status carried by a client error, if any. */
export function statusOf(error: unknown): number | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  const candidate = error as { status?: unknown; statusCode?: unknown };
  if (typeof candidate.status === 'number') return candidate.status;
  if (typeof candidate.statusCode === 'number') return candidate.statusCode;
  return undefined;
}

/**
 * Stable idempotency key for one renewal occurrence. Lowercase hex is a subset
 * of Google's base32hex event-id alphabet, so the key doubles as the event id.
 */
export function renewalEventKey(userId: string, subscriptionId: string, renewalDate: string): string {
  const digest = createHash('sha256')
    .update(`${userId}|${subscriptionId}|${renewalDate}`)
    .digest('hex');
  return `st${digest.slice(0, 30)}`;
}

function nextDay(isoDate: string): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

function formatAmount(item: RenewalItem): string | undefined {
  if (typeof item.amountMinor !== 'number') return undefined;
  const amount = (item.amountMinor / 100).toFixed(2);
  return item.currency ? `${amount} ${item.currency}` : amount;
}

/**
 * Build the Google event body for a renewal. Without `reminderMinutes` the
 * event uses the calendar's default reminders and only carries its key.
 */
export function buildRenewalEvent(
  item: RenewalItem,
  key: string,
  reminderMinutes?: readonly number[]
): GoogleCalendarEventInput {
  const label = EVENT_TYPE_LABELS[item.eventType ?? 'renewal'];
  const amount = formatAmount(item);
  const event: GoogleCalendarEventInput = {
    summary: `${label}: ${item.name}`,
    description: amount ? `${item.name} renews for ${amount}.` : `${item.name} renews today.`,
    start: { date: item.renewalDate },
    end: { date: nextDay(item.renewalDate) },
    extendedProperties: { private: { subtrackrKey: key } },
  };
  if (reminderMinutes) {
    event.reminders = {
      useDefault: false,
      overrides: reminderMinutes.map((minutes) => ({ method: 'popup' as const, minutes })),
    };
    event.extendedProperties = {
      private: {
        subtrackrKey: key,
        subtrackrSubscriptionId: item.subscriptionId,
        subtrackrRenewalDate: item.renewalDate,
      },
    };
  } else {
    event.reminders = { useDefault: true };
  }
  return event;
}

/** Freeze a step literal while keeping contextual typing for up/down. */
export function defineStep(step: MigrationStep): MigrationStep {
  return Object.freeze(step);
}

function requireCalendarId(state: CalendarPushState, stepId: string): string {
  if (!state.calendarId) {
    throw new GoogleCalendarPushError(
      GoogleCalendarPushErrorCode.PRECONDITION_FAILED,
      `${stepId} requires a calendarId (apply create-renewals-calendar first)`,
      { stepId, userId: state.userId }
    );
  }
  return state.calendarId;
}

function findRenewal(state: CalendarPushState, record: PushedEventRecord): RenewalItem | undefined {
  return state.renewals.find(
    (item) => item.subscriptionId === record.subscriptionId && item.renewalDate === record.renewalDate
  );
}

/** v1: create the dedicated "SubTrackr renewals" calendar. */
export const createRenewalsCalendarStep: MigrationStep = defineStep({
  id: 'create-renewals-calendar',
  version: 1,
  description: `Create the dedicated "${RENEWALS_CALENDAR_SUMMARY}" Google calendar`,
  async up(state, ctx) {
    if (state.calendarId) return state;
    const created = await ctx.client.insertCalendar({
      summary: RENEWALS_CALENDAR_SUMMARY,
      timeZone: state.timeZone,
    });
    return { ...state, calendarId: created.id };
  },
  async down(state, ctx) {
    if (!state.calendarId) return state;
    try {
      await ctx.client.deleteCalendar(state.calendarId);
    } catch (error) {
      const status = statusOf(error);
      if (status !== 404 && status !== 410) throw error;
    }
    const next = { ...state };
    delete next.calendarId;
    return next;
  },
});

/** v2: push one all-day event per renewal, keyed by a stable idempotency key. */
export const pushRenewalEventsStep: MigrationStep = defineStep({
  id: 'push-renewal-events',
  version: 2,
  description: 'Push renewal events with stable idempotency keys',
  async up(state, ctx) {
    const calendarId = requireCalendarId(state, 'push-renewal-events');
    const existing = new Set((await ctx.client.listEvents(calendarId)).map((event) => event.id));
    const pushed: Record<string, PushedEventRecord> = { ...state.pushed };
    for (const item of state.renewals) {
      const key = renewalEventKey(state.userId, item.subscriptionId, item.renewalDate);
      if (pushed[key]) continue;
      if (!existing.has(key)) {
        try {
          await ctx.client.insertEvent(calendarId, { ...buildRenewalEvent(item, key), id: key });
        } catch (error) {
          // 409: an earlier, interrupted attempt already created this event.
          if (statusOf(error) !== 409) throw error;
        }
      }
      pushed[key] = {
        eventId: key,
        subscriptionId: item.subscriptionId,
        renewalDate: item.renewalDate,
        remindersAttached: false,
      };
    }
    return { ...state, pushed };
  },
  async down(state, ctx) {
    const calendarId = requireCalendarId(state, 'push-renewal-events');
    for (const record of Object.keys(state.pushed).map((key) => state.pushed[key])) {
      try {
        await ctx.client.deleteEvent(calendarId, record.eventId);
      } catch (error) {
        const status = statusOf(error);
        if (status !== 404 && status !== 410) throw error;
      }
    }
    return { ...state, pushed: {} };
  },
});

/** v3: attach reminders and backfill extendedProperties on pushed events. */
export const attachRemindersStep: MigrationStep = defineStep({
  id: 'attach-reminders',
  version: 3,
  description: 'Attach popup reminders and backfill extendedProperties on pushed events',
  async up(state, ctx) {
    const calendarId = requireCalendarId(state, 'attach-reminders');
    const minutes = state.reminderMinutesBefore ?? DEFAULT_REMINDER_MINUTES;
    const pushed: Record<string, PushedEventRecord> = { ...state.pushed };
    for (const key of Object.keys(pushed)) {
      const record = pushed[key];
      if (record.remindersAttached) continue;
      const item = findRenewal(state, record);
      if (!item) {
        ctx.logger.warn('google_calendar_push.reminders.orphaned_event', { key, userId: state.userId });
        continue;
      }
      await ctx.client.updateEvent(calendarId, record.eventId, buildRenewalEvent(item, key, minutes));
      pushed[key] = { ...record, remindersAttached: true };
    }
    return { ...state, pushed };
  },
  async down(state, ctx) {
    const calendarId = requireCalendarId(state, 'attach-reminders');
    const pushed: Record<string, PushedEventRecord> = { ...state.pushed };
    for (const key of Object.keys(pushed)) {
      const record = pushed[key];
      if (!record.remindersAttached) continue;
      const item = findRenewal(state, record);
      if (item) await ctx.client.updateEvent(calendarId, record.eventId, buildRenewalEvent(item, key));
      pushed[key] = { ...record, remindersAttached: false };
    }
    return { ...state, pushed };
  },
});

/** Built-in steps in version order. */
export const GOOGLE_CALENDAR_PUSH_MIGRATIONS: readonly MigrationStep[] = Object.freeze([
  createRenewalsCalendarStep,
  pushRenewalEventsStep,
  attachRemindersStep,
]);
