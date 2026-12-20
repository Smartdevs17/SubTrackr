/**
 * Monthly-digest worker handler.
 *
 * All lifecycle rules live in `ml-service/app/monthly_digest.ts`; this module
 * only loads state, reduces the event, guards duplicate sends, persists the
 * decision and dispatches delivery through an injected sink.
 */

import {
  buildDigestContent,
  DIGEST_TRANSITIONS,
  DigestError,
  emptyDigestRecord,
  reduceDigest,
  validateDigestRecord,
  type DigestContent,
  type DigestDecision,
  type DigestEventInput,
  type DigestObservability,
  type DigestStateRecord,
  type DigestUser,
} from '../../../../ml-service/app/monthly_digest';

export interface DigestStateStore {
  load(userId: string, period: string): Promise<DigestStateRecord | undefined>;
  save(record: DigestStateRecord): Promise<DigestStateRecord>;
}

export interface DigestDeliverySink {
  send(user: DigestUser, content: DigestContent): Promise<void>;
}

export interface MonthlyDigestHandlerDeps {
  readonly store: DigestStateStore;
  readonly delivery: DigestDeliverySink;
  readonly users: {
    load(userId: string): Promise<DigestUser | undefined>;
  };
  readonly observability?: DigestObservability;
  readonly now?: () => Date;
  readonly maxAttempts?: number;
}

export interface MonthlyDigestJob {
  readonly userId: string;
  readonly period: string;
  readonly event: DigestEventInput['event'];
  readonly occurredAt?: string;
  readonly content?: DigestContent;
}

export interface MonthlyDigestResult {
  readonly applied: boolean;
  readonly state: DigestStateRecord;
  readonly decision: DigestDecision;
  readonly delivered: boolean;
}

export class MonthlyDigestHandlerError extends Error {
  readonly retryable: boolean;
  readonly cause?: unknown;

  constructor(message: string, retryable: boolean = false, cause?: unknown) {
    super(message);
    this.name = 'MonthlyDigestHandlerError';
    this.retryable = retryable;
    this.cause = cause;
  }
}

export function createMonthlyDigestHandler(deps: MonthlyDigestHandlerDeps) {
  const now = () => deps.now?.() ?? new Date();

  function emitGuard(input: DigestEventInput, decision: DigestDecision): void {
    deps.observability?.log?.({
      level: 'warn',
      event: 'monthly_digest.guard.rejected',
      userId: input.userId,
      details: {
        period: input.period,
        event: input.event,
        reason: decision.reason,
        replay: decision.replay,
      },
    });
    deps.observability?.metric?.({
      name: 'monthly_digest.guards',
      value: 1,
      tags: {
        event: input.event,
        reason: decision.reason ?? 'unknown',
      },
    });
  }

  return {
    /** Handle one digest lifecycle event with explicit guard enforcement. */
    async process(job: MonthlyDigestJob): Promise<MonthlyDigestResult> {
      const startedAt = now().getTime();
      const input: DigestEventInput = {
        userId: job.userId,
        period: job.period as DigestEventInput['period'],
        event: job.event,
        occurredAt: job.occurredAt ?? now().toISOString(),
        content: job.content,
        now: now().toISOString(),
        maxAttempts: deps.maxAttempts,
      };

      if (!job.userId || !job.period) {
        throw new MonthlyDigestHandlerError('userId and period are required');
      }

      deps.observability?.log?.({
        level: 'info',
        event: 'monthly_digest.event.received',
        userId: input.userId,
        details: { event: input.event, period: input.period },
      });
      deps.observability?.metric?.({
        name: 'monthly_digest.events',
        value: 1,
        tags: { event: input.event },
      });

      let current: DigestStateRecord | undefined;
      try {
        current = await deps.store.load(input.userId, input.period);
      } catch (error) {
        throw new MonthlyDigestHandlerError(
          `failed to load digest state: ${
            error instanceof Error ? error.message : String(error)
          }`,
          true,
          error,
        );
      }

      let decision: DigestDecision;
      try {
        decision = reduceDigest(current, input);
      } catch (error) {
        if (error instanceof DigestError) {
          throw new MonthlyDigestHandlerError(error.message);
        }
        throw error;
      }

      if (!decision.allowed) {
        emitGuard(input, decision);
        deps.observability?.trace?.({
          operation: 'monthly_digest.reduce',
          userId: input.userId,
          durationMs: now().getTime() - startedAt,
          status: 'error',
        });
        return {
          applied: false,
          state: decision.record,
          decision,
          delivered: false,
        };
      }

      try {
        validateDigestRecord(decision.record);
        await deps.store.save(decision.record);
      } catch (error) {
        throw new MonthlyDigestHandlerError(
          `failed to persist digest state: ${
            error instanceof Error ? error.message : String(error)
          }`,
          true,
          error,
        );
      }

      deps.observability?.log?.({
        level: 'info',
        event: 'monthly_digest.transition.applied',
        userId: input.userId,
        details: {
          from: decision.from,
          to: decision.to,
          period: input.period,
        },
      });
      deps.observability?.metric?.({
        name: 'monthly_digest.transitions',
        value: 1,
        tags: { from: decision.from, to: decision.to },
      });

      let delivered = false;
      if (decision.to === 'sending') {
        const user = await deps.users.load(input.userId);
        if (!user) {
          throw new MonthlyDigestHandlerError(
            `digest recipient ${input.userId} not found`,
            true,
          );
        }
        const content =
          job.content ??
          buildDigestContent(input.period, [
            {
              subscriptionId: 'placeholder',
              name: 'Subscription activity',
              amountMinor: 0,
              currency: 'USD',
              renewedAt: input.occurredAt,
            },
          ]);
        try {
          await deps.delivery.send(user, content);
          delivered = true;
        } catch (error) {
          throw new MonthlyDigestHandlerError(
            `digest delivery failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
            true,
            error,
          );
        }
      }

      deps.observability?.trace?.({
        operation: 'monthly_digest.commit',
        userId: input.userId,
        durationMs: now().getTime() - startedAt,
        status: 'ok',
      });

      return {
        applied: true,
        state: decision.record,
        decision,
        delivered,
      };
    },

    /** Build a full digest from raw entries for the collection phase. */
    collect(period: string, entries: readonly {
      subscriptionId: string;
      name: string;
      amountMinor: number;
      currency: string;
      renewedAt: string;
    }[]): DigestContent {
      return buildDigestContent(period as DigestEventInput['period'], entries);
    },

    /** Expose the transition matrix for tooling/tests. */
    transitions: DIGEST_TRANSITIONS,

    /** Provide a dry-run decision without I/O or persistence. */
    preview(
      current: DigestStateRecord | undefined,
      input: DigestEventInput,
    ): DigestDecision {
      return reduceDigest(current, input);
    },

    /** Materialise an empty record for initial state. */
    initial(userId: string, period: string): DigestStateRecord {
      return emptyDigestRecord(
        { userId, period: period as DigestEventInput['period'] },
        now().toISOString(),
      );
    },
  };
}

export type MonthlyDigestHandler = ReturnType<typeof createMonthlyDigestHandler>;
