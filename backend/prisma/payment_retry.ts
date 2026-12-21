import {
  normalizeFailureReason,
  type PaymentFailureReason,
} from '../src/services/payment_retry/index';

export type PaymentRetryWriteStatus = 'pending' | 'scheduled' | 'succeeded' | 'terminal';

export interface PaymentRetryWriteIntent {
  subscriptionId: string;
  invoiceId: string;
  idempotencyKey: string;
  attempt: number;
  reason: PaymentFailureReason | string;
  status: PaymentRetryWriteStatus;
  amountCents?: number;
  currency?: string;
  nextRetryAtMs?: number | null;
  updatedAtMs: number;
}

/**
 * Compact wire representation for coalesced payment retry writes.
 * Short keys and omitted optional/null fields shrink mobile-to-server payloads.
 */
export interface CompactPaymentRetryWrite {
  /** subscriptionId */
  s: string;
  /** invoiceId */
  i: string;
  /** idempotencyKey */
  k: string;
  /** attempt */
  a: number;
  /** normalized reason */
  r: PaymentFailureReason;
  /** status */
  st: PaymentRetryWriteStatus;
  /** updatedAtMs */
  ts: number;
  /** amountCents (optional) */
  amt?: number;
  /** currency (optional) */
  cur?: string;
  /** nextRetryAtMs (optional) */
  nxt?: number;
}

export interface PaymentRetryRecord {
  subscriptionId: string;
  invoiceId: string;
  idempotencyKey: string;
  attempt: number;
  reason: PaymentFailureReason;
  status: PaymentRetryWriteStatus;
  amountCents: number | null;
  currency: string | null;
  nextRetryAtMs: number | null;
  updatedAtMs: number;
}

export interface PaymentRetryObservability {
  logger?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
    error: (msg: string, meta?: Record<string, unknown>) => void;
  };
  metrics?: {
    increment: (name: string, value?: number, tags?: Record<string, string>) => void;
    histogram: (name: string, value: number, tags?: Record<string, string>) => void;
  };
}

export interface PrismaPaymentRetryDelegate {
  findUnique: (args: {
    where: { subscriptionId_invoiceId: { subscriptionId: string; invoiceId: string } };
  }) => Promise<PaymentRetryRecord | null>;
  upsert: (args: {
    where: { subscriptionId_invoiceId: { subscriptionId: string; invoiceId: string } };
    create: PaymentRetryRecord;
    update: Partial<PaymentRetryRecord>;
  }) => Promise<PaymentRetryRecord>;
}

export interface PrismaPaymentRetryClient {
  paymentRetry: PrismaPaymentRetryDelegate;
  $transaction: <T>(fn: (tx: PrismaPaymentRetryClient) => Promise<T>) => Promise<T>;
}

export interface PersistCoalescedRetriesOptions extends PaymentRetryObservability {
  chunkSize?: number;
}

export interface PersistCoalescedRetriesResult {
  received: number;
  coalesced: number;
  persisted: number;
  skippedStale: number;
  chunks: number;
  durationMs: number;
}

export class PaymentRetryWriteValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PaymentRetryWriteValidationError';
  }
}

const VALID_STATUSES = new Set<PaymentRetryWriteStatus>([
  'pending',
  'scheduled',
  'succeeded',
  'terminal',
]);

const STATUS_PRIORITY: Record<PaymentRetryWriteStatus, number> = {
  pending: 0,
  scheduled: 1,
  terminal: 2,
  succeeded: 3,
};

const DEFAULT_CHUNK_SIZE = 50;

export function retryCoalesceKey(subscriptionId: string, invoiceId: string): string {
  return `${subscriptionId}::${invoiceId}`;
}

export function encodeCompactRetryWrite(intent: PaymentRetryWriteIntent): CompactPaymentRetryWrite {
  const normalizedReason = normalizeFailureReason(intent.reason);
  const compact: CompactPaymentRetryWrite = {
    s: intent.subscriptionId.trim(),
    i: intent.invoiceId.trim(),
    k: intent.idempotencyKey.trim(),
    a: Math.max(1, Math.floor(intent.attempt)),
    r: normalizedReason,
    st: intent.status,
    ts: Math.floor(intent.updatedAtMs),
  };

  if (typeof intent.amountCents === 'number' && Number.isFinite(intent.amountCents)) {
    compact.amt = Math.round(intent.amountCents);
  }
  if (typeof intent.currency === 'string' && intent.currency.trim().length > 0) {
    compact.cur = intent.currency.trim().toUpperCase();
  }
  if (typeof intent.nextRetryAtMs === 'number' && Number.isFinite(intent.nextRetryAtMs)) {
    compact.nxt = Math.floor(intent.nextRetryAtMs);
  }

  return compact;
}

