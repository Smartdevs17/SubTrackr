import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildRenewalCalendarView,
  createInitialRenewalCalendarState,
  formatRenewalAmount,
  loadRenewalCalendarView,
  MemoryRenewalCalendarViewStore,
  normalizeStoredRenewalCalendarView,
  reduceRenewalCalendarState,
  RenewalCalendarError,
  saveRenewalCalendarView,
  visibleOverdueEntries,
  visibleRenewalDays,
  visibleRenewalTotals,
  type RenewalCalendarView,
  type RenewalCalendarViewStore,
} from '../../apps/web/components/renewal_calendar_view';
import {
  FileRenewalCalendarStore,
  formatRenewalCalendarText,
  main,
  parseArgs,
  parseRenewalCalendarInput,
  type RenewalCalendarCliIo,
} from '../renewal_calendar_view/index';

const NOW = '2026-12-21T09:00:00.000Z';

const SUBSCRIPTIONS: unknown[] = [
  {
    id: 'netflix',
    name: 'Netflix',
    amountMinor: 1599,
    currency: 'USD',
    nextRenewalAt: '2026-12-24T15:00:00.000Z',
    cycle: 'monthly',
  },
  {
    id: 'spotify',
    name: 'Spotify',
    amountMinor: 999,
    currency: ' usd ',
    nextRenewalAt: '2026-12-24T01:00:00Z',
    status: 'trialing',
    cycle: 'monthly',
  },
  {
    id: 'figma',
    name: 'Figma',
    amountMinor: 1200,
    currency: 'EUR',
    nextRenewalAt: '2026-12-24T10:00:00.000Z',
  },
  {
    id: 'gym',
    name: 'Gym',
    amountMinor: 3000,
    currency: 'USD',
    nextRenewalAt: '2026-12-15T08:00:00.000Z',
  },
  {
    id: 'zzz',
    name: 'Zeta',
    amountMinor: 100,
    currency: 'USD',
    nextRenewalAt: '2026-12-25T00:00:00.000Z',
  },
  {
    id: 'aaa',
    name: 'Alpha',
    amountMinor: 200,
    currency: 'EUR',
    nextRenewalAt: '2026-12-25T00:00:00.000Z',
  },
  {
    id: 'late',
    name: 'Late',
    amountMinor: 500,
    currency: 'USD',
    nextRenewalAt: '2027-01-20T23:59:59.999Z',
  },
  {
    id: 'outside-end',
    name: 'Outside End',
    amountMinor: 700,
    currency: 'USD',
    nextRenewalAt: '2027-01-21T00:00:00.000Z',
  },
  {
    id: 'paused-sub',
    name: 'Paused',
    amountMinor: 100,
    currency: 'USD',
    nextRenewalAt: '2026-12-24T00:00:00.000Z',
    status: 'paused',
  },
  {
    id: 'netflix',
    name: 'Netflix Duplicate',
    amountMinor: 1599,
    currency: 'USD',
    nextRenewalAt: '2026-12-24T15:00:00.000Z',
  },
  null,
  { name: 'No Id', amountMinor: 1, currency: 'USD', nextRenewalAt: '2026-12-24T00:00:00.000Z' },
  { id: '   ', name: 'Blank Id', amountMinor: 1, currency: 'USD' },
  {
    id: 'bad-name',
    name: '   ',
    amountMinor: 1,
    currency: 'USD',
    nextRenewalAt: '2026-12-24T00:00:00.000Z',
  },
  {
    id: 'bad-status',
    name: 'Bad Status',
    amountMinor: 1,
    currency: 'USD',
    nextRenewalAt: '2026-12-24T00:00:00.000Z',
    status: 'archived',
  },
  {
    id: 'bad-amount',
    name: 'Bad Amount',
    amountMinor: 1.5,
    currency: 'USD',
    nextRenewalAt: '2026-12-24T00:00:00.000Z',
  },
  {
    id: 'neg-amount',
    name: 'Negative Amount',
    amountMinor: -1,
    currency: 'USD',
    nextRenewalAt: '2026-12-24T00:00:00.000Z',
  },
  {
    id: 'bad-currency',
    name: 'Bad Currency',
    amountMinor: 1,
    currency: 'US',
    nextRenewalAt: '2026-12-24T00:00:00.000Z',
  },
  {
    id: 'bad-cycle',
    name: 'Bad Cycle',
    amountMinor: 1,
    currency: 'USD',
    nextRenewalAt: '2026-12-24T00:00:00.000Z',
    cycle: 'hourly',
  },
  {
    id: 'bad-date',
    name: 'Bad Date',
    amountMinor: 1,
    currency: 'USD',
    nextRenewalAt: '2026-02-30T00:00:00.000Z',
  },
  {
    id: 'not-iso',
    name: 'Not ISO',
    amountMinor: 1,
    currency: 'USD',
    nextRenewalAt: 'tomorrow',
  },
  {
    id: 'cancelled-sub',
    name: 'Cancelled',
    amountMinor: 1,
    currency: 'USD',
    nextRenewalAt: '2026-12-24T00:00:00.000Z',
    status: 'cancelled',
  },
];

