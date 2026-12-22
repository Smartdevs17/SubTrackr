import { ManifestError, validateManifest } from '../../../manifest';
import {
  createDefaultMigrationRegistry,
  createGoogleCalendarPushRunner,
  createInMemoryGoogleCalendarClient,
  createMigrationRegistry,
  classifyGoogleCalendarError,
  GOOGLE_CALENDAR_PUSH_MANIFEST,
  GoogleCalendarPushError,
  GoogleCalendarPushErrorCode,
  GoogleCalendarPushMetric,
  parsePushState,
  renewalEventKey,
  runGoogleCalendarPushJob,
  stepChecksum,
  type CalendarPushState,
  type GoogleCalendarPushRunnerOptions,
  type MigrationStep,
} from '../index';

const BASE_STATE: CalendarPushState = {
  userId: 'user-1',
  version: 0,
  timeZone: 'Europe/London',
  reminderMinutesBefore: [1440, 60],
  renewals: [
    { subscriptionId: 'sub-netflix', name: 'Netflix', renewalDate: '2027-01-05', amountMinor: 1599, currency: 'USD' },
    { subscriptionId: 'sub-spotify', name: 'Spotify', renewalDate: '2027-01-31', eventType: 'trial_ending' },
  ],
  pushed: {},
  ledger: [],
};

function freshState(): CalendarPushState {
  return JSON.parse(JSON.stringify(BASE_STATE)) as CalendarPushState;
}

function httpError(status: number, message = `http ${status}`): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}

function step(version: number, overrides: Partial<MigrationStep> = {}): MigrationStep {
  return {
    id: `step-${version}`,
    version,
    description: `Step ${version}`,
    up: async (state) => state,
    down: async (state) => state,
    ...overrides,
  };
}

function setup(overrides: Partial<GoogleCalendarPushRunnerOptions> = {}) {
  const client = createInMemoryGoogleCalendarClient();
  let clock = Date.parse('2026-12-22T10:00:00.000Z');
  const sleeps: number[] = [];
  const metrics: { kind: string; name: string; value: number; tags?: Record<string, string> }[] = [];
  const logs: { level: string; message: string; details?: Readonly<Record<string, unknown>> }[] = [];
  const spans: { name: string; ended?: { ok: boolean; code?: string } }[] = [];
  const runner = createGoogleCalendarPushRunner({
    client,
    now: () => new Date((clock += 5)),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    metrics: {
      increment: (name, value = 1, tags) => metrics.push({ kind: 'increment', name, value, tags }),
      observe: (name, value, tags) => metrics.push({ kind: 'observe', name, value, tags }),
    },
    logger: {
      info: (message, details) => logs.push({ level: 'info', message, details }),
      warn: (message, details) => logs.push({ level: 'warn', message, details }),
      error: (message, details) => logs.push({ level: 'error', message, details }),
    },
    tracer: {
      startSpan: (name) => {
        const span: { name: string; ended?: { ok: boolean; code?: string } } = { name };
        spans.push(span);
        return { setAttribute: () => undefined, end: (status) => { span.ended = status; } };
      },
    },
    ...overrides,
  });
  const count = (name: string) => metrics.filter((m) => m.name === name).reduce((sum, m) => sum + m.value, 0);
  return { client, runner, sleeps, metrics, logs, spans, count };
}

