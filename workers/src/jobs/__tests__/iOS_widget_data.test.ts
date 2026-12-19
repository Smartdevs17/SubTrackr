import {
  createWidgetDataHandler,
  createWidgetDataJob,
  runWidgetDataJob,
  WidgetJobError,
  type WidgetDataJobInput,
  type WidgetSnapshot,
  type WidgetSubscriptionInput,
} from '../iOS_widget_data';

const NOW = Date.parse('2026-12-01T12:00:00.000Z');

const sub = (id = 'sub-1'): WidgetSubscriptionInput => ({
  id,
  name: 'Netflix',
  amountMinor: 1_499,
  currency: 'USD',
  billingCycle: 'monthly',
  nextBillingDate: '2026-12-20T00:00:00.000Z',
});

function fakeWriter() {
  const writes: WidgetSnapshot[] = [];
  let shouldFail = false;
  return {
    writes,
    failAlways(value: boolean) { shouldFail = value; },
    async write(snapshot: WidgetSnapshot) {
      if (shouldFail) throw new Error('store unavailable');
      writes.push(snapshot);
    },
  };
}

describe('iOS widget data job', () => {
  it('builds and writes on the first run', async () => {
    const writer = fakeWriter();
    const handler = createWidgetDataHandler({}, {}, {});
    const result = await runWidgetDataJob({ subscriptions: [sub()] }, { handler, writer, now: () => NOW });
    expect(result.status).toBe('built');
    expect(result.snapshot?.snapshotHash).toBeTruthy();
    expect(result.cacheHits).toBe(0);
    expect(result.cacheMisses).toBe(1);
    expect(writer.writes).toHaveLength(1);
  });

  it('reports unchanged and skips write when hash matches', async () => {
    const writer = fakeWriter();
    const handler = createWidgetDataHandler();
    let clock = NOW;
    const job = createWidgetDataJob({ writer, now: () => clock, handlerConfig: { snapshotTtlMs: 1 } });

    const first = await job.run({ subscriptions: [sub()], forceRebuild: true });
    expect(first.status).toBe('built');

    clock += 100;
    const second = await job.run({ subscriptions: [sub()], forceRebuild: true });
    expect(second.status).toBe('unchanged');
    expect(writer.writes).toHaveLength(1);
  });

  it('skips the rebuild when the snapshot is still fresh', async () => {
    const writer = fakeWriter();
    const handler = createWidgetDataHandler({ snapshotTtlMs: 300_000 });
    let clock = NOW;
    await runWidgetDataJob({ subscriptions: [sub()], forceRebuild: true }, { handler, writer, now: () => clock });

    clock += 1_000;
    const skipped = await runWidgetDataJob({ subscriptions: [sub()] }, { handler, writer, now: () => clock });
    expect(skipped.status).toBe('skipped');
    expect(skipped.snapshot).toBeNull();
    expect(writer.writes).toHaveLength(1);
  });

  it('forces a rebuild on forceRebuild=true even within the TTL', async () => {
    const writer = fakeWriter();
    const handler = createWidgetDataHandler({ snapshotTtlMs: 300_000 });
    let clock = NOW;
    await runWidgetDataJob({ subscriptions: [sub()], forceRebuild: true }, { handler, writer, now: () => clock });

    clock += 1_000;
    const forced = await runWidgetDataJob({ subscriptions: [sub('sub-2')], forceRebuild: true }, { handler, writer, now: () => clock });
    expect(forced.status).toBe('built');
    expect(writer.writes).toHaveLength(2);
  });

  it('propagates write errors as WidgetJobError', async () => {
    const writer = fakeWriter();
    writer.failAlways(true);
    const handler = createWidgetDataHandler({ snapshotTtlMs: 1 });
    // first call: handler fresh=false, builds, then fails to write
    await expect(
      runWidgetDataJob({ subscriptions: [sub()], forceRebuild: true }, { handler, writer, now: () => NOW })
    ).rejects.toThrow(WidgetJobError);
    await expect(
      runWidgetDataJob({ subscriptions: [sub('sub-99')], forceRebuild: true }, { handler, writer, now: () => NOW + 1 })
    ).rejects.toMatchObject({ code: 'WRITE_ERROR' });
  });

  it('rejects a non-array subscriptions input', async () => {
    const writer = fakeWriter();
    const handler = createWidgetDataHandler();
    await expect(
      runWidgetDataJob({ subscriptions: null as never }, { handler, writer })
    ).rejects.toThrow(WidgetJobError);
  });

  it('the factory warms the same cache across successive runs', async () => {
    const writer = fakeWriter();
    const job = createWidgetDataJob({ writer, handlerConfig: { snapshotTtlMs: 1 } });
    const first = await job.run({ subscriptions: [sub()], forceRebuild: true });
    expect(first.status).toBe('built');
    // second forceRebuild: TTL expired so it rebuilds, but hash unchanged → writer skipped
    const second = await job.run({ subscriptions: [sub()], forceRebuild: true });
    expect(second.status).toBe('unchanged');
    // snapshot object is reused (same reference)
    expect(second.snapshot).toBe(first.snapshot);
    expect(writer.writes).toHaveLength(1);
  });

  it('attaches userId to the result', async () => {
    const writer = fakeWriter();
    const handler = createWidgetDataHandler({ snapshotTtlMs: 300_000 });
    const result = await runWidgetDataJob({ subscriptions: [sub()], userId: 'u-42', forceRebuild: true }, { handler, writer, now: () => NOW });
    expect(result.userId).toBe('u-42');
    // second call within TTL — no forceRebuild → isFresh → skipped
    const skipped = await runWidgetDataJob({ subscriptions: [sub()], userId: 'u-42' }, { handler, writer, now: () => NOW + 1 });
    expect(skipped.status).toBe('skipped');
    expect(skipped.userId).toBe('u-42');
  });
});