function buildView(): RenewalCalendarView {
  return buildRenewalCalendarView('user-1', SUBSCRIPTIONS, { now: NOW });
}

describe('renewal calendar view normalisation', () => {
  it('groups valid renewals into UTC days, separates overdue and excludes rows outside the window', () => {
    const view = buildView();

    expect(view.schemaVersion).toBe(1);
    expect(view.ownerId).toBe('user-1');
    expect(view.generatedAt).toBe(NOW);
    expect(view.windowStart).toBe('2026-12-21');
    expect(view.windowEndExclusive).toBe('2027-01-21');
    expect(view.viewId).toBe('renewal-calendar:user-1:2026-12-21:2027-01-21');
    expect(view.entryCount).toBe(6);

    expect(view.days.map((day) => day.date)).toEqual(['2026-12-24', '2026-12-25', '2027-01-20']);

    const christmasEve = view.days[0];
    expect(christmasEve.entries.map((entry) => entry.subscriptionId)).toEqual([
      'spotify',
      'figma',
      'netflix',
    ]);
    expect(christmasEve.entries.map((entry) => entry.daysUntilRenewal)).toEqual([3, 3, 3]);
    expect(christmasEve.entries[0]).toMatchObject({
      currency: 'USD',
      name: 'Spotify',
      renewalAt: '2026-12-24T01:00:00.000Z',
      renewalDate: '2026-12-24',
      cycle: 'monthly',
    });
    expect(christmasEve.totals).toEqual([
      { currency: 'EUR', amountMinor: 1200, count: 1 },
      { currency: 'USD', amountMinor: 2598, count: 2 },
    ]);

    // Same timestamp: tie-broken by subscription id.
    expect(view.days[1].entries.map((entry) => entry.subscriptionId)).toEqual(['aaa', 'zzz']);
    expect(view.days[2].entries[0]).toMatchObject({
      subscriptionId: 'late',
      daysUntilRenewal: 30,
    });

    // Overdue is excluded from days and window totals.
    expect(view.overdue).toHaveLength(1);
    expect(view.overdue[0]).toMatchObject({
      subscriptionId: 'gym',
      renewalDate: '2026-12-15',
      daysUntilRenewal: -6,
    });
    expect(view.totals).toEqual([
      { currency: 'EUR', amountMinor: 1400, count: 2 },
      { currency: 'USD', amountMinor: 3198, count: 4 },
    ]);
    expect(Object.isFrozen(view)).toBe(true);
    expect(Object.isFrozen(view.days[0].entries[0])).toBe(true);
  });

  it('skips every malformed row with structured logs and counters instead of throwing', () => {
    const log = jest.fn();
    const metric = jest.fn();
    const trace = jest.fn();

    const view = buildRenewalCalendarView('user-1', SUBSCRIPTIONS, {
      now: NOW,
      observability: { log, metric, trace },
    });

    const skipped = log.mock.calls
      .map(([entry]) => entry)
      .filter((entry) => entry.event === 'renewal_calendar.subscription.skipped');
    const reasons = skipped.reduce<Record<string, number>>((acc, entry) => {
      const reason = entry.details.reason as string;
      acc[reason] = (acc[reason] ?? 0) + 1;
      return acc;
    }, {});

    expect(view.entryCount + view.overdue.length).toBe(7);
    expect(reasons).toEqual({
      inactive_status: 2,
      duplicate_id: 1,
      invalid_row: 1,
      missing_id: 2,
      invalid_name: 1,
      invalid_status: 1,
      invalid_amount: 2,
      invalid_currency: 1,
      invalid_cycle: 1,
      invalid_renewal_date: 2,
    });
    expect(
      metric.mock.calls.filter(([entry]) => entry.name === 'renewal_calendar.subscriptions_skipped')
    ).toHaveLength(14);
    expect(metric).toHaveBeenCalledWith({
      name: 'renewal_calendar.entries',
      value: 6,
      tags: { owner: 'user-1' },
    });
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'info',
        event: 'renewal_calendar.view.built',
        viewId: view.viewId,
      })
    );
    expect(trace).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'renewal_calendar.view.build', status: 'ok' })
    );
  });

  it('honours a custom window and accepts Date/number clocks', () => {
    const rows = [
      {
        id: 'weekly',
        name: 'Weekly',
        amountMinor: 500,
        currency: 'USD',
        nextRenewalAt: '2026-12-28T12:00:00.000Z',
      },
    ];
    const fromDate = buildRenewalCalendarView('u', rows, {
      now: new Date('2026-12-21T23:30:00.000Z'),
      windowDays: 8,
    });
    const fromNumber = buildRenewalCalendarView('u', rows, {
      now: Date.parse('2026-12-21T23:30:00.000Z'),
      windowDays: 8,
    });
    expect(fromDate.windowEndExclusive).toBe('2026-12-29');
    expect(fromDate.days[0].entries[0].daysUntilRenewal).toBe(7);
    expect(fromNumber).toEqual(fromDate);

    const shortWindow = buildRenewalCalendarView('u', rows, { now: NOW, windowDays: 3 });
    expect(shortWindow.entryCount).toBe(0);
    expect(shortWindow.days).toEqual([]);
  });

  it.each([
    ['INVALID_OWNER', () => buildRenewalCalendarView('  ', [], { now: NOW })],
    ['INVALID_NOW', () => buildRenewalCalendarView('u', [], { now: 'not-a-date' })],
    ['INVALID_WINDOW', () => buildRenewalCalendarView('u', [], { now: NOW, windowDays: 0 })],
    ['INVALID_WINDOW', () => buildRenewalCalendarView('u', [], { now: NOW, windowDays: 367 })],
    ['INVALID_WINDOW', () => buildRenewalCalendarView('u', [], { now: NOW, windowDays: 1.5 })],
    [
      'INVALID_INPUT',
      () =>
        buildRenewalCalendarView('u', { subscriptions: [] } as unknown as unknown[], { now: NOW }),
    ],
  ])('rejects invalid build input with %s', (code, run) => {
    try {
      run();
      throw new Error('expected buildRenewalCalendarView to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(RenewalCalendarError);
      expect((error as RenewalCalendarError).code).toBe(code);
    }
  });
});