describe('migration registry', () => {
  it('accepts the built-in v1..v3 steps', () => {
    const registry = createDefaultMigrationRegistry();
    expect(registry.latestVersion).toBe(3);
    expect(registry.steps.map((s) => s.id)).toEqual([
      'create-renewals-calendar',
      'push-renewal-events',
      'attach-reminders',
    ]);
    expect(Object.isFrozen(registry.steps)).toBe(true);
  });

  const invalidRegistries: [string, MigrationStep[], string][] = [
    ['duplicate id', [step(1), step(2, { id: 'step-1' })], GoogleCalendarPushErrorCode.DUPLICATE_STEP],
    ['duplicate version', [step(1), step(1, { id: 'other' })], GoogleCalendarPushErrorCode.DUPLICATE_VERSION],
    ['out of order', [step(1), step(3), step(2)], GoogleCalendarPushErrorCode.OUT_OF_ORDER],
    ['gap', [step(1), step(3)], GoogleCalendarPushErrorCode.VERSION_GAP],
    ['not starting at 1', [step(2)], GoogleCalendarPushErrorCode.VERSION_GAP],
    ['bad version', [step(0)], GoogleCalendarPushErrorCode.INVALID_STEP],
    ['empty description', [step(1, { description: ' ' })], GoogleCalendarPushErrorCode.INVALID_STEP],
    ['missing up', [step(1, { up: undefined as unknown as MigrationStep['up'] })], GoogleCalendarPushErrorCode.INVALID_STEP],
  ];

  it.each(invalidRegistries)('rejects %s with a typed error', (_label, steps, code) => {
    try {
      createMigrationRegistry(steps);
      throw new Error('expected registry validation to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(GoogleCalendarPushError);
      expect((error as GoogleCalendarPushError).code).toBe(code);
    }
  });
});

describe('state parsing', () => {
  it('normalizes a fresh state and never aliases the input', () => {
    const input = { userId: 'u', renewals: [] };
    const state = parsePushState(input);
    expect(state).toEqual({ userId: 'u', renewals: [], version: 0, pushed: {}, ledger: [] });
    state.renewals.push({ subscriptionId: 's', name: 'n', renewalDate: '2027-01-01' });
    expect(input.renewals).toHaveLength(0);
  });

  it.each([
    [{ renewals: [] }],
    [{ userId: 'u', renewals: [{ subscriptionId: 's', name: 'n', renewalDate: '2027-02-30' }] }],
    [{ userId: 'u', renewals: [], version: 1.5 }],
    [{ userId: 'u', renewals: [], reminderMinutesBefore: [-1] }],
    [{ userId: 'u', renewals: [], pushed: { k: { eventId: 1 } } }],
  ])('rejects malformed state %#', (input) => {
    expect(() => parsePushState(input)).toThrow(
      expect.objectContaining({ code: GoogleCalendarPushErrorCode.INVALID_STATE })
    );
  });
});

describe('plan', () => {
  it('lists every pending step for a fresh state', () => {
    const { runner } = setup();
    const plan = runner.plan(freshState());
    expect(plan).toMatchObject({ userId: 'user-1', direction: 'up', fromVersion: 0, toVersion: 3, latestVersion: 3 });
    expect(plan.pending.map((p) => p.version)).toEqual([1, 2, 3]);
    expect(plan.pending.every((p) => p.reversible)).toBe(true);
    expect(plan.drift.ok).toBe(true);
  });

  it('honours a target version and rejects out-of-range targets', () => {
    const { runner } = setup();
    expect(runner.plan(freshState(), 1).pending.map((p) => p.id)).toEqual(['create-renewals-calendar']);
    expect(() => runner.plan(freshState(), 4)).toThrow(
      expect.objectContaining({ code: GoogleCalendarPushErrorCode.INVALID_TARGET })
    );
  });
});

describe('run', () => {
  it('applies all steps in order and records the ledger', async () => {
    const { runner, client, count } = setup();
    const input = freshState();
    const result = await runner.run(input);

    expect(result.ok).toBe(true);
    expect(result).toMatchObject({ fromVersion: 0, toVersion: 3, dryRun: false, direction: 'up' });
    expect(result.steps.map((s) => [s.version, s.status, s.attempts])).toEqual([
      [1, 'applied', 1],
      [2, 'applied', 1],
      [3, 'applied', 1],
    ]);
    expect(result.state.ledger.map((e) => e.id)).toEqual(result.steps.map((s) => s.id));
    expect(result.state.ledger[0]).toMatchObject({
      version: 1,
      attempts: 1,
      checksum: stepChecksum(createDefaultMigrationRegistry().steps[0]),
    });
    expect(result.state.ledger[0].durationMs).toBeGreaterThan(0);
    expect(result.state.ledger[0].appliedAt).toMatch(/^2026-12-22T10:00:00\.\d{3}Z$/);

    const calendarId = result.state.calendarId as string;
    const events = Array.from(client.calendars.get(calendarId)!.values());
    expect(events).toHaveLength(2);
    const netflixKey = renewalEventKey('user-1', 'sub-netflix', '2027-01-05');
    const netflix = events.find((e) => e.id === netflixKey)!;
    expect(netflix).toMatchObject({
      summary: 'Renewal: Netflix',
      start: { date: '2027-01-05' },
      end: { date: '2027-01-06' },
      reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 1440 }, { method: 'popup', minutes: 60 }] },
      extendedProperties: { private: { subtrackrKey: netflixKey, subtrackrSubscriptionId: 'sub-netflix' } },
    });
    expect(events.find((e) => e.id !== netflixKey)!.summary).toBe('Trial Ending: Spotify');
    expect(Object.keys(result.state.pushed).every((k) => result.state.pushed[k].remindersAttached)).toBe(true);
    expect(input.version).toBe(0);
    expect(count(GoogleCalendarPushMetric.STEPS_APPLIED)).toBe(3);
  });

  it('is idempotent: rerunning at the latest version makes no client calls', async () => {
    const { runner, client } = setup();
    const first = await runner.run(freshState());
    const callsAfterFirst = client.calls.length;
    const second = await runner.run(first.state);
    expect(second.ok).toBe(true);
    expect(second.steps).toEqual([]);
    expect(second.state).toEqual(first.state);
    expect(client.calls).toHaveLength(callsAfterFirst);
  });

  it('dry-run plans steps without touching the client or state', async () => {
    const { runner, client } = setup();
    const result = await runner.run(freshState(), { dryRun: true });
    expect(result.ok).toBe(true);
    expect(result.dryRun).toBe(true);
    expect(result.steps.map((s) => s.status)).toEqual(['planned', 'planned', 'planned']);
    expect(result.state.version).toBe(0);
    expect(client.calls).toHaveLength(0);
  });

  it('stops on the first failure and returns the last good state', async () => {
    const { runner, client, count, sleeps } = setup();
    client.updateEvent = async () => {
      throw httpError(400, 'invalid reminder');
    };
    const result = await runner.run(freshState());

    expect(result.ok).toBe(false);
    expect(result.error).toBeInstanceOf(GoogleCalendarPushError);
    expect(result.error!.code).toBe(GoogleCalendarPushErrorCode.STEP_FAILED);
    expect(result.error!.details).toMatchObject({ stepId: 'attach-reminders', attempts: 1, status: 400 });
    expect(result.steps.map((s) => s.status)).toEqual(['applied', 'applied', 'failed']);
    expect(result.toVersion).toBe(2);
    expect(result.state.version).toBe(2);
    expect(result.state.ledger).toHaveLength(2);
    expect(Object.keys(result.state.pushed).some((k) => result.state.pushed[k].remindersAttached)).toBe(false);
    expect(sleeps).toEqual([]);
    expect(count(GoogleCalendarPushMetric.STEPS_FAILED)).toBe(1);
  });

  it('does not leak mutations made by a failing step', async () => {
    const registry = createMigrationRegistry([
      step(1, {
        up: async (state) => {
          state.renewals.length = 0;
          state.calendarId = 'leaked';
          throw new Error('boom');
        },
      }),
    ]);
    const { runner } = setup({ registry });
    const result = await runner.run(freshState());
    expect(result.ok).toBe(false);
    expect(result.state).toEqual(freshState());
  });

  it('retries transient errors and then succeeds', async () => {
    const { runner, client, count, sleeps } = setup();
    const insert = client.insertEvent.bind(client);
    let failures = 1;
    client.insertEvent = async (calendarId, event) => {
      if (failures-- > 0) throw httpError(503, 'backend unavailable');
      return insert(calendarId, event);
    };
    const result = await runner.run(freshState());
    expect(result.ok).toBe(true);
    expect(result.steps.find((s) => s.version === 2)!.attempts).toBe(2);
    expect(result.state.ledger[1].attempts).toBe(2);
    expect(sleeps).toEqual([200]);
    expect(count(GoogleCalendarPushMetric.STEPS_RETRIED)).toBe(1);
  });

  it('bounds retries for persistent transient errors', async () => {
    const { runner, client, sleeps } = setup({ retry: { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 150 } });
    client.listEvents = async () => {
      throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    };
    const result = await runner.run(freshState());
    expect(result.ok).toBe(false);
    expect(result.steps[1]).toMatchObject({ version: 2, status: 'failed', attempts: 3 });
    expect(result.error!.retryable).toBe(true);
    expect(sleeps).toEqual([100, 150]);
    expect(result.state.version).toBe(1);
  });

  it('fails fast on permanent errors', async () => {
    const { runner, client, sleeps } = setup();
    client.insertCalendar = async () => {
      throw httpError(403, 'forbidden');
    };
    const result = await runner.run(freshState());
    expect(result.ok).toBe(false);
    expect(result.steps).toEqual([expect.objectContaining({ version: 1, status: 'failed', attempts: 1 })]);
    expect(sleeps).toEqual([]);
  });

  it('times out a hung step and does not retry it', async () => {
    const registry = createMigrationRegistry([step(1, { timeoutMs: 10, up: () => new Promise(() => undefined) })]);
    const { runner, sleeps } = setup({ registry });
    const result = await runner.run(freshState());
    expect(result.ok).toBe(false);
    expect(result.error!.code).toBe(GoogleCalendarPushErrorCode.STEP_TIMEOUT);
    expect(result.steps[0].attempts).toBe(1);
    expect(sleeps).toEqual([]);
    expect(result.state.version).toBe(0);
  });

  it('treats a 409 on insert as an event left behind by an interrupted attempt', async () => {
    const { runner, client } = setup();
    const v1 = await runner.run(freshState(), { targetVersion: 1 });
    const calendarId = v1.state.calendarId as string;
    const key = renewalEventKey('user-1', 'sub-netflix', '2027-01-05');
    client.listEvents = async () => [];
    await client.insertEvent(calendarId, { id: key, summary: 'left over', start: { date: '2027-01-05' }, end: { date: '2027-01-06' } });
    const result = await runner.run(v1.state, { targetVersion: 2 });
    expect(result.ok).toBe(true);
    expect(Object.keys(result.state.pushed)).toContain(key);
    expect(client.calendars.get(calendarId)!.size).toBe(2);
  });

  it('rejects a target below the current version', async () => {
    const { runner } = setup();
    const applied = await runner.run(freshState());
    await expect(runner.run(applied.state, { targetVersion: 1 })).rejects.toMatchObject({
      code: GoogleCalendarPushErrorCode.INVALID_TARGET,
    });
  });
});

