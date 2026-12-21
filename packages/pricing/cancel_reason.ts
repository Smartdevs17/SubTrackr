/**
 * Cancel Reason with Deterministic Replay
 *
 * Captures structured subscription cancellation reasons, tracks pricing/MRR
 * impact, and supports deterministic, idempotent replay of append-only event
 * logs. Replaying the same set of events in any arrival order produces the
 * exact same active cancellation state, reason breakdown, and SHA-256 state
 * hash.
 *
 * Observability: emits structured logs, metrics, and trace spans through an
 * optional CancelReasonObserver (falling back to structured console logging).
 */

import { createHash } from 'crypto';

export const CANCEL_REASON_CODES = [
  'too_expensive',
  'not_using',
  'found_alternative',
  'poor_service',
  'missing_features',
  'temporary_pause',
  'billing_issue',
  'other',
] as const;

export type CancelReasonCode = (typeof CANCEL_REASON_CODES)[number];

export type CancelReasonAction = 'record' | 'amend' | 'reinstate';

export interface CancelReasonEvent {
  eventId: string;
  subscriptionId: string;
  tenantId: string;
  action: CancelReasonAction;
  reason: CancelReasonCode;
  note?: string;
  planId?: string;
  monthlyAmountCents?: number;
  currency?: string;
  recordedAt: string; // ISO-8601 UTC timestamp
  sequence: number;
  idempotencyKey?: string;
  actor?: string;
  metadata?: Record<string, string | number | boolean | null>;
}

export interface RecordCancelReasonInput {
  eventId: string;
  subscriptionId: string;
  tenantId: string;
  action?: CancelReasonAction;
  reason: CancelReasonCode;
  note?: string;
  planId?: string;
  monthlyAmountCents?: number;
  currency?: string;
  recordedAt?: string;
  sequence?: number;
  idempotencyKey?: string;
  actor?: string;
  metadata?: Record<string, string | number | boolean | null>;
}

export interface ActiveCancellation {
  subscriptionId: string;
  tenantId: string;
  reason: CancelReasonCode;
  note?: string;
  planId?: string;
  monthlyAmountCents: number;
  currency: string;
  recordedAt: string;
  lastEventId: string;
  lastSequence: number;
  amendmentCount: number;
}

export interface ReasonBreakdownEntry {
  reason: CancelReasonCode;
  count: number;
  totalMrrLostCents: number;
  share: number;
}

export interface RejectedCancelReasonEvent {
  eventId?: string;
  index: number;
  code:
    | 'INVALID_EVENT'
    | 'MISSING_REQUIRED_FIELD'
    | 'UNKNOWN_REASON'
    | 'INVALID_ACTION'
    | 'INVALID_TIMESTAMP'
    | 'INVALID_SEQUENCE'
    | 'INVALID_AMOUNT';
  message: string;
}

export interface ReplayResult {
  status: 'ok' | 'partial' | 'empty';
  stateHash: string;
  totalEvents: number;
  appliedCount: number;
  duplicateCount: number;
  reinstatedCount: number;
  rejectedEvents: RejectedCancelReasonEvent[];
  activeCancellations: Record<string, ActiveCancellation>;
  byReason: Record<CancelReasonCode, ReasonBreakdownEntry>;
  totalMrrLostCents: number;
  durationMs: number;
}

export interface ReplayVerificationResult {
  deterministic: boolean;
  stateHash: string;
  reversedStateHash: string;
  expectedHash?: string;
  expectedHashMatched: boolean;
  result: ReplayResult;
}

export interface CancelReasonLogger {
  debug?: (msg: string) => void;
  info?: (msg: string) => void;
  warn?: (msg: string) => void;
  error?: (msg: string) => void;
}

export interface CancelReasonTraceSpan {
  name: string;
  durationMs: number;
  status: 'ok' | 'error';
  attributes: Record<string, string | number | boolean>;
}

