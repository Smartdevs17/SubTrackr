export interface ICalEventSummary {
  uid?: string;
  summary?: string;
  start?: string;
  end?: string;
  description?: string;
}

export interface ICalFeedResult {
  ics: string;
  events: ICalEventSummary[];
  cacheStatus: 'hit' | 'miss' | 'unknown';
}

export type ICalFetch = (input: string, init?: RequestInit) => Promise<Response>;

function unfoldLines(ics: string): string[] {
  const unfolded: string[] = [];
  for (const line of ics.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && unfolded.length > 0) {
      unfolded[unfolded.length - 1] += line.slice(1);
    } else {
      unfolded.push(line);
    }
  }
  return unfolded;
}

function propertyValue(line: string): string {
  const separator = line.indexOf(':');
  return separator >= 0 ? line.slice(separator + 1) : '';
}

export function parseICalFeed(ics: string): ICalEventSummary[] {
  const events: ICalEventSummary[] = [];
  let current: ICalEventSummary | undefined;

  for (const line of unfoldLines(ics)) {
    if (line === 'BEGIN:VEVENT') {
      current = {};
    } else if (line === 'END:VEVENT') {
      if (current) events.push(current);
      current = undefined;
    } else if (current) {
      if (line.startsWith('UID')) current.uid = propertyValue(line);
      if (line.startsWith('SUMMARY')) current.summary = propertyValue(line);
      if (line.startsWith('DTSTART')) current.start = propertyValue(line);
      if (line.startsWith('DTEND')) current.end = propertyValue(line);
      if (line.startsWith('DESCRIPTION')) current.description = propertyValue(line);
    }
  }

  return events;
}

export async function fetchICalFeed(
  baseUrl: string,
  connectionId: string,
  fetchImpl: ICalFetch = fetch
): Promise<ICalFeedResult> {
  if (!baseUrl.trim()) throw new Error('API base URL is required');
  if (!connectionId.trim()) throw new Error('Calendar connection ID is required');

  const response = await fetchImpl(
    `${baseUrl.replace(/\/$/, '')}/api/v1/calendar/feed.ics/${encodeURIComponent(connectionId)}`,
    { headers: { Accept: 'text/calendar' } }
  );
  if (!response.ok) {
    throw new Error(`Unable to load iCal feed (${response.status})`);
  }

  const ics = await response.text();
  const cacheHeader = response.headers.get('X-SubTrackr-Cache')?.toLowerCase();
  return {
    ics,
    events: parseICalFeed(ics),
    cacheStatus: cacheHeader === 'hit' ? 'hit' : cacheHeader === 'miss' ? 'miss' : 'unknown',
  };
}