describe('rollback', () => {
  it('reverts steps in reverse order down to the target version', async () => {
    const { runner, client } = setup();
    const applied = await runner.run(freshState());
    const toV2 = await runner.rollback(applied.state, { targetVersion: 2 });
    expect(toV2.ok).toBe(true);
    expect(toV2.steps.map((s) => [s.version, s.status])).toEqual([[3, 'reverted']]);
    expect(toV2.state.ledger.map((e) => e.version)).toEqual([1, 2]);
    const calendarId = applied.state.calendarId as string;
    expect(Array.from(client.calendars.get(calendarId)!.values()).every((e) => e.reminders!.useDefault)).toBe(true);

    const toZero = await runner.rollback(toV2.state, { targetVersion: 0 });
    expect(toZero.ok).toBe(true);
    expect(toZero.steps.map((s) => s.version)).toEqual([2, 1]);
    expect(toZero.state).toMatchObject({ version: 0, ledger: [], pushed: {} });
    expect(toZero.state.calendarId).toBeUndefined();
    expect(client.calendars.size).toBe(0);
  });

  it('refuses to roll back through an irreversible step without side effects', async () => {
    const calls: string[] = [];
    const registry = createMigrationRegistry([
      step(1, { down: async (state) => { calls.push('down-1'); return state; } }),
      step(2, { down: undefined }),
    ]);
    const { runner } = setup({ registry });
    const applied = await runner.run(freshState());
    const result = await runner.rollback(applied.state, { targetVersion: 0 });
    expect(result.ok).toBe(false);
    expect(result.error!.code).toBe(GoogleCalendarPushErrorCode.ROLLBACK_UNSUPPORTED);
    expect(result.state.version).toBe(2);
    expect(calls).toEqual([]);
  });

  it('supports dry-run rollback', async () => {
    const { runner, client } = setup();
    const applied = await runner.run(freshState());
    const callsBefore = client.calls.length;
    const result = await runner.rollback(applied.state, { targetVersion: 1, dryRun: true });
    expect(result.steps.map((s) => [s.version, s.status])).toEqual([[3, 'planned'], [2, 'planned']]);
    expect(client.calls).toHaveLength(callsBefore);
  });
});