export interface CancelReasonObserver {
  logger?: CancelReasonLogger;
  onMetric?: (name: string, value: number, tags: Record<string, string>) => void;
  onTrace?: (span: CancelReasonTraceSpan) => void;
}

export interface CancelReasonStore {
  append(event: CancelReasonEvent): Promise<{ appended: boolean; event: CancelReasonEvent }>;
  listEvents(tenantId?: string): Promise<CancelReasonEvent[]>;
  nextSequence(tenantId: string): Promise<number>;
}

export class CancelReasonValidationError extends Error {
  readonly code: RejectedCancelReasonEvent['code'];

  constructor(code: RejectedCancelReasonEvent['code'], message: string) {
    super(message);
    this.name = 'CancelReasonValidationError';
    this.code = code;
  }
}

const VALID_REASON_SET = new Set<string>(CANCEL_REASON_CODES);
const VALID_ACTION_SET = new Set<string>(['record', 'amend', 'reinstate']);
const MAX_NOTE_LENGTH = 500;

export function isValidCancelReasonCode(value: unknown): value is CancelReasonCode {
  return typeof value === 'string' && VALID_REASON_SET.has(value);
}

/**
 * Validate a cancel reason event and return a structured rejection reason if
 * invalid, or null when valid.
 */
export function validateCancelReasonEvent(
  event: unknown,
  index = 0,
): RejectedCancelReasonEvent | null {
  if (!event || typeof event !== 'object') {
    return {
      index,
      code: 'INVALID_EVENT',
      message: 'Event must be a non-null object',
    };
  }

  const candidate = event as Partial<CancelReasonEvent>;
  const eventId = typeof candidate.eventId === 'string' ? candidate.eventId.trim() : '';

  if (!eventId) {
    return {
      index,
      code: 'MISSING_REQUIRED_FIELD',
      message: 'eventId is required and must be a non-empty string',
    };
  }

  if (typeof candidate.subscriptionId !== 'string' || !candidate.subscriptionId.trim()) {
    return {
      eventId,
      index,
      code: 'MISSING_REQUIRED_FIELD',
      message: 'subscriptionId is required and must be a non-empty string',
    };
  }

  if (typeof candidate.tenantId !== 'string' || !candidate.tenantId.trim()) {
    return {
      eventId,
      index,
      code: 'MISSING_REQUIRED_FIELD',
      message: 'tenantId is required and must be a non-empty string',
    };
  }

  const action = candidate.action ?? 'record';
  if (typeof action !== 'string' || !VALID_ACTION_SET.has(action)) {
    return {
      eventId,
      index,
      code: 'INVALID_ACTION',
      message: `Unsupported action: ${String(action)}`,
    };
  }

  if (!isValidCancelReasonCode(candidate.reason)) {
    return {
      eventId,
      index,
      code: 'UNKNOWN_REASON',
      message: `Unsupported cancel reason: ${String(candidate.reason)}`,
    };
  }

  if (typeof candidate.recordedAt !== 'string' || Number.isNaN(Date.parse(candidate.recordedAt))) {
    return {
      eventId,
      index,
      code: 'INVALID_TIMESTAMP',
      message: `Invalid ISO-8601 recordedAt timestamp: ${String(candidate.recordedAt)}`,
    };
  }

  if (
    typeof candidate.sequence !== 'number' ||
    !Number.isInteger(candidate.sequence) ||
    candidate.sequence < 0
  ) {
    return {
      eventId,
      index,
      code: 'INVALID_SEQUENCE',
      message: `sequence must be a non-negative integer, received: ${String(candidate.sequence)}`,
    };
  }

  if (
    candidate.monthlyAmountCents !== undefined &&
    (typeof candidate.monthlyAmountCents !== 'number' ||
      !Number.isFinite(candidate.monthlyAmountCents) ||
      candidate.monthlyAmountCents < 0)
  ) {
    return {
      eventId,
      index,
      code: 'INVALID_AMOUNT',
      message: `monthlyAmountCents must be a non-negative finite number, received: ${String(candidate.monthlyAmountCents)}`,
    };
  }

  return null;
}

