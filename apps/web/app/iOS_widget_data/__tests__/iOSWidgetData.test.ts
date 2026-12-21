import {
  createIOSWidgetDataController,
  InMemoryWidgetDataStore,
  type WidgetSnapshotV1,
  type WidgetSnapshotV3,
} from '../index';

const NOW = Date.parse('2026-12-19T00:00:00.000Z');
const clock = { now: () => NOW };

const v1Payload: WidgetSnapshotV1 = {
  schemaVersion: 1,
  userId: 'user_1',
  upgrades: [
    {
      id: 'sub_1',
      name: 'Netflix',
      amount: 15.49,
      renewalDate: '2026-12-20T00:00:00.000Z',
    },
  ],
};

const v3Payload: WidgetSnapshotV3 = {
  schemaVersion: 3,
  userId: 'user_1',
  subscriptions: [
    {
      id: 'sub_1',
      name: 'Netflix',
      amountCents: 1549,
      currency: 'USD',
      renewsAt: '2026-12-20T00:00:00.000Z',
      status: 'active',
    },
  ],
  generatedAt: '2026-12-19T00:00:00.000Z',
};

describe('createIOSWidgetDataController', () => {
  describe('migrateWidget', () => {
    it('migrates a v1 payload to v3 and returns ok result', async () => {
      const controller = createIOSWidgetDataController({ ...clock });
      const result = await controller.migrateWidget('user_1', v1Payload);

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.data.status).toBe('migrated');
      expect(result.data.from).toBe(1);
      expect(result.data.to).toBe(3);
    });

    it('is idempotent for a v3 payload', async () => {
      const controller = createIOSWidgetDataController({ ...clock });
      const result = await controller.migrateWidget('user_1', v3Payload);

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.data.status).toBe('up-to-date');
      expect(result.data.steps).toBe(0);
    });

    it('returns an error result for an invalid payload', async () => {
      const controller = createIOSWidgetDataController({ ...clock });
      const result = await controller.migrateWidget('user_1', null);

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('expected error');
      expect(result.code).toBe('INVALID_PAYLOAD');
    });

    it('returns an error result when userId is empty', async () => {
      const controller = createIOSWidgetDataController({ ...clock });
      const result = await controller.migrateWidget('', v1Payload);
      expect(result.ok).toBe(false);
    });

    it('persists migrated snapshot to the injected store', async () => {
      const store = new InMemoryWidgetDataStore();
      const controller = createIOSWidgetDataController({ ...clock, store });

      const result = await controller.migrateWidget('user_1', v1Payload);
      expect(result.ok).toBe(true);

      const saved = await store.load('user_1');
      expect(saved?.schemaVersion).toBe(3);
    });
  });

  describe('migrateBatch', () => {
    it('migrates all users successfully', async () => {
      const controller = createIOSWidgetDataController({ ...clock });
      const result = await controller.migrateBatch([
        { userId: 'user_1', rawPayload: v1Payload },
        { userId: 'user_2', rawPayload: { ...v1Payload, userId: 'user_2' } },
      ]);

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.data.total).toBe(2);
      expect(result.data.succeeded).toHaveLength(2);
      expect(result.data.failed).toHaveLength(0);
      expect(result.data.partial).toBe(false);
    });

    it('reports partial: true when some users fail', async () => {
      const controller = createIOSWidgetDataController({ ...clock });
      const result = await controller.migrateBatch([
        { userId: 'user_1', rawPayload: v1Payload },
        { userId: 'user_2', rawPayload: null },
      ]);

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.data.partial).toBe(true);
      expect(result.data.succeeded).toHaveLength(1);
      expect(result.data.failed).toHaveLength(1);
      expect(result.data.failed[0]?.userId).toBe('user_2');
    });

    it('returns ok:false when every user fails', async () => {
      const controller = createIOSWidgetDataController({ ...clock });
      const result = await controller.migrateBatch([
        { userId: 'user_1', rawPayload: null },
        { userId: 'user_2', rawPayload: undefined },
      ]);

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('expected error');
      expect(result.code).toBe('ALL_FAILED');
    });

    it('handles an empty batch', async () => {
      const controller = createIOSWidgetDataController({ ...clock });
      const result = await controller.migrateBatch([]);

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.data.total).toBe(0);
      expect(result.data.partial).toBe(false);
    });
  });

  describe('inspectSchema', () => {
    it('returns the correct version for known payloads', () => {
      const controller = createIOSWidgetDataController({ ...clock });
      expect(controller.inspectSchema(v1Payload)).toBe(1);
      expect(controller.inspectSchema(v3Payload)).toBe(3);
    });

    it('returns null for invalid or unknown payloads', () => {
      const controller = createIOSWidgetDataController({ ...clock });
      expect(controller.inspectSchema(null)).toBeNull();
      expect(controller.inspectSchema({ schemaVersion: 99 })).toBeNull();
      expect(controller.inspectSchema({})).toBeNull();
    });
  });
});
