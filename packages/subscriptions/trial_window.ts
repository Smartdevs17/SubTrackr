/**
 * Trait-based trial-window adapter.
 *
 * `TrialWindowSource` implementations provide load/commit only. This adapter
 * owns the state machine, guards, idempotency and observability so every
 * source (backend service, mobile client, billing webhook) behaves identically.
 */

import {
  deriveTrialWindow,
  emptyTrialWindowRecord,
  TrialWindowError,
  validateTrialWindowRecord,
  type TrialWindowDecision,
  type TrialWindowInput,
  type TrialWindowObservability,
  type TrialWindowRecord,
  type TrialWindowSource,
} from '../categorization/trial_window';

export interface TrialWindowAdapterOptions {
  readonly source: TrialWindowSource;
  readonly observability?: TrialWindowObservability;
  readonly now?: () => Date;
  /** Reject transitions whose event is older than the stored state. */
  readonly enforceChronology?: boolean;
}

export interface TrialWindowResult {
  readonly applied: boolean;
  readonly record: TrialWindowRecord;
  readonly from: TrialWindowRecord['state'];
  readonly reason: TrialWindowRecord['reason'];
}

export interface TrialWindowBatchResult {
  readonly results: readonly TrialWindowResult[];
  readonly failed: readonly {
    readonly input: TrialWindowInput;
    readonly error: TrialWindowError;
  }[];
}

export class TrialWindowAdapter {
  private readonly enforceChronology: boolean;
  private readonly options: TrialWindowAdapterOptions;

  constructor(options: TrialWindowAdapterOptions) {
    this.options = options;
    this.enforceChronology = options.enforceChronology ?? true;
  }

  /** Derive the next state without touching the source (useful for dry runs). */
  preview(
    current: TrialWindowRecord | undefined,
    input: TrialWindowInput,
  ): TrialWindowDecision {
    return deriveTrialWindow(current, input);
  }

  /**
   * Apply one event to the source. Replays and illegal transitions resolve
   * with `applied: false` instead of throwing; malformed inputs and source
   * failures throw `TrialWindowError` with a typed code.
   */
  async apply(input: TrialWindowInput): Promise<TrialWindowResult> {
    this.emitLog('info', 'trial_window.event.received', input, {
      event: input.event,
      source: input.source ?? this.options.source.name,
    });
    const startedAt = (this.options.now?.() ?? new Date()).getTime();
    this.options.observability?.metric?.({
      name: 'trial_window.events',
      value: 1,
      tags: { event: input.event, source: this.options.source.name },
    });

    let current: TrialWindowRecord | undefined;
    try {
      current = await this.options.source.load(input.subscriptionId);
    } catch (error) {
      const failure = new TrialWindowError(
        `trial window source ${this.options.source.name} failed to load: ${
          error instanceof Error ? error.message : String(error)
        }`,
        'SOURCE_FAILED',
        true,
      );
      this.emitLog('error', 'trial_window.source.failed', input, {
        message: failure.message,
      });
      this.emitTrace('trial_window.derive', input, startedAt, 'error');
      throw failure;
    }

    if (current) {
      validateTrialWindowRecord(current);
      if (
        this.enforceChronology &&
        Date.parse(input.occurredAt) < Date.parse(current.updatedAt)
      ) {
        const unchanged = {
          record: current,
          transition: undefined,
          applied: false,
        };
        this.reject(input, unchanged, 'stale event');
        return this.rejected(unchanged);
      }
    }

    const decision = deriveTrialWindow(current, input);
    if (!decision.applied) {
      this.reject(input, decision, 'illegal transition');
      return this.rejected(decision);
    }

    if (current && decision.record.updatedAt === current.updatedAt) {
      const replay = deriveTrialWindow(current, input);
      this.reject(input, replay, 'replayed event');
      return this.rejected(replay);
    }

    try {
      await this.options.source.commit(decision.record);
    } catch (error) {
      const failure = new TrialWindowError(
        `trial window source ${this.options.source.name} failed to commit: ${
          error instanceof Error ? error.message : String(error)
        }`,
        'SOURCE_FAILED',
        true,
      );
      this.emitLog('error', 'trial_window.source.failed', input, {
        message: failure.message,
      });
      this.emitTrace('trial_window.commit', input, startedAt, 'error');
      throw failure;
    }

    this.options.observability?.log?.({
      level: 'info',
      event: 'trial_window.transition.applied',
      subscriptionId: input.subscriptionId,
      details: {
        from: decision.transition?.from,
        to: decision.record.state,
        event: input.event,
        source: this.options.source.name,
      },
    });
    this.options.observability?.metric?.({
      name: 'trial_window.transitions',
      value: 1,
      tags: {
        from: decision.transition?.from ?? 'none',
        to: decision.record.state,
      },
    });
    this.emitTrace('trial_window.commit', input, startedAt, 'ok');

    return {
      applied: true,
      record: decision.record,
      from: decision.transition?.from ?? 'none',
      reason: decision.record.reason,
    };
  }