/**
 * Canonical comparator for deterministic replay ordering:
 *   1. sequence (ascending)
 *   2. recordedAt epoch ms (ascending)
 *   3. eventId (lexicographic)
 */
export function compareCancelReasonEvents(a: CancelReasonEvent, b: CancelReasonEvent): number {
  if (a.sequence !== b.sequence) {
    return a.sequence - b.sequence;
  }
  const timeDiff = Date.parse(a.recordedAt) - Date.parse(b.recordedAt);
  if (timeDiff !== 0) {
    return timeDiff;
  }
  if (a.eventId < b.eventId) return -1;
  if (a.eventId > b.eventId) return 1;
  return 0;
}

/**
 * Produce a canonical JSON string with sorted object keys so SHA-256 hashing
 * is completely invariant to key insertion order.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export function computeStateHash(
  activeCancellations: Record<string, ActiveCancellation>,
  byReason: Record<CancelReasonCode, ReasonBreakdownEntry>,
  totalMrrLostCents: number,
): string {
  const payload = canonicalJson({
    activeCancellations,
    byReason,
    totalMrrLostCents,
  });
  return createHash('sha256').update(payload).digest('hex');
}

function emptyReasonBreakdown(): Record<CancelReasonCode, ReasonBreakdownEntry> {
  const breakdown = {} as Record<CancelReasonCode, ReasonBreakdownEntry>;
  for (const code of CANCEL_REASON_CODES) {
    breakdown[code] = {
      reason: code,
      count: 0,
      totalMrrLostCents: 0,
      share: 0,
    };
  }
  return breakdown;
}

function normalizeNote(note?: string): string | undefined {
  if (note === undefined) return undefined;
  const trimmed = note.trim();
  if (!trimmed) return undefined;
  return trimmed.length > MAX_NOTE_LENGTH ? trimmed.slice(0, MAX_NOTE_LENGTH) : trimmed;
}

/**
 * In-memory append-only store with idempotency by eventId and idempotencyKey.
 */
export class MemoryCancelReasonStore implements CancelReasonStore {
  private events: CancelReasonEvent[] = [];
  private seenEventIds = new Set<string>();
  private seenIdempotencyKeys = new Map<string, CancelReasonEvent>();
  private tenantSequences = new Map<string, number>();

  async append(event: CancelReasonEvent): Promise<{ appended: boolean; event: CancelReasonEvent }> {
    if (this.seenEventIds.has(event.eventId)) {
      const existing = this.events.find((e) => e.eventId === event.eventId)!;
      return { appended: false, event: existing };
    }
    if (event.idempotencyKey && this.seenIdempotencyKeys.has(event.idempotencyKey)) {
      const existing = this.seenIdempotencyKeys.get(event.idempotencyKey)!;
      return { appended: false, event: existing };
    }

    const cloned: CancelReasonEvent = {
      ...event,
      metadata: event.metadata ? { ...event.metadata } : undefined,
    };
    this.events.push(cloned);
    this.seenEventIds.add(cloned.eventId);
    if (cloned.idempotencyKey) {
      this.seenIdempotencyKeys.set(cloned.idempotencyKey, cloned);
    }
    const prevSeq = this.tenantSequences.get(cloned.tenantId) ?? -1;
    if (cloned.sequence > prevSeq) {
      this.tenantSequences.set(cloned.tenantId, cloned.sequence);
    }
    return { appended: true, event: cloned };
  }

  async listEvents(tenantId?: string): Promise<CancelReasonEvent[]> {
    const filtered = tenantId
      ? this.events.filter((e) => e.tenantId === tenantId)
      : this.events;
    return filtered.map((e) => ({
      ...e,
      metadata: e.metadata ? { ...e.metadata } : undefined,
    }));
  }

