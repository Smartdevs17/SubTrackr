import { describe, expect, it } from 'vitest';
import { emitMeteredEvent, eventId, replayMeteredEvents, type MeteredEvent, type MeteredEventStore } from './metered_event';

function memoryStore(initial: MeteredEvent[] = []): MeteredEventStore {
  const events = new Map(initial.map((e) => [e.id, e]));
  return {
    async findById(id) { return events.get(id); },
    async save(event) { events.set(event.id, event); },
  };
}

const base = { tenantId: 't1', name: 'tip', occurredAt: '2026-01-01T00:00:00Z', payload: { amount: 5 } } as const;

describe('metered events', () => {
  it('derives a stable id independent of key order', () => {
    expect(eventId('t1', 'tip', { a: 1, b: 2 }, base.occurredAt)).toBe(
      eventId('t1', 'tip', { b: 2, a: 1 }, base.occurredAt)
    );
  });

  it('does not duplicate an event with the same id', async () => {
    const store = memoryStore();
    const first = await emitMeteredEvent(store, base);
    const second = await emitMeteredEvent(store, base);
    expect(second.id).toBe(first.id);
  });

  it('replays deterministically and preserves the original payload', async () => {
    const original: MeteredEvent = { ...base, id: eventId(base.tenantId, base.name, base.payload, base.occurredAt) };
    const store = memoryStore([original]);
    const [replayed] = await replayMeteredEvents(store, [original]);
    expect(replayed?.payload).toEqual(original.payload);
    expect(replayed?.replayOf).toBe(original.id);
  });
});
