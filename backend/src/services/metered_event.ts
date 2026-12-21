/**
 * Metered event service with deterministic replay (issue #2403).
 *
 * Event IDs are derived from the tenant, event name and normalized payload so
 * replaying the same logical event never creates a duplicate. A replay only
 * re-emits the original event; it never recomputes the payload.
 */

export interface MeteredEvent {
  readonly id: string;
  readonly tenantId: string;
  readonly name: string;
  readonly occurredAt: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly replayOf?: string;
}

export interface MeteredEventStore {
  findById(id: string): Promise<MeteredEvent | undefined>;
  save(event: MeteredEvent): Promise<void>;
}

export interface MeteredEventObservability {
  log?(message: string, fields?: Record<string, unknown>): void;
  metric?(name: string, value: number, tags?: Record<string, string>): void;
  trace?(operation: string, eventId: string): void;
}

export function stablePayload(payload: Record<string, unknown>): string {
  const normalize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(normalize);
    if (value && typeof value === 'object') {
      return Object.keys(value as object)
        .sort()
        .reduce<Record<string, unknown>>((acc, key) => {
          acc[key] = normalize((value as Record<string, unknown>)[key]);
          return acc;
        }, {});
    }
    return value;
  };
  return JSON.stringify(normalize(payload));
}

/** Deterministic hash (FNV-1a, no crypto dependency) used for event IDs. */
export function eventId(tenantId: string, name: string, payload: Record<string, unknown>, occurredAt: string): string {
  const input = `${tenantId}\u0000${name}\u0000${occurredAt}\u0000${stablePayload(payload)}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `evt_${hash.toString(16).padStart(8, '0')}`;
}

export async function emitMeteredEvent(
  store: MeteredEventStore,
  input: Omit<MeteredEvent, 'id' | 'replayOf'>,
  obs: MeteredEventObservability = {}
): Promise<MeteredEvent> {
  const id = eventId(input.tenantId, input.name, input.payload, input.occurredAt);
  const existing = await store.findById(id);
  if (existing) {
    obs.log?.('metered_event.duplicate_skipped', { id, tenantId: input.tenantId });
    obs.metric?.('metered_event.duplicate', 1, { name: input.name });
    return existing;
  }
  const event: MeteredEvent = { ...input, id };
  await store.save(event);
  obs.trace?.('metered_event.emit', id);
  obs.metric?.('metered_event.emitted', 1, { name: input.name });
  return event;
}

/**
 * Replay events in a deterministic order (tenant, occurredAt, id). Replays
 * always reference the original event and keep its payload unchanged.
 */
export async function replayMeteredEvents(
  store: MeteredEventStore,
  events: readonly MeteredEvent[],
  obs: MeteredEventObservability = {}
): Promise<MeteredEvent[]> {
  const ordered = [...events].sort(
    (a, b) =>
      a.tenantId.localeCompare(b.tenantId) ||
      a.occurredAt.localeCompare(b.occurredAt) ||
      a.id.localeCompare(b.id)
  );
  const replayed: MeteredEvent[] = [];
  for (const original of ordered) {
    const duplicate = await store.findById(original.id);
    if (duplicate) {
      replayed.push(duplicate);
      continue;
    }
    const replay: MeteredEvent = { ...original, replayOf: original.id };
    await store.save(replay);
    replayed.push(replay);
    obs.trace?.('metered_event.replay', replay.id);
  }
  obs.metric?.('metered_event.replayed', replayed.length);
  return replayed;
}