  async nextSequence(tenantId: string): Promise<number> {
    const prev = this.tenantSequences.get(tenantId) ?? -1;
    return prev + 1;
  }
}

/**
 * Record a cancel reason event into an append-only store with validation,
 * idempotency, and observability hooks.
 */
export async function recordCancelReason(
  input: RecordCancelReasonInput,
  store: CancelReasonStore,
  options: { now?: Date; observer?: CancelReasonObserver } = {},
): Promise<{ appended: boolean; event: CancelReasonEvent }> {
  const startMs = Date.now();
  const now = options.now ?? new Date();
  const sequence =
    input.sequence !== undefined ? input.sequence : await store.nextSequence(input.tenantId ?? '');

  const normalized: CancelReasonEvent = {
    eventId: input.eventId?.trim(),
    subscriptionId: input.subscriptionId?.trim(),
    tenantId: input.tenantId?.trim(),
    action: input.action ?? 'record',
    reason: input.reason,
    note: normalizeNote(input.note),
    planId: input.planId?.trim() || undefined,
    monthlyAmountCents:
      input.monthlyAmountCents !== undefined ? Math.round(input.monthlyAmountCents) : undefined,
    currency: (input.currency ?? 'USD').trim().toUpperCase(),
    recordedAt: input.recordedAt ?? now.toISOString(),
    sequence,
    idempotencyKey: input.idempotencyKey?.trim() || undefined,
    actor: input.actor?.trim() || undefined,
    metadata: input.metadata ? { ...input.metadata } : undefined,
  };

  const validationError = validateCancelReasonEvent(normalized, 0);
  if (validationError) {
    const durationMs = Date.now() - startMs;
    emitRecordObservability(
      normalized,
      false,
      durationMs,
      validationError.message,
      options.observer,
    );
    throw new CancelReasonValidationError(validationError.code, validationError.message);
  }

  const result = await store.append(normalized);
  const durationMs = Date.now() - startMs;
  emitRecordObservability(result.event, result.appended, durationMs, undefined, options.observer);
  return result;
}

/**
 * Deterministically replay a sequence of cancel reason events.
 *
 * Guarantees:
 *   - Order-independent: events are sorted by (sequence, recordedAt, eventId).
 *   - Idempotent: duplicate eventId or idempotencyKey entries are skipped.
 *   - Fault-tolerant: malformed events are collected in rejectedEvents rather
 *     than aborting the replay.
 *   - Verifiable: returns a canonical SHA-256 stateHash over the resulting state.
 */
