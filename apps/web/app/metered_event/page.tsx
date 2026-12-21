'use client';

/** Metered event console (issue #2403). */
import React, { useMemo, useState } from 'react';
import {
  MeteredEvent,
  eventId,
  stablePayload,
} from '../../../../backend/src/services/metered_event';

export interface MeteredEventPageProps {
  readonly tenantId: string;
  readonly onEmit?: (event: MeteredEvent) => Promise<void> | void;
}

export default function MeteredEventPage({ tenantId, onEmit }: MeteredEventPageProps) {
  const [name, setName] = useState('subscription.charged');
  const [payload, setPayload] = useState('{"amount":1000,"currency":"usd"}');
  const [status, setStatus] = useState<string | null>(null);

  const previewId = useMemo(() => {
    try {
      return eventId(tenantId, name, JSON.parse(payload), new Date().toISOString());
    } catch {
      return null;
    }
  }, [tenantId, name, payload]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    try {
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      const event: MeteredEvent = {
        id: eventId(tenantId, name, parsed, new Date().toISOString()),
        tenantId,
        name,
        occurredAt: new Date().toISOString(),
        payload: parsed,
      };
      await onEmit?.(event);
      setStatus(`Queued ${event.id}`);
    } catch (err) {
      setStatus(err instanceof Error ? err.message : 'Invalid payload');
    }
  }

  return (
    <main className="mx-auto max-w-2xl p-6" data-testid="metered-event-page">
      <h1 className="text-xl font-semibold">Metered events</h1>
      <p className="mt-1 text-sm text-gray-500">
        Deterministic event IDs make replay safe. Payload: {stablePayload(JSON.parse(payload || '{}'))}
      </p>
      <form onSubmit={submit} className="mt-4 space-y-3">
        <label className="block text-sm">
          Event name
          <input value={name} onChange={(e) => setName(e.target.value)} className="mt-1 w-full rounded border p-2" />
        </label>
        <label className="block text-sm">
          Payload (JSON)
          <textarea value={payload} onChange={(e) => setPayload(e.target.value)} className="mt-1 w-full rounded border p-2" />
        </label>
        <p className="text-xs text-gray-500" data-testid="event-id-preview">{previewId}</p>
        <button type="submit" className="rounded bg-indigo-600 px-4 py-2 text-white">Emit event</button>
      </form>
      {status && <p role="status" className="mt-3 text-sm">{status}</p>}
    </main>
  );
}