describe('ledger drift', () => {
  it('detects a checksum mismatch and refuses to run', async () => {
    const { runner, client, count, logs } = setup();
    const applied = await runner.run(freshState(), { targetVersion: 2 });
    const tampered = JSON.parse(JSON.stringify(applied.state)) as CalendarPushState;
    tampered.ledger[0].checksum = 'deadbeefdeadbeef';
    const callsBefore = client.calls.length;

    expect(runner.verify(tampered)).toEqual({
      ok: false,
      issues: [expect.objectContaining({ kind: 'checksum_mismatch', version: 1 })],
    });
    const result = await runner.run(tampered);
    expect(result.ok).toBe(false);
    expect(result.error!.code).toBe(GoogleCalendarPushErrorCode.LEDGER_DRIFT);
    expect(result.drift!.ok).toBe(false);
    expect(result.state.version).toBe(2);
    expect(client.calls).toHaveLength(callsBefore);
    expect(count(GoogleCalendarPushMetric.DRIFT_DETECTED)).toBe(1);
    expect(logs.some((l) => l.level === 'error' && l.message === 'google_calendar_push.drift_detected')).toBe(true);
  });

  it('detects renamed steps and missing ledger entries', async () => {
    const { runner } = setup();
    const applied = await runner.run(freshState(), { targetVersion: 2 });
    const renamed = { ...applied.state, ledger: [{ ...applied.state.ledger[0], id: 'old-step' }, applied.state.ledger[1]] };
    expect(runner.verify(renamed).issues).toEqual([expect.objectContaining({ kind: 'id_mismatch', version: 1 })]);
    const missing = { ...applied.state, ledger: [applied.state.ledger[0]] };
    expect(runner.verify(missing).issues).toEqual([expect.objectContaining({ kind: 'missing_entry', version: 2 })]);
    expect(runner.plan(missing).drift.ok).toBe(false);
  });
});