describe('renewal calendar persistence boundary', () => {
  it('round-trips a view through the memory store', async () => {
    const store = new MemoryRenewalCalendarViewStore();
    const view = buildView();

    await expect(loadRenewalCalendarView(store, view.viewId)).resolves.toEqual({
      status: 'missing',
    });
    await expect(saveRenewalCalendarView(store, view)).resolves.toEqual({ persisted: true });
    await expect(loadRenewalCalendarView(store, view.viewId)).resolves.toEqual({
      status: 'found',
      view,
    });
  });

  it('re-normalises a view at the boundary before it is written', async () => {
    const view = buildView();
    const saved: unknown[] = [];
    const store: RenewalCalendarViewStore = {
      load: async () => null,
      save: async (candidate) => {
        saved.push(candidate);
      },
    };
    const tampered = { ...view, entryCount: 999 } as RenewalCalendarView;

    await expect(saveRenewalCalendarView(store, tampered)).resolves.toEqual({ persisted: true });
    expect(saved).toEqual([view]);

    await expect(
      saveRenewalCalendarView(store, {
        ...view,
        schemaVersion: 2,
      } as unknown as RenewalCalendarView)
    ).resolves.toMatchObject({ persisted: false });
  });

  it('re-derives aggregates and reclassifies entries from a tampered stored record', () => {
    const view = buildView();
    type MutableView = {
      [key: string]: unknown;
      days: Array<{ entries: unknown[]; totals: unknown[] }>;
      overdue: unknown[];
      totals: unknown[];
    };
    const tampered = JSON.parse(JSON.stringify(view)) as MutableView;
    tampered.entryCount = 999;
    tampered.totals = [];
    tampered.days[0].totals = [{ currency: 'XXX', amountMinor: 1, count: 99 }];
    // Lowercase currency and stale day offset are normalised, not trusted.
    Object.assign(tampered.days[0].entries[0] as object, {
      currency: 'usd',
      daysUntilRenewal: 123,
    });
    // Misplaced entries are reclassified by their renewal date.
    tampered.days[0].entries.push(tampered.overdue.pop());
    tampered.overdue.push(tampered.days[2].entries.pop());

    expect(normalizeStoredRenewalCalendarView(tampered)).toEqual(view);
  });

  it('rejects corrupt, unsupported and inconsistent stored records', async () => {
    const view = buildView();
    const raw = JSON.parse(JSON.stringify(view)) as Record<string, unknown>;
    const cases: Array<{ raw: unknown; reason: string }> = [
      { raw: [], reason: 'invalid_record' },
      { raw: { ...raw, schemaVersion: 2 }, reason: 'unsupported_schema' },
      { raw: { ...raw, ownerId: '' }, reason: 'invalid_record' },
      {
        raw: { ...raw, viewId: 'renewal-calendar:other:2026-12-21:2027-01-21' },
        reason: 'invalid_record',
      },
      { raw: { ...raw, windowEndExclusive: '2026-12-31' }, reason: 'invalid_record' },
      { raw: { ...raw, days: 'none' }, reason: 'invalid_record' },
    ];
    const duplicateEntries = JSON.parse(JSON.stringify(view)) as {
      days: Array<{ entries: unknown[] }>;
    };
    duplicateEntries.days[0].entries.push(duplicateEntries.days[0].entries[0]);
    cases.push({ raw: duplicateEntries, reason: 'invalid_record' });

    const afterWindow = JSON.parse(JSON.stringify(view)) as {
      days: Array<{ entries: Array<Record<string, unknown>> }>;
    };
    afterWindow.days[2].entries[0].renewalAt = '2027-02-01T00:00:00.000Z';
    cases.push({ raw: afterWindow, reason: 'invalid_record' });

    const badEntry = JSON.parse(JSON.stringify(view)) as {
      days: Array<{ entries: Array<Record<string, unknown>> }>;
    };
    badEntry.days[0].entries[0].amountMinor = 12.5;
    cases.push({ raw: badEntry, reason: 'invalid_record' });

    for (const { raw: stored, reason } of cases) {
      const log = jest.fn();
      const store: RenewalCalendarViewStore = {
        load: async () => stored,
        save: async () => undefined,
      };
      const result = await loadRenewalCalendarView(store, view.viewId, { log });
      expect(result.status).toBe('unavailable');
      if (result.status === 'unavailable') expect(result.reason).toBe(reason);
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'renewal_calendar.view.load_failed',
          details: expect.objectContaining({ reason }),
        })
      );
    }
  });

  it('reports store failures instead of throwing from load or save', async () => {
    const view = buildView();
    const onStoreFailure: RenewalCalendarViewStore = {
      load: async () => {
        throw new Error('database offline');
      },
      save: async () => undefined,
    };
    const loadLog = jest.fn();
    const loadMetric = jest.fn();
    await expect(
      loadRenewalCalendarView(onStoreFailure, view.viewId, { log: loadLog, metric: loadMetric })
    ).resolves.toEqual({
      status: 'unavailable',
      reason: 'store_failed',
      message: 'database offline',
    });
    expect(loadLog).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'warn', event: 'renewal_calendar.view.load_failed' })
    );
    expect(loadMetric).toHaveBeenCalledWith({
      name: 'renewal_calendar.view.load',
      value: 1,
      tags: { status: 'unavailable' },
    });

    const onSaveFailure: RenewalCalendarViewStore = {
      load: async () => null,
      save: async () => {
        throw new Error('disk full');
      },
    };
    const saveLog = jest.fn();
    const saveMetric = jest.fn();
    const saveTrace = jest.fn();
    await expect(
      saveRenewalCalendarView(onSaveFailure, view, {
        log: saveLog,
        metric: saveMetric,
        trace: saveTrace,
      })
    ).resolves.toEqual({ persisted: false, error: 'disk full' });
    expect(saveLog).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'error', event: 'renewal_calendar.view.save_failed' })
    );
    expect(saveMetric).toHaveBeenCalledWith({
      name: 'renewal_calendar.view.save',
      value: 1,
      tags: { status: 'error' },
    });
    expect(saveTrace).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'renewal_calendar.view.save', status: 'error' })
    );
  });
});

