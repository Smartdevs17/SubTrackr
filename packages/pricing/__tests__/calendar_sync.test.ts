import {
  syncCalendar,
  logSyncResult,
  MemoryCalendarStore,
  type CalendarEvent,
  type CalendarSyncProvider,
  type CalendarSyncResult,
} from '../calendar_sync';

const makeEvent = (overrides: Partial<CalendarEvent> = {}): CalendarEvent => ({
  id: 'evt-1',
  tenantId: 'tenant-1',
  title: 'Standup',
  startsAt: '2024-01-15T09:00:00Z',
  endsAt: '2024-01-15T09:30:00Z',
  source: 'manual',
  ...overrides,
});

const makeProvider = (events: CalendarEvent[], shouldFail = false): CalendarSyncProvider => ({
  name: 'google',
  fetchEvents: async (tenantId: string) => {
    if (shouldFail) throw new Error('Provider unavailable');
    return events.filter((e) => e.tenantId === tenantId);
  },
});

describe('Calendar Sync', () => {
  describe('syncCalendar', () => {
    it('syncs events successfully and persists result', async () => {
      const store = new MemoryCalendarStore();
      const provider = makeProvider([makeEvent()]);
      const now = new Date('2024-01-15T10:00:00Z');

      const result = await syncCalendar('tenant-1', provider, store, now);

      expect(result.status).toBe('synced');
      expect(result.eventCount).toBe(1);
      expect(result.events[0].id).toBe('evt-1');
      expect(result.lastSyncedAt).toBe('2024-01-15T10:00:00Z');
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);

      const stored = await store.getLastSync('tenant-1');
      expect(stored?.status).toBe('synced');
      expect(stored?.eventCount).toBe(1);
    });

    it('degrades gracefully when provider fails and last sync exists', async () => {
      const store = new MemoryCalendarStore();
      const firstProvider = makeProvider([makeEvent()]);
      await syncCalendar('tenant-1', firstProvider, store, new Date('2024-01-15T09:00:00Z'));

      const failingProvider = makeProvider([], true);
      const result = await syncCalendar('tenant-1', failingProvider, store, new Date('2024-01-15T10:00:00Z'));

      expect(result.status).toBe('degraded');
      expect(result.eventCount).toBe(1); // last-known events preserved
      expect(result.degradedReason).toContain('Provider unavailable');
      expect(result.provider).toBe('google');
    });

    it('returns error when provider fails and no last sync exists', async () => {
      const store = new MemoryCalendarStore();
      const failingProvider = makeProvider([], true);
      const result = await syncCalendar('tenant-1', failingProvider, store);

      expect(result.status).toBe('error');
      expect(result.eventCount).toBe(0);
      expect(result.events).toHaveLength(0);
      expect(result.degradedReason).toContain('Provider unavailable');
    });

    it('handles empty event list as synced', async () => {
      const store = new MemoryCalendarStore();
      const provider = makeProvider([]);
      const result = await syncCalendar('tenant-1', provider, store);

      expect(result.status).toBe('synced');
      expect(result.eventCount).toBe(0);
      expect(result.events).toHaveLength(0);
    });

    it('filters events by tenant id', async () => {
      const store = new MemoryCalendarStore();
      const provider = makeProvider([
        makeEvent({ id: 'evt-1', tenantId: 'tenant-1' }),
        makeEvent({ id: 'evt-2', tenantId: 'tenant-2' }),
      ]);
      const result = await syncCalendar('tenant-1', provider, store);

      expect(result.eventCount).toBe(1);
      expect(result.events[0].tenantId).toBe('tenant-1');
    });

    it('persists degraded result to store', async () => {
      const store = new MemoryCalendarStore();
      const firstProvider = makeProvider([makeEvent()]);
      await syncCalendar('tenant-1', firstProvider, store, new Date('2024-01-15T09:00:00Z'));

      const failingProvider = makeProvider([], true);
      await syncCalendar('tenant-1', failingProvider, store, new Date('2024-01-15T10:00:00Z'));

      const stored = await store.getLastSync('tenant-1');
      expect(stored?.status).toBe('degraded');
      expect(stored?.degradedReason).toBeDefined();
    });
  });

  describe('logSyncResult', () => {
    it('logs synced result at info level', () => {
      const logs: string[] = [];
      const logger = { info: (msg: string) => logs.push(msg) };
      const result: CalendarSyncResult = {
        tenantId: 'tenant-1',
        provider: 'google',
        status: 'synced',
        events: [],
        eventCount: 0,
        lastSyncedAt: '2024-01-15T10:00:00Z',
        latencyMs: 120,
      };
      logSyncResult(result, logger);
      expect(logs[0]).toContain('"level":"info"');
      expect(logs[0]).toContain('"status":"synced"');
      expect(logs[0]).toContain('"tenantId":"tenant-1"');
    });

    it('logs degraded result at warn level', () => {
      const logs: string[] = [];
      const logger = { warn: (msg: string) => logs.push(msg) };
      const result: CalendarSyncResult = {
        tenantId: 'tenant-1',
        provider: 'google',
        status: 'degraded',
        events: [],
        eventCount: 0,
        lastSyncedAt: '2024-01-15T10:00:00Z',
        degradedReason: 'Provider unavailable',
        latencyMs: 50,
      };
      logSyncResult(result, logger);
      expect(logs[0]).toContain('"level":"warn"');
      expect(logs[0]).toContain('"status":"degraded"');
    });

    it('logs error result at error level', () => {
      const logs: string[] = [];
      const logger = { error: (msg: string) => logs.push(msg) };
      const result: CalendarSyncResult = {
        tenantId: 'tenant-1',
        provider: 'google',
        status: 'error',
        events: [],
        eventCount: 0,
        lastSyncedAt: '2024-01-15T10:00:00Z',
        degradedReason: 'Provider unavailable',
        latencyMs: 50,
      };
      logSyncResult(result, logger);
      expect(logs[0]).toContain('"level":"error"');
      expect(logs[0]).toContain('"status":"error"');
    });

    it('falls back to console.log when no logger provided', () => {
      const originalLog = console.log;
      const logs: string[] = [];
      console.log = (msg: string) => logs.push(msg);
      try {
        const result: CalendarSyncResult = {
          tenantId: 'tenant-1',
          provider: 'google',
          status: 'synced',
          events: [],
          eventCount: 0,
          lastSyncedAt: '2024-01-15T10:00:00Z',
          latencyMs: 120,
        };
        logSyncResult(result);
        expect(logs[0]).toContain('"status":"synced"');
      } finally {
        console.log = originalLog;
      }
    });
  });
});