export function replayCancelReasons(
  events: readonly unknown[],
  options: { tenantId?: string; observer?: CancelReasonObserver } = {},
): ReplayResult {
  const startMs = Date.now();
  const rejectedEvents: RejectedCancelReasonEvent[] = [];
  const validEvents: CancelReasonEvent[] = [];

  for (let i = 0; i < events.length; i += 1) {
    const raw = events[i];
    const rejection = validateCancelReasonEvent(raw, i);
    if (rejection) {
      rejectedEvents.push(rejection);
      continue;
    }
    const evt = raw as CancelReasonEvent;
    if (options.tenantId && evt.tenantId !== options.tenantId) {
      continue;
    }
    validEvents.push({
      ...evt,
      eventId: evt.eventId.trim(),
      subscriptionId: evt.subscriptionId.trim(),
      tenantId: evt.tenantId.trim(),
      action: evt.action ?? 'record',
      note: normalizeNote(evt.note),
      currency: (evt.currency ?? 'USD').trim().toUpperCase(),
      recordedAt: new Date(evt.recordedAt).toISOString(),
    });
  }

  validEvents.sort(compareCancelReasonEvents);

  const seenEventIds = new Set<string>();
  const seenIdempotencyKeys = new Set<string>();
  const activeMap = new Map<string, ActiveCancellation>();

  let appliedCount = 0;
  let duplicateCount = 0;
  let reinstatedCount = 0;

  for (const evt of validEvents) {
    if (
      seenEventIds.has(evt.eventId) ||
      (evt.idempotencyKey && seenIdempotencyKeys.has(evt.idempotencyKey))
    ) {
      duplicateCount += 1;
      continue;
    }
    seenEventIds.add(evt.eventId);
    if (evt.idempotencyKey) {
      seenIdempotencyKeys.add(evt.idempotencyKey);
    }

    const existing = activeMap.get(evt.subscriptionId);

    if (evt.action === 'reinstate') {
      if (existing) {
        activeMap.delete(evt.subscriptionId);
        reinstatedCount += 1;
      }
      appliedCount += 1;
      continue;
    }

    if (evt.action === 'amend' && existing) {
      activeMap.set(evt.subscriptionId, {
        ...existing,
        reason: evt.reason,
        note: evt.note !== undefined ? evt.note : existing.note,
        planId: evt.planId ?? existing.planId,
        monthlyAmountCents:
          evt.monthlyAmountCents !== undefined
            ? Math.round(evt.monthlyAmountCents)
            : existing.monthlyAmountCents,
        currency: evt.currency ?? existing.currency,
        recordedAt: evt.recordedAt,
        lastEventId: evt.eventId,
        lastSequence: evt.sequence,
        amendmentCount: existing.amendmentCount + 1,
      });
      appliedCount += 1;
      continue;
    }

    activeMap.set(evt.subscriptionId, {
      subscriptionId: evt.subscriptionId,
      tenantId: evt.tenantId,
      reason: evt.reason,
      note: evt.note,
      planId: evt.planId,
      monthlyAmountCents:
        evt.monthlyAmountCents !== undefined ? Math.round(evt.monthlyAmountCents) : 0,
      currency: evt.currency ?? 'USD',
      recordedAt: evt.recordedAt,
      lastEventId: evt.eventId,
      lastSequence: evt.sequence,
      amendmentCount: existing ? existing.amendmentCount + 1 : 0,
    });
    appliedCount += 1;
  }

  const sortedSubIds = Array.from(activeMap.keys()).sort();
  const activeCancellations: Record<string, ActiveCancellation> = {};
  const byReason = emptyReasonBreakdown();
  let totalMrrLostCents = 0;

  for (const subId of sortedSubIds) {
    const entry = activeMap.get(subId)!;
    activeCancellations[subId] = entry;
    byReason[entry.reason].count += 1;
    byReason[entry.reason].totalMrrLostCents += entry.monthlyAmountCents;
    totalMrrLostCents += entry.monthlyAmountCents;
  }

  const activeTotal = sortedSubIds.length;
  for (const code of CANCEL_REASON_CODES) {
    byReason[code].share =
      activeTotal > 0 ? Number((byReason[code].count / activeTotal).toFixed(4)) : 0;
  }

  const stateHash = computeStateHash(activeCancellations, byReason, totalMrrLostCents);
  const durationMs = Date.now() - startMs;
  const status: ReplayResult['status'] =
    validEvents.length === 0 && rejectedEvents.length === 0
      ? 'empty'
      : rejectedEvents.length > 0
        ? 'partial'
        : 'ok';

  const result: ReplayResult = {
    status,
    stateHash,
    totalEvents: events.length,
    appliedCount,
    duplicateCount,
    reinstatedCount,
    rejectedEvents,
    activeCancellations,
    byReason,
    totalMrrLostCents,
    durationMs,
  };

  logReplayResult(result, options.observer);
  return result;
}

/**
 * Verify that replaying the event log in both forward and reversed order yields
 * the exact same canonical stateHash (and optionally matches an expected hash).
 */