describe('renewal calendar web view state', () => {
  it('reduces the load lifecycle and applies date/currency filters', () => {
    const view = buildView();
    const initial = createInitialRenewalCalendarState();
    const loading = reduceRenewalCalendarState(initial, { type: 'load' });
    const ready = reduceRenewalCalendarState(loading, { type: 'success', view });

    expect(loading.status).toBe('loading');
    expect(ready.status).toBe('ready');
    expect(visibleRenewalDays(ready)).toHaveLength(3);
    expect(visibleOverdueEntries(ready)).toHaveLength(1);
    expect(visibleRenewalTotals(ready)).toEqual(view.totals);

    const eurOnly = reduceRenewalCalendarState(ready, {
      type: 'select-currency',
      currency: 'EUR',
    });
    expect(visibleRenewalDays(eurOnly).map((day) => day.date)).toEqual([
      '2026-12-24',
      '2026-12-25',
    ]);
    expect(visibleRenewalDays(eurOnly)[0].entries.map((entry) => entry.subscriptionId)).toEqual([
      'figma',
    ]);
    expect(visibleRenewalDays(eurOnly)[0].totals).toEqual([
      { currency: 'EUR', amountMinor: 1200, count: 1 },
    ]);
    expect(visibleOverdueEntries(eurOnly)).toEqual([]);
    expect(visibleRenewalTotals(eurOnly)).toEqual([
      { currency: 'EUR', amountMinor: 1400, count: 2 },
    ]);

    const christmasDay = reduceRenewalCalendarState(ready, {
      type: 'select-date',
      date: '2026-12-25',
    });
    expect(visibleRenewalDays(christmasDay).map((day) => day.date)).toEqual(['2026-12-25']);

    // Invalid filter values are ignored without mutating state.
    expect(reduceRenewalCalendarState(ready, { type: 'select-currency', currency: 'usd' })).toBe(
      ready
    );
    expect(reduceRenewalCalendarState(ready, { type: 'select-date', date: '25/12/2026' })).toBe(
      ready
    );

    const failed = reduceRenewalCalendarState(ready, { type: 'failure', error: 'offline' });
    expect(failed).toMatchObject({ status: 'error', error: 'offline', view });
    expect(reduceRenewalCalendarState(failed, { type: 'clear' })).toEqual(initial);
    expect(formatRenewalAmount(1299, 'usd')).toBe('USD 12.99');
    expect(formatRenewalAmount(-5, 'EUR')).toBe('-EUR 0.05');
  });
});