export function decodeCompactRetryWrite(
  input: CompactPaymentRetryWrite | PaymentRetryWriteIntent,
): PaymentRetryRecord {
  const isCompact = 's' in input;
  const subscriptionId = (isCompact ? input.s : input.subscriptionId)?.trim();
  const invoiceId = (isCompact ? input.i : input.invoiceId)?.trim();
  const idempotencyKey = (isCompact ? input.k : input.idempotencyKey)?.trim();
  const rawAttempt = isCompact ? input.a : input.attempt;
  const rawReason = isCompact ? input.r : input.reason;
  const status = isCompact ? input.st : input.status;
  const updatedAtMs = isCompact ? input.ts : input.updatedAtMs;
  const amountCents = isCompact ? input.amt : input.amountCents;
  const currency = isCompact ? input.cur : input.currency;
  const nextRetryAtMs = isCompact ? input.nxt : input.nextRetryAtMs;

  if (!subscriptionId) {
    throw new PaymentRetryWriteValidationError('subscriptionId is required');
  }
  if (!invoiceId) {
    throw new PaymentRetryWriteValidationError('invoiceId is required');
  }
  if (!idempotencyKey) {
    throw new PaymentRetryWriteValidationError('idempotencyKey is required');
  }
  if (typeof rawAttempt !== 'number' || !Number.isFinite(rawAttempt) || rawAttempt < 1) {
    throw new PaymentRetryWriteValidationError('attempt must be a positive number');
  }
  if (!VALID_STATUSES.has(status)) {
    throw new PaymentRetryWriteValidationError(`invalid payment retry status: ${String(status)}`);
  }
  if (typeof updatedAtMs !== 'number' || !Number.isFinite(updatedAtMs) || updatedAtMs < 0) {
    throw new PaymentRetryWriteValidationError('updatedAtMs must be a non-negative number');
  }

  return {
    subscriptionId,
    invoiceId,
    idempotencyKey,
    attempt: Math.floor(rawAttempt),
    reason: normalizeFailureReason(rawReason),
    status,
    amountCents:
      typeof amountCents === 'number' && Number.isFinite(amountCents)
        ? Math.round(amountCents)
        : null,
    currency:
      typeof currency === 'string' && currency.trim().length > 0
        ? currency.trim().toUpperCase()
        : null,
    nextRetryAtMs:
      typeof nextRetryAtMs === 'number' && Number.isFinite(nextRetryAtMs)
        ? Math.floor(nextRetryAtMs)
        : null,
    updatedAtMs: Math.floor(updatedAtMs),
  };
}

/**
 * Determine whether `candidate` should supersede `existing` without allowing
 * stale retries to regress a newer attempt or terminal outcome.
 */
export function shouldSupersedeRetryRecord(
  existing: Pick<PaymentRetryRecord, 'attempt' | 'status' | 'updatedAtMs'>,
  candidate: Pick<PaymentRetryRecord, 'attempt' | 'status' | 'updatedAtMs'>,
): boolean {
  const existingTerminal = existing.status === 'succeeded' || existing.status === 'terminal';
  const candidateTerminal = candidate.status === 'succeeded' || candidate.status === 'terminal';

  if (existingTerminal && !candidateTerminal && candidate.attempt <= existing.attempt) {
    return false;
  }
  if (candidate.attempt !== existing.attempt) {
    return candidate.attempt > existing.attempt;
  }
  if (STATUS_PRIORITY[candidate.status] !== STATUS_PRIORITY[existing.status]) {
    return STATUS_PRIORITY[candidate.status] > STATUS_PRIORITY[existing.status];
  }
  return candidate.updatedAtMs >= existing.updatedAtMs;
}

/**
 * Merge two retry records for the same (subscriptionId, invoiceId),
 * preserving the original idempotency key when the winning record omits one
 * and keeping optional amount/currency metadata if absent on the newer write.
 */
