import {
  CANCEL_REASON_CODES,
  CancelReasonValidationError,
  MemoryCancelReasonStore,
  canonicalJson,
  isValidCancelReasonCode,
  recordCancelReason,
  replayCancelReasons,
  verifyDeterministicReplay,
  type CancelReasonEvent,
  type CancelReasonObserver,
  type CancelReasonTraceSpan,
} from '../cancel_reason';

const makeEvent = (overrides: Partial<CancelReasonEvent> = {}): CancelReasonEvent => ({
  eventId: 'evt-1',
  subscriptionId: 'sub-1',
  tenantId: 'tenant-1',
  action: 'record',
  reason: 'too_expensive',
  note: 'Price increased too much',
  planId: 'pro-monthly',
  monthlyAmountCents: 2900,
  currency: 'USD',
  recordedAt: '2026-12-01T10:00:00.000Z',
  sequence: 0,
  ...overrides,
});

describe('Cancel Reason with Deterministic Replay', () => {
  describe('isValidCancelReasonCode & canonicalJson', () => {
    it('recognizes all canonical cancel reason codes and rejects unknown values', () => {
      for (const code of CANCEL_REASON_CODES) {
        expect(isValidCancelReasonCode(code)).toBe(true);
      }
      expect(isValidCancelReasonCode('unknown_code')).toBe(false);
      expect(isValidCancelReasonCode(null)).toBe(false);
    });

    it('produces identical canonical JSON regardless of key insertion order', () => {
      const a = { z: 1, a: { d: 4, b: 2 }, c: [1, { y: 2, x: 1 }] };
      const b = { c: [1, { x: 1, y: 2 }], a: { b: 2, d: 4 }, z: 1 };
      expect(canonicalJson(a)).toBe(canonicalJson(b));
    });
  });

  describe('recordCancelReason', () => {
    it('validates, normalizes, assigns sequence, and appends events idempotently', async () => {
      const store = new MemoryCancelReasonStore();
      const now = new Date('2026-12-10T12:00:00.000Z');

      const first = await recordCancelReason(
        {
          eventId: ' evt-100 ',
          subscriptionId: ' sub-100 ',
          tenantId: ' tenant-a ',
          reason: 'too_expensive',
          note: '  Too pricey  ',
          monthlyAmountCents: 4999,
          currency: 'eur',
          idempotencyKey: 'idem-100',
        },
        store,
        { now },
      );

      expect(first.appended).toBe(true);
      expect(first.event.eventId).toBe('evt-100');
      expect(first.event.currency).toBe('EUR');
      expect(first.event.note).toBe('Too pricey');
      expect(first.event.sequence).toBe(0);
      expect(first.event.recordedAt).toBe('2026-12-10T12:00:00.000Z');

      // Duplicate by idempotencyKey does not append again
      const dup = await recordCancelReason(
        {
          eventId: 'evt-101',
          subscriptionId: 'sub-100',
          tenantId: 'tenant-a',
          reason: 'too_expensive',
          idempotencyKey: 'idem-100',
        },
        store,
        { now },
      );
      expect(dup.appended).toBe(false);
      expect(dup.event.eventId).toBe('evt-100');

      const listed = await store.listEvents('tenant-a');
      expect(listed).toHaveLength(1);
    });

    it('throws CancelReasonValidationError on invalid input and emits error observability', async () => {
      const store = new MemoryCancelReasonStore();
      const errors: string[] = [];
      const metrics: Array<{ name: string; value: number; tags: Record<string, string> }> = [];
      const traces: CancelReasonTraceSpan[] = [];
      const observer: CancelReasonObserver = {
        logger: { error: (msg) => errors.push(msg) },
        onMetric: (name, value, tags) => metrics.push({ name, value, tags }),
        onTrace: (span) => traces.push(span),
      };

      await expect(
        recordCancelReason(
          {
            eventId: 'evt-bad',
            subscriptionId: 'sub-1',
            tenantId: 'tenant-1',
            reason: 'invalid_reason' as never,
          },
          store,
          { observer },
        ),
      ).rejects.toThrow(CancelReasonValidationError);

      expect(errors).toHaveLength(1);
      expect(JSON.parse(errors[0]).event).toBe('cancel_reason.record');
      expect(metrics[0].tags.status).toBe('error');
      expect(traces[0].status).toBe('error');
    });
  });

  describe('replayCancelReasons', () => {
    it('replays events deterministically regardless of input arrival order', () => {
      const events: CancelReasonEvent[] = [
        makeEvent({ eventId: 'evt-1', subscriptionId: 'sub-1', reason: 'too_expensive', monthlyAmountCents: 2000, sequence: 1 }),
        makeEvent({ eventId: 'evt-2', subscriptionId: 'sub-2', reason: 'not_using', monthlyAmountCents: 1000, sequence: 2 }),
        makeEvent({
          eventId: 'evt-3',
          subscriptionId: 'sub-1',
          action: 'amend',
          reason: 'found_alternative',
          note: 'Switched to competitor',
          sequence: 3,
          recordedAt: '2026-12-01T11:00:00.000Z',
        }),
        makeEvent({
          eventId: 'evt-4',
          subscriptionId: 'sub-2',
          action: 'reinstate',
          reason: 'not_using',
          sequence: 4,
          recordedAt: '2026-12-01T12:00:00.000Z',
        }),
      ];

      const forward = replayCancelReasons(events);
      const shuffled = replayCancelReasons([events[3], events[1], events[2], events[0]]);

      expect(forward.status).toBe('ok');
      expect(forward.stateHash).toBe(shuffled.stateHash);
      expect(forward.appliedCount).toBe(4);
      expect(forward.reinstatedCount).toBe(1);
      expect(Object.keys(forward.activeCancellations)).toEqual(['sub-1']);
      expect(forward.activeCancellations['sub-1'].reason).toBe('found_alternative');
      expect(forward.activeCancellations['sub-1'].amendmentCount).toBe(1);
      expect(forward.totalMrrLostCents).toBe(2000);
      expect(forward.byReason.found_alternative.count).toBe(1);
      expect(forward.byReason.found_alternative.share).toBe(1);
      expect(forward.byReason.not_using.count).toBe(0);
    });

    it('deduplicates repeated eventId and idempotencyKey entries', () => {
      const events = [
        makeEvent({ eventId: 'evt-1', idempotencyKey: 'k-1', sequence: 1 }),
        makeEvent({ eventId: 'evt-1', idempotencyKey: 'k-1', sequence: 1 }),
        makeEvent({ eventId: 'evt-2', idempotencyKey: 'k-1', sequence: 2 }),
      ];

      const result = replayCancelReasons(events);
      expect(result.appliedCount).toBe(1);
      expect(result.duplicateCount).toBe(2);
      expect(result.totalMrrLostCents).toBe(2900);
    });

    it('collects malformed events in rejectedEvents while still replaying valid events', () => {
      const events: unknown[] = [
        makeEvent({ eventId: 'evt-valid', sequence: 1 }),
        null,
        { eventId: 'evt-bad-reason', subscriptionId: 'sub-2', tenantId: 'tenant-1', reason: 'nope', recordedAt: '2026-12-01T00:00:00Z', sequence: 2 },
        { eventId: 'evt-bad-seq', subscriptionId: 'sub-3', tenantId: 'tenant-1', reason: 'other', recordedAt: '2026-12-01T00:00:00Z', sequence: -1 },
        { eventId: 'evt-bad-amt', subscriptionId: 'sub-4', tenantId: 'tenant-1', reason: 'other', recordedAt: '2026-12-01T00:00:00Z', sequence: 3, monthlyAmountCents: -50 },
      ];

      const result = replayCancelReasons(events);
      expect(result.status).toBe('partial');
      expect(result.appliedCount).toBe(1);
      expect(result.rejectedEvents).toHaveLength(4);
      expect(result.rejectedEvents.map((r) => r.code)).toEqual([
        'INVALID_EVENT',
        'UNKNOWN_REASON',
        'INVALID_SEQUENCE',
        'INVALID_AMOUNT',
      ]);
    });

    it('returns empty status for an empty event log', () => {
      const result = replayCancelReasons([]);
      expect(result.status).toBe('empty');
      expect(result.appliedCount).toBe(0);
      expect(result.totalMrrLostCents).toBe(0);
      expect(result.stateHash).toHaveLength(64);
    });

    it('filters by tenantId and emits structured observability hooks', () => {
      const logs: string[] = [];
      const metrics: Array<{ name: string; value: number }> = [];
      const traces: CancelReasonTraceSpan[] = [];
      const observer: CancelReasonObserver = {
        logger: { info: (msg) => logs.push(msg) },
        onMetric: (name, value) => metrics.push({ name, value }),
        onTrace: (span) => traces.push(span),
      };

      const result = replayCancelReasons(
        [
          makeEvent({ eventId: 'evt-1', tenantId: 'tenant-1', subscriptionId: 'sub-1', sequence: 1 }),
          makeEvent({ eventId: 'evt-2', tenantId: 'tenant-2', subscriptionId: 'sub-2', sequence: 2 }),
        ],
        { tenantId: 'tenant-1', observer },
      );

      expect(Object.keys(result.activeCancellations)).toEqual(['sub-1']);
      expect(logs).toHaveLength(1);
      expect(JSON.parse(logs[0]).stateHash).toBe(result.stateHash);
      expect(metrics.map((m) => m.name)).toContain('cancel_reason.replay.applied');
      expect(traces[0].name).toBe('cancel_reason.replay');
    });
  });

  describe('verifyDeterministicReplay', () => {
    it('confirms determinism and checks expectedHash', () => {
      const events = [
        makeEvent({ eventId: 'evt-1', subscriptionId: 'sub-1', sequence: 1 }),
        makeEvent({ eventId: 'evt-2', subscriptionId: 'sub-2', reason: 'poor_service', sequence: 2 }),
      ];

      const verification = verifyDeterministicReplay(events);
      expect(verification.deterministic).toBe(true);
      expect(verification.stateHash).toBe(verification.reversedStateHash);
      expect(verification.expectedHashMatched).toBe(true);

      const mismatch = verifyDeterministicReplay(events, { expectedHash: '0'.repeat(64) });
      expect(mismatch.deterministic).toBe(true);
      expect(mismatch.expectedHashMatched).toBe(false);
    });
  });
});