describe('renewal calendar CLI', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'renewal-calendar-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function captureIo(stdin = ''): {
    io: RenewalCalendarCliIo;
    stdout: string[];
    stderr: string[];
  } {
    const stdout: string[] = [];
    const stderr: string[] = [];
    return {
      stdout,
      stderr,
      io: {
        stdout: (text) => stdout.push(text),
        stderr: (text) => stderr.push(text),
        readStdin: async () => stdin,
      },
    };
  }

  it('parses arguments and rejects unknown flags, commands and values', () => {
    expect(parseArgs([])).toEqual({ command: 'build', json: false, help: false });
    expect(
      parseArgs([
        'show',
        '--state=/tmp/state.json',
        '--owner',
        ' user-1 ',
        '--now',
        NOW,
        '--window-days',
        '7',
        '--json',
      ])
    ).toEqual({
      command: 'show',
      state: '/tmp/state.json',
      owner: 'user-1',
      now: NOW,
      windowDays: 7,
      json: true,
      help: false,
    });
    expect(parseArgs(['--help']).help).toBe(true);
    expect(() => parseArgs(['--input'])).toThrow('Missing value for --input');
    expect(() => parseArgs(['--apply'])).toThrow('Unknown argument: --apply');
    expect(() => parseArgs(['destroy'])).toThrow('Unknown command: destroy');
    expect(() => parseArgs(['build', 'extra'])).toThrow('Unknown argument: extra');
    expect(() => parseArgs(['--owner='])).toThrow('Missing value for --owner');
    expect(() => parseArgs(['--window-days', '0'])).toThrow(
      '--window-days must be a positive integer'
    );
    expect(() => parseArgs(['--owner', '   '])).toThrow('--owner must not be empty');
  });

  it('parses both supported input shapes', () => {
    const rows = [{ id: 'a' }];
    expect(parseRenewalCalendarInput(JSON.stringify(rows))).toEqual({ subscriptions: rows });
    expect(
      parseRenewalCalendarInput(JSON.stringify({ ownerId: ' user-1 ', subscriptions: rows }))
    ).toEqual({ ownerId: 'user-1', subscriptions: rows });
    expect(() => parseRenewalCalendarInput('{}')).toThrow(
      'Input must be an array of subscriptions'
    );
    expect(() => parseRenewalCalendarInput('not json')).toThrow('Input is not valid JSON');
  });

  it('builds, persists and reloads a view through the file-backed store', async () => {
    const inputPath = join(dir, 'subs.json');
    const statePath = join(dir, 'nested', 'state.json');
    await writeFile(
      inputPath,
      JSON.stringify({
        ownerId: 'user-1',
        subscriptions: [
          {
            id: 'netflix',
            name: 'Netflix',
            amountMinor: 1599,
            currency: 'USD',
            nextRenewalAt: '2026-12-24T15:00:00.000Z',
          },
          {
            id: 'spotify',
            name: 'Spotify',
            amountMinor: 999,
            currency: 'USD',
            nextRenewalAt: '2026-12-24T01:00:00.000Z',
          },
          {
            id: 'paused',
            name: 'Paused',
            amountMinor: 100,
            currency: 'USD',
            nextRenewalAt: '2026-12-24T01:00:00.000Z',
            status: 'paused',
          },
        ],
      })
    );

    const build = captureIo();
    await expect(
      main(['build', '--input', inputPath, '--state', statePath, '--now', NOW, '--json'], build.io)
    ).resolves.toBe(0);
    const built = JSON.parse(build.stdout.join('\n'));
    expect(built).toMatchObject({ ok: true, owner: 'user-1', persisted: true });
    expect(built.view.entryCount).toBe(2);
    expect(built.warnings).toEqual(['renewal_calendar.subscription.skipped: inactive_status']);

    const stored = JSON.parse(await readFile(statePath, 'utf8'));
    expect(stored.version).toBe(1);
    expect(stored.views[built.view.viewId]).toEqual(built.view);

    const show = captureIo();
    await expect(
      main(['show', '--state', statePath, '--owner', 'user-1', '--now', NOW, '--json'], show.io)
    ).resolves.toBe(0);
    expect(JSON.parse(show.stdout.join('\n'))).toMatchObject({
      ok: true,
      status: 'found',
      view: built.view,
    });

    const missing = captureIo();
    await expect(
      main(['show', '--state', statePath, '--owner', 'user-2', '--now', NOW, '--json'], missing.io)
    ).resolves.toBe(1);
    expect(JSON.parse(missing.stdout.join('\n'))).toMatchObject({ ok: false, status: 'missing' });

    const text = captureIo();
    await expect(
      main(['show', '--state', statePath, '--owner', 'user-1', '--now', NOW], text.io)
    ).resolves.toBe(0);
    expect(text.stdout.join('\n')).toContain('Renewal calendar for user-1');
    expect(text.stdout.join('\n')).toContain('2026-12-24: 2 renewal(s)');
    expect(formatRenewalCalendarText(built.view)).toContain('- Netflix — USD 1599');
  });

  it('supports stdin input, text summaries and failure exit codes', async () => {
    const statePath = join(dir, 'state.json');
    const stdinIo = captureIo(
      JSON.stringify([
        {
          id: 'gym',
          name: 'Gym',
          amountMinor: 3000,
          currency: 'USD',
          nextRenewalAt: '2026-12-15T08:00:00.000Z',
        },
        {
          id: 'netflix',
          name: 'Netflix',
          amountMinor: 1599,
          currency: 'USD',
          nextRenewalAt: '2026-12-24T15:00:00.000Z',
        },
      ])
    );
    await expect(
      main(['--input', '-', '--state', statePath, '--now', NOW], stdinIo.io)
    ).resolves.toBe(0);
    expect(stdinIo.stdout.join('\n')).toContain('Renewal calendar for default');
    expect(stdinIo.stdout.join('\n')).toContain('Overdue:');

    const help = captureIo();
    await expect(main(['--help'], help.io)).resolves.toBe(0);
    expect(help.stdout.join('\n')).toContain('Usage: tsx scripts/renewal_calendar_view/index.ts');

    const missingInput = captureIo();
    await expect(main(['build'], missingInput.io)).resolves.toBe(2);
    expect(missingInput.stderr.join('\n')).toContain('Missing required --input');

    const missingState = captureIo();
    await expect(main(['show'], missingState.io)).resolves.toBe(2);
    expect(missingState.stderr.join('\n')).toContain('Missing required --state');

    const badArgs = captureIo();
    await expect(main(['--bogus'], badArgs.io)).resolves.toBe(2);
    expect(badArgs.stderr.join('\n')).toContain('Unknown argument: --bogus');

    const badInput = join(dir, 'bad.json');
    await writeFile(badInput, 'not json');
    const badInputIo = captureIo();
    await expect(main(['build', '--input', badInput], badInputIo.io)).resolves.toBe(1);
    expect(badInputIo.stderr.join('\n')).toContain('Failed to read input');

    const corruptState = join(dir, 'corrupt.json');
    await writeFile(corruptState, 'not json');
    const corruptIo = captureIo(
      JSON.stringify([
        {
          id: 'netflix',
          name: 'Netflix',
          amountMinor: 1599,
          currency: 'USD',
          nextRenewalAt: '2026-12-24T15:00:00.000Z',
        },
      ])
    );
    await expect(
      main(['build', '--input', '-', '--state', corruptState, '--now', NOW], corruptIo.io)
    ).resolves.toBe(1);
    expect(corruptIo.stderr.join('\n')).toContain('Failed to persist');
  });

  it('reads raw records through the file store without trusting them', async () => {
    const statePath = join(dir, 'state.json');
    const store = new FileRenewalCalendarStore(statePath);
    await expect(store.load('missing')).resolves.toBeNull();
    await store.save(buildView());
    await expect(store.load('missing')).resolves.toBeNull();
    await expect(store.load(buildView().viewId)).resolves.toEqual(
      JSON.parse(JSON.stringify(buildView()))
    );
  });
});
