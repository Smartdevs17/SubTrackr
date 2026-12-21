import { IOS_WIDGET_DATA_ADR, renderAdrMarkdown } from '../../../../../docs/adr/iOS_widget_data';
import {
  createWidgetDataMigrationRunner,
  InMemoryWidgetDataStore,
  runIOSWidgetDataJob,
  WidgetDataError,
  type WidgetSnapshotV1,
  type WidgetSnapshotV2,
  type WidgetSnapshotV3,
} from '../index';

const NOW = Date.parse('2026-12-19T00:00:00.000Z');
const clock = { now: () => NOW };

const v1: WidgetSnapshotV1 = {
  schemaVersion: 1,
  userId: 'user_1',
  upgrades: [
    { id: 'sub_1', name: 'Netflix', amount: 12.5, renewalDate: '2026-12-20T00:00:00.000Z' },
  ],
};

const v2: WidgetSnapshotV2 = {
  schemaVersion: 2,
  userId: 'user_1',
  subscriptions: [
    { id: 'sub_1', name: 'Netflix', amountCents: 1250, currency: 'USD', renewsAt: '2026-12-20T00:00:00.000Z' },
  ],
};

const v3: WidgetSnapshotV3 = {
  schemaVersion: 3,
  userId: 'user_1',
  subscriptions: [
    { id: 'sub_1', name: 'Netflix', amountCents: 1250, currency: 'USD', renewsAt: '2026-12-20T00:00:00.000Z', status: 'active' },
  ],
  generatedAt: '2026-12-19T00:00:00.000Z',
};

describe('iOS widget data migration runner', () => {
  it('detects versions and migrates v1 through v3 in one pass', () => {
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const metrics = { increment: jest.fn() };
    const runner = createWidgetDataMigrationRunner({ ...clock, logger, metrics });

    expect(runner.inspect(v1)).toBe(1);
    expect(runner.inspect(v3)).toBe(3);
    const result = runner.migrate(v1);
    expect(result).toMatchObject({ from: 1, to: 3, steps: 2, changed: true });
    expect(result.data).toEqual(v3);
    expect(logger.info).toHaveBeenCalledWith('ios_widget_data.migrated', expect.objectContaining({ from: 1, steps: 2 }));
    expect(metrics.increment).toHaveBeenCalledWith('ios_widget_data.migrated_total', 1, { from: '1' });
  });

  it('is idempotent for a current snapshot', () => {
    const runner = createWidgetDataMigrationRunner(clock);
    expect(runner.migrate(v3)).toEqual({ data: v3, from: 3, to: 3, steps: 0, changed: false });
  });

  it('migrates v2 by adding status and a clock-derived timestamp', () => {
    const runner = createWidgetDataMigrationRunner(clock);
    const result = runner.migrate(v2);
    expect(result.data.subscriptions[0].status).toBe('active');
    expect(result.data.generatedAt).toBe('2026-12-19T00:00:00.000Z');
  });

  it('fails closed for invalid and unknown payloads', () => {
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const runner = createWidgetDataMigrationRunner({ ...clock, logger });
    expect(() => runner.migrate(null)).toThrow(new WidgetDataError('INVALID_PAYLOAD', 'widget payload must be an object with a schemaVersion'));
    expect(() => runner.migrate({ schemaVersion: 9 })).toThrow(/unsupported widget schema version: 9/);
    expect(() => runner.migrate({ ...v1, upgrades: [{ ...v1.upgrades[0], amount: -1 }] })).toThrow(/amount must be a non-negative number/);
    expect(logger.warn).toHaveBeenCalled();
  });
});

describe('iOS widget data ADR', () => {
  it('renders the accepted decision record', () => {
    expect(IOS_WIDGET_DATA_ADR.status).toBe('Accepted');
    const markdown = renderAdrMarkdown();
    expect(markdown).toContain('# 0003: Typed migration runner for iOS widget data');
    expect(markdown).toContain('## Context');
    expect(markdown).toContain('## Consequences');
    expect(markdown).toContain('workers/src/jobs/iOS_widget_data/index.ts');
  });
});

describe('iOS widget data job', () => {
  it('persists migrated data only when it changed', async () => {
    const store = new InMemoryWidgetDataStore();
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const metrics = { increment: jest.fn() };
    const deps = { source: { load: async () => v1 }, store, ...clock, logger, metrics };

    expect(await runIOSWidgetDataJob({ userId: 'user_1' }, deps)).toMatchObject({
      ok: true,
      status: 'migrated',
      from: 1,
      to: 3,
    });
    expect(await store.load('user_1')).toEqual(v3);

    const second = await runIOSWidgetDataJob({ userId: 'user_1' }, {
      ...deps,
      source: { load: async () => store.load('user_1') },
    });
    expect(second).toMatchObject({ ok: true, status: 'up-to-date', steps: 0 });
    expect(store.size).toBe(1);
  });

  it('isolates source, store and migration failures', async () => {
    const base = { store: new InMemoryWidgetDataStore(), ...clock };
    const sourceFailure = await runIOSWidgetDataJob(
      { userId: 'user_1' },
      { ...base, source: { load: async () => { throw new Error('offline'); } } }
    );
    expect(sourceFailure).toMatchObject({ ok: false, status: 'failed', code: 'SOURCE_FAILED' });

    const storeFailure = await runIOSWidgetDataJob(
      { userId: 'user_1' },
      {
        ...base,
        source: { load: async () => v1 },
        store: { save: async () => { throw new Error('quota'); } },
      }
    );
    expect(storeFailure).toMatchObject({ ok: false, status: 'failed', code: 'STORE_FAILED' });

    const badPayload = await runIOSWidgetDataJob(
      { userId: '' },
      { ...base, source: { load: async () => v1 } }
    );
    expect(badPayload).toMatchObject({ ok: false, status: 'failed', code: 'INVALID_PAYLOAD' });
  });
});
