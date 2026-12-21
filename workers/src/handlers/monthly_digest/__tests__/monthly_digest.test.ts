import {
  MONTHLY_DIGEST_SCHEMA_VERSION,
  type DigestContent,
  type DigestStateRecord,
} from '../../../../ml-service/app/monthly_digest';
import { createMonthlyDigestHandler, type MonthlyDigestHandlerDeps } from '../index';

const at = new Date('2026-11-15T00:00:00.000Z');
const user = {
  userId: 'user-1',
  email: 'user@example.com',
  timezone: 'UTC',
  locale: 'en',
};
const content: DigestContent = {
  period: '2026-11',
  entries: [
    {
      subscriptionId: 'sub-1',
      name: 'Streaming',
      amountMinor: 1299,
      currency: 'USD',
      renewedAt: '2026-11-02T00:00:00.000Z',
    },
  ],
  totalMinor: 1299,
  currency: 'USD',
};

function deps(initial?: DigestStateRecord): MonthlyDigestHandlerDeps & {
  saved: DigestStateRecord[];
  sent: number;
} {
  let current = initial;
  const saved: DigestStateRecord[] = [];
  let sent = 0;
  return {
    saved,
    get sent() {
      return sent;
    },
    store: {
      async load() {
        return current;
      },
      async save(record) {
        current = record;
        saved.push(record);
        return record;
      },
    },
    delivery: {
      async send() {
        sent += 1;
      },
    },
    users: {
      async load(userId) {
        return userId === user.userId ? user : undefined;
      },
    },
    now: () => at,
  };
}

describe('monthly digest worker handler', () => {
  it('collects, sends and delivers a digest', async () => {
    const d = deps();
    const handler = createMonthlyDigestHandler(d);
    const collected = await handler.process({
      userId: user.userId,
      period: '2026-11',
      event: 'COLLECTION_STARTED',
    });
    expect(collected.applied).toBe(true);
    expect(await handler.process({
      userId: user.userId,
      period: '2026-11',
      event: 'COLLECTION_COMPLETED',
      content,
    })).toEqual(expect.objectContaining({ applied: true }));
    const sending = await handler.process({
      userId: user.userId,
      period: '2026-11',
      event: 'SEND_STARTED',
    });
    expect(sending.applied).toBe(true);
    expect(sending.delivered).toBe(true);
    expect(d.sent).toBe(1);
    expect(d.saved.at(-1)?.state).toBe('sending');
  });

  it('does not persist or deliver rejected events', async () => {
    const d = deps();
    const result = await createMonthlyDigestHandler(d).process({
      userId: user.userId,
      period: '2026-11',
      event: 'SEND_SUCCEEDED',
    });
    expect(result.applied).toBe(false);
    expect(result.decision.reason).toBe('illegal_transition');
    expect(d.saved).toHaveLength(0);
    expect(d.sent).toBe(0);
  });

  it('guards duplicate sends for a completed period', async () => {
    const sent: DigestStateRecord = {
      userId: user.userId,
      period: '2026-11',
      state: 'sent',
      attempt: 1,
      updatedAt: at.toISOString(),
      schemaVersion: MONTHLY_DIGEST_SCHEMA_VERSION,
    };
    const d = deps(sent);
    const result = await createMonthlyDigestHandler(d).process({
      userId: user.userId,
      period: '2026-11',
      event: 'SEND_SUCCEEDED',
    });
    expect(result.applied).toBe(false);
    expect(result.decision.replay).toBe(true);
    expect(d.saved).toHaveLength(0);
  });

  it('emits observability hooks for applied and rejected events', async () => {
    const d = deps();
    const observability = { log: jest.fn(), metric: jest.fn(), trace: jest.fn() };
    const handler = createMonthlyDigestHandler({ ...d, observability });
    await handler.process({ userId: user.userId, period: '2026-11', event: 'COLLECTION_STARTED' });
    await handler.process({ userId: user.userId, period: '2026-11', event: 'SEND_SUCCEEDED' });
    expect(observability.metric).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'monthly_digest.transitions' }),
    );
    expect(observability.metric).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'monthly_digest.guards' }),
    );
    expect(observability.trace).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'monthly_digest.commit', status: 'ok' }),
    );
  });

  it('surfaces store and delivery failures as retryable', async () => {
    const base = deps();
    const failingStore = createMonthlyDigestHandler({
      ...base,
      store: {
        load: async () => {
          throw new Error('db down');
        },
        save: async (record) => record,
      },
    });
    await expect(
      failingStore.process({ userId: user.userId, period: '2026-11', event: 'COLLECTION_STARTED' }),
    ).rejects.toThrow(expect.objectContaining({ retryable: true }));

    const sending: DigestStateRecord = {
      userId: user.userId,
      period: '2026-11',
      state: 'ready',
      attempt: 0,
      updatedAt: at.toISOString(),
      schemaVersion: MONTHLY_DIGEST_SCHEMA_VERSION,
    };
    const failingDelivery = createMonthlyDigestHandler({
      ...deps(sending),
      delivery: {
        send: async () => {
          throw new Error('smtp down');
        },
      },
    });
    await expect(
      failingDelivery.process({ userId: user.userId, period: '2026-11', event: 'SEND_STARTED' }),
    ).rejects.toThrow(expect.objectContaining({ retryable: true }));
  });

  it('offers preview, collect and initial helpers', async () => {
    const handler = createMonthlyDigestHandler(deps());
    expect(handler.initial(user.userId, '2026-11').state).toBe('idle');
    expect(handler.collect('2026-11', content.entries).totalMinor).toBe(1299);
    expect(
      handler.preview(undefined, {
        userId: user.userId,
        period: '2026-11',
        event: 'COLLECTION_STARTED',
        occurredAt: at.toISOString(),
      }).allowed,
    ).toBe(true);
    expect(handler.transitions.length).toBeGreaterThan(0);
  });
});