describe('observability', () => {
  it('emits metrics, logs and spans for a run', async () => {
    const { runner, metrics, logs, spans } = setup();
    await runner.run(freshState());
    const duration = metrics.find((m) => m.name === GoogleCalendarPushMetric.RUN_DURATION_MS)!;
    expect(duration).toMatchObject({ kind: 'observe', tags: { direction: 'up', outcome: 'ok', dryRun: 'false' } });
    expect(duration.value).toBeGreaterThan(0);
    expect(logs.filter((l) => l.message === 'google_calendar_push.step.applied')).toHaveLength(3);
    expect(logs[logs.length - 1]).toMatchObject({ level: 'info', message: 'google_calendar_push.run.completed' });
    expect(spans.map((s) => s.name)).toEqual([
      'google_calendar_push.run',
      'google_calendar_push.step',
      'google_calendar_push.step',
      'google_calendar_push.step',
    ]);
    expect(spans.every((s) => s.ended?.ok === true)).toBe(true);
  });

  it('defaults every hook to a no-op', async () => {
    const runner = createGoogleCalendarPushRunner({ client: createInMemoryGoogleCalendarClient() });
    await expect(runner.run(freshState())).resolves.toMatchObject({ ok: true, toVersion: 3 });
  });
});

describe('helpers', () => {
  it('derives stable, base32hex-safe idempotency keys', () => {
    const key = renewalEventKey('user-1', 'sub-1', '2027-01-01');
    expect(key).toBe(renewalEventKey('user-1', 'sub-1', '2027-01-01'));
    expect(key).not.toBe(renewalEventKey('user-1', 'sub-1', '2027-02-01'));
    expect(key).toMatch(/^[0-9a-v]{5,1024}$/);
  });

  it('classifies Google and network errors', () => {
    expect(classifyGoogleCalendarError(httpError(429))).toBe('transient');
    expect(classifyGoogleCalendarError(httpError(503))).toBe('transient');
    expect(classifyGoogleCalendarError(Object.assign(httpError(403), { reason: 'rateLimitExceeded' }))).toBe('transient');
    expect(classifyGoogleCalendarError(httpError(403))).toBe('permanent');
    expect(classifyGoogleCalendarError(httpError(404))).toBe('permanent');
    expect(classifyGoogleCalendarError(Object.assign(new Error('x'), { code: 'ETIMEDOUT' }))).toBe('transient');
    expect(classifyGoogleCalendarError(new Error('plain'))).toBe('permanent');
  });

  it('rejects invalid runner options', () => {
    const client = createInMemoryGoogleCalendarClient();
    expect(() => createGoogleCalendarPushRunner({ client, retry: { maxAttempts: 0 } })).toThrow(
      expect.objectContaining({ code: GoogleCalendarPushErrorCode.INVALID_OPTIONS })
    );
    expect(() => createGoogleCalendarPushRunner({ client, stepTimeoutMs: 0 })).toThrow(
      expect.objectContaining({ code: GoogleCalendarPushErrorCode.INVALID_OPTIONS })
    );
  });
});

describe('job entrypoint', () => {
  it('declares a valid manifest', () => {
    expect(validateManifest(GOOGLE_CALENDAR_PUSH_MANIFEST)).toBe(GOOGLE_CALENDAR_PUSH_MANIFEST);
  });

  it('validates the payload and runs pending steps', async () => {
    const client = createInMemoryGoogleCalendarClient();
    const result = await runGoogleCalendarPushJob({ state: freshState(), targetVersion: 1 }, { client });
    expect(result).toMatchObject({ ok: true, toVersion: 1 });
    await expect(runGoogleCalendarPushJob({ state: { renewals: [] } }, { client })).rejects.toBeInstanceOf(ManifestError);
  });
});