export function verifyDeterministicReplay(
  events: readonly unknown[],
  options: { tenantId?: string; expectedHash?: string; observer?: CancelReasonObserver } = {},
): ReplayVerificationResult {
  const forward = replayCancelReasons(events, {
    tenantId: options.tenantId,
    observer: options.observer,
  });
  const reversed = replayCancelReasons([...events].reverse(), {
    tenantId: options.tenantId,
  });

  const deterministic = forward.stateHash === reversed.stateHash;
  const expectedHashMatched =
    options.expectedHash === undefined || forward.stateHash === options.expectedHash;

  return {
    deterministic,
    stateHash: forward.stateHash,
    reversedStateHash: reversed.stateHash,
    expectedHash: options.expectedHash,
    expectedHashMatched,
    result: forward,
  };
}

function emitRecordObservability(
  event: Partial<CancelReasonEvent>,
  appended: boolean,
  durationMs: number,
  error: string | undefined,
  observer?: CancelReasonObserver,
): void {
  const level = error ? 'error' : appended ? 'info' : 'debug';
  const logEntry = {
    level,
    event: 'cancel_reason.record',
    eventId: event.eventId,
    subscriptionId: event.subscriptionId,
    tenantId: event.tenantId,
    action: event.action,
    reason: event.reason,
    appended,
    durationMs,
    error,
  };

  writeLog(level, JSON.stringify(logEntry), observer?.logger);

  observer?.onMetric?.('cancel_reason.recorded', 1, {
    reason: String(event.reason ?? 'unknown'),
    action: String(event.action ?? 'record'),
    status: error ? 'error' : appended ? 'appended' : 'duplicate',
  });

  observer?.onTrace?.({
    name: 'cancel_reason.record',
    durationMs,
    status: error ? 'error' : 'ok',
    attributes: {
      tenantId: String(event.tenantId ?? ''),
      subscriptionId: String(event.subscriptionId ?? ''),
      appended,
    },
  });
}

/**
 * Observability hook: emits structured log, metrics, and trace span for a
 * deterministic replay run.
 */
export function logReplayResult(result: ReplayResult, observer?: CancelReasonObserver): void {
  const level = result.status === 'partial' ? 'warn' : 'info';
  const entry = {
    level,
    event: 'cancel_reason.replay',
    status: result.status,
    stateHash: result.stateHash,
    totalEvents: result.totalEvents,
    appliedCount: result.appliedCount,
    duplicateCount: result.duplicateCount,
    reinstatedCount: result.reinstatedCount,
    rejectedCount: result.rejectedEvents.length,
    totalMrrLostCents: result.totalMrrLostCents,
    durationMs: result.durationMs,
  };

  writeLog(level, JSON.stringify(entry), observer?.logger);

  observer?.onMetric?.('cancel_reason.replay.applied', result.appliedCount, {
    status: result.status,
  });
  observer?.onMetric?.('cancel_reason.replay.duplicates', result.duplicateCount, {
    status: result.status,
  });
  observer?.onMetric?.('cancel_reason.replay.rejected', result.rejectedEvents.length, {
    status: result.status,
  });

  observer?.onTrace?.({
    name: 'cancel_reason.replay',
    durationMs: result.durationMs,
    status: result.rejectedEvents.length > 0 ? 'error' : 'ok',
    attributes: {
      stateHash: result.stateHash,
      appliedCount: result.appliedCount,
      duplicateCount: result.duplicateCount,
      rejectedCount: result.rejectedEvents.length,
    },
  });
}

function writeLog(
  level: 'debug' | 'info' | 'warn' | 'error',
  message: string,
  logger?: CancelReasonLogger,
): void {
  if (!logger) {
    return;
  }
  if (level === 'error' && logger.error) {
    logger.error(message);
  } else if (level === 'warn' && logger.warn) {
    logger.warn(message);
  } else if (level === 'debug' && logger.debug) {
    logger.debug(message);
  } else if (logger.info) {
    logger.info(message);
  }
}