  /** Apply events in order; a failure in one event does not abort the rest. */
  async applyAll(inputs: readonly TrialWindowInput[]): Promise<TrialWindowBatchResult> {
    const results: TrialWindowResult[] = [];
    const failed: { input: TrialWindowInput; error: TrialWindowError }[] = [];
    for (const input of inputs) {
      try {
        results.push(await this.apply(input));
      } catch (error) {
        failed.push({
          input,
          error:
            error instanceof TrialWindowError
              ? error
              : new TrialWindowError(String(error), 'SOURCE_FAILED', true),
        });
      }
    }
    return { results, failed };
  }

  /** Return the canonical record, materialising an empty one when absent. */
  async state(subscriptionId: string): Promise<TrialWindowRecord> {
    const record = await this.options.source.load(subscriptionId);
    if (!record) {
      return emptyTrialWindowRecord(
        { subscriptionId, userId: '' },
        (this.options.now?.() ?? new Date()).toISOString(),
      );
    }
    validateTrialWindowRecord(record);
    return record;
  }

  private rejected(decision: TrialWindowDecision): TrialWindowResult {
    return {
      applied: false,
      record: decision.record,
      from: decision.transition?.from ?? decision.record.state,
      reason: decision.record.reason,
    };
  }

  private reject(
    input: TrialWindowInput,
    decision: TrialWindowDecision,
    why: string,
  ): void {
    this.options.observability?.log?.({
      level: 'warn',
      event: 'trial_window.transition.rejected',
      subscriptionId: input.subscriptionId,
      details: {
        event: input.event,
        state: decision.record.state,
        why,
      },
    });
    this.options.observability?.metric?.({
      name: 'trial_window.rejections',
      value: 1,
      tags: { event: input.event, why },
    });
  }

  private emitLog(
    level: 'info' | 'error',
    event: 'trial_window.event.received' | 'trial_window.source.failed',
    input: TrialWindowInput,
    details: Record<string, unknown>,
  ): void {
    this.options.observability?.log?.({
      level,
      event,
      subscriptionId: input.subscriptionId,
      details: { ...details, userId: input.userId },
    });
  }

  private emitTrace(
    operation: 'trial_window.derive' | 'trial_window.commit',
    input: TrialWindowInput,
    startedAt: number,
    status: 'ok' | 'error',
  ): void {
    this.options.observability?.trace?.({
      operation,
      subscriptionId: input.subscriptionId,
      durationMs: (this.options.now?.() ?? new Date()).getTime() - startedAt,
      status,
    });
  }
}

/** Convenience factory matching the trait-based adapter style. */
export function createTrialWindowAdapter(
  options: TrialWindowAdapterOptions,
): TrialWindowAdapter {
  return new TrialWindowAdapter(options);
}