export function mergePaymentRetryRecords(
  existing: PaymentRetryRecord,
  incoming: PaymentRetryRecord,
): PaymentRetryRecord {
  const winner = shouldSupersedeRetryRecord(existing, incoming) ? incoming : existing;
  const fallback = winner === incoming ? existing : incoming;

  return {
    ...winner,
    idempotencyKey: existing.idempotencyKey || winner.idempotencyKey,
    amountCents: winner.amountCents ?? fallback.amountCents,
    currency: winner.currency ?? fallback.currency,
  };
}

/**
 * Coalesce a batch of full or compact retry writes by (subscriptionId, invoiceId).
 */
export function coalesceRetryWrites(
  writes: ReadonlyArray<CompactPaymentRetryWrite | PaymentRetryWriteIntent>,
): PaymentRetryRecord[] {
  const byKey = new Map<string, PaymentRetryRecord>();

  for (const item of writes) {
    const decoded = decodeCompactRetryWrite(item);
    const key = retryCoalesceKey(decoded.subscriptionId, decoded.invoiceId);
    const current = byKey.get(key);
    byKey.set(key, current ? mergePaymentRetryRecords(current, decoded) : decoded);
  }

  return Array.from(byKey.values());
}

/**
 * Persist coalesced payment retry writes in bounded Prisma transactions,
 * skipping stale updates that would regress attempt or terminal state.
 */
export async function persistCoalescedPaymentRetries(
  prisma: PrismaPaymentRetryClient,
  writes: ReadonlyArray<CompactPaymentRetryWrite | PaymentRetryWriteIntent>,
  options: PersistCoalescedRetriesOptions = {},
): Promise<PersistCoalescedRetriesResult> {
  const startedAt = Date.now();
  const chunkSize = Math.max(1, Math.floor(options.chunkSize ?? DEFAULT_CHUNK_SIZE));
  const coalescedRecords = coalesceRetryWrites(writes);
  const coalescedSaved = writes.length - coalescedRecords.length;

  let persisted = 0;
  let skippedStale = 0;
  let chunks = 0;

  try {
    for (let offset = 0; offset < coalescedRecords.length; offset += chunkSize) {
      const chunk = coalescedRecords.slice(offset, offset + chunkSize);
      chunks += 1;

      await prisma.$transaction(async (tx) => {
        for (const record of chunk) {
          const where = {
            subscriptionId_invoiceId: {
              subscriptionId: record.subscriptionId,
              invoiceId: record.invoiceId,
            },
          };
          const existing = await tx.paymentRetry.findUnique({ where });

          if (existing && !shouldSupersedeRetryRecord(existing, record)) {
            skippedStale += 1;
            continue;
          }

          const merged = existing ? mergePaymentRetryRecords(existing, record) : record;
          await tx.paymentRetry.upsert({
            where,
            create: merged,
            update: {
              attempt: merged.attempt,
              reason: merged.reason,
              status: merged.status,
              amountCents: merged.amountCents,
              currency: merged.currency,
              nextRetryAtMs: merged.nextRetryAtMs,
              updatedAtMs: merged.updatedAtMs,
            },
          });
          persisted += 1;
        }
      });
    }

    const durationMs = Date.now() - startedAt;
    options.metrics?.increment('payment_retry.prisma.received', writes.length);
    options.metrics?.increment('payment_retry.prisma.coalesced_saved', coalescedSaved);
    options.metrics?.increment('payment_retry.prisma.persisted', persisted);
    options.metrics?.increment('payment_retry.prisma.skipped_stale', skippedStale);
    options.metrics?.histogram('payment_retry.prisma.batch_duration_ms', durationMs);
    options.logger?.info('payment_retry.prisma.batch_persisted', {
      received: writes.length,
      coalesced: coalescedRecords.length,
      persisted,
      skippedStale,
      chunks,
      durationMs,
    });

    return {
      received: writes.length,
      coalesced: coalescedRecords.length,
      persisted,
      skippedStale,
      chunks,
      durationMs,
    };
  } catch (error) {
    const durationMs = Date.now() - startedAt;
    options.metrics?.increment('payment_retry.prisma.batch_failed', 1);
    options.logger?.error('payment_retry.prisma.batch_failed', {
      received: writes.length,
      coalesced: coalescedRecords.length,
      persisted,
      chunks,
      durationMs,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}
