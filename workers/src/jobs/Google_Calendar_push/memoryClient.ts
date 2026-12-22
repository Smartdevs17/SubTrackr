/**
 * workers/src/jobs/Google_Calendar_push/memoryClient.ts
 *
 * Deterministic in-memory `GoogleCalendarClient` for tests and the CLI
 * `--sandbox` rehearsal mode. It mimics the Google responses the steps care
 * about: 409 on duplicate event ids and 404 on unknown calendars/events.
 */

import type { GoogleCalendarClient, GoogleCalendarEvent, GoogleCalendarEventInput } from './types';

export interface InMemoryCalendarCall {
  method: keyof GoogleCalendarClient;
  args: unknown[];
}

export interface InMemoryGoogleCalendarClient extends GoogleCalendarClient {
  readonly calls: InMemoryCalendarCall[];
  /** calendarId -> eventId -> event */
  readonly calendars: Map<string, Map<string, GoogleCalendarEvent>>;
}

function httpError(status: number, message: string): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function createInMemoryGoogleCalendarClient(): InMemoryGoogleCalendarClient {
  const calls: InMemoryCalendarCall[] = [];
  const calendars = new Map<string, Map<string, GoogleCalendarEvent>>();
  let calendarSeq = 0;
  let eventSeq = 0;

  function calendar(calendarId: string): Map<string, GoogleCalendarEvent> {
    const found = calendars.get(calendarId);
    if (!found) throw httpError(404, `calendar not found: ${calendarId}`);
    return found;
  }

  return {
    calls,
    calendars,
    async insertCalendar(input: { summary: string; timeZone?: string }) {
      calls.push({ method: 'insertCalendar', args: [input] });
      calendarSeq += 1;
      const id = `cal-${calendarSeq}`;
      calendars.set(id, new Map());
      return { id };
    },
    async deleteCalendar(calendarId: string) {
      calls.push({ method: 'deleteCalendar', args: [calendarId] });
      calendar(calendarId);
      calendars.delete(calendarId);
    },
    async listEvents(calendarId: string) {
      calls.push({ method: 'listEvents', args: [calendarId] });
      return Array.from(calendar(calendarId).values()).map(clone);
    },
    async insertEvent(calendarId: string, event: GoogleCalendarEventInput) {
      calls.push({ method: 'insertEvent', args: [calendarId, event] });
      const events = calendar(calendarId);
      eventSeq += 1;
      const id = event.id ?? `evt-${eventSeq}`;
      if (events.has(id)) throw httpError(409, `event already exists: ${id}`);
      const stored: GoogleCalendarEvent = { ...clone(event), id };
      events.set(id, stored);
      return clone(stored);
    },
    async updateEvent(calendarId: string, eventId: string, event: GoogleCalendarEventInput) {
      calls.push({ method: 'updateEvent', args: [calendarId, eventId, event] });
      const events = calendar(calendarId);
      if (!events.has(eventId)) throw httpError(404, `event not found: ${eventId}`);
      const stored: GoogleCalendarEvent = { ...clone(event), id: eventId };
      events.set(eventId, stored);
      return clone(stored);
    },
    async deleteEvent(calendarId: string, eventId: string) {
      calls.push({ method: 'deleteEvent', args: [calendarId, eventId] });
      const events = calendar(calendarId);
      if (!events.delete(eventId)) throw httpError(404, `event not found: ${eventId}`);
    },
  };
}
