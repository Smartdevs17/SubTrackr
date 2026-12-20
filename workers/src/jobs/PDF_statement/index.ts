/**
 * PDF statement worker job.
 *
 * All statement shape knowledge lives in the typed boundary at
 * `packages/subscriptions/PDF_statement.ts`; this file only validates the
 * payload, calls the injected renderer/store and emits observability events.
 */

import {
  calculatePdfStatementTotals,
  failureFromUnknown,
  PdfStatementValidationError,
  validatePdfStatementRequest,
  type PdfStatementFailure,
  type PdfStatementObservability,
  type PdfStatementOutcome,
  type PdfStatementRenderResult,
  type PdfStatementRenderer,
  type PdfStatementRequest,
  type PdfStatementStore,
} from '../../../../packages/subscriptions/PDF_statement';

export interface PdfStatementJobDeps {
  readonly renderer: PdfStatementRenderer;
  readonly store: PdfStatementStore;
  readonly now?: () => Date;
  readonly observability?: PdfStatementObservability;
}

export interface PdfStatementJobPayload {
  /** JSON payload or already parsed request. */
  readonly request: PdfStatementRequest | string;
}

export class PdfStatementUnsupportedSchemaError extends Error {
  readonly schemaVersion: unknown;

  constructor(schemaVersion: unknown) {
    super(`Unsupported PDF statement schema version: ${String(schemaVersion)}`);
    this.name = 'PdfStatementUnsupportedSchemaError';
    this.schemaVersion = schemaVersion;
  }
}

function parsePayload(payload: PdfStatementJobPayload): PdfStatementRequest {
  const raw =
    typeof payload.request === 'string'
      ? (JSON.parse(payload.request) as PdfStatementRequest)
      : payload.request;
  if (raw === null || typeof raw !== 'object') {
    throw new PdfStatementValidationError('request must be an object', 'request');
  }
  if (
    'schemaVersion' in raw &&
    (raw as { schemaVersion?: unknown }).schemaVersion !== undefined &&
    (raw as { schemaVersion: unknown }).schemaVersion !== 1
  ) {
    throw new PdfStatementUnsupportedSchemaError(
      (raw as { schemaVersion: unknown }).schemaVersion,
    );
  }
  return validatePdfStatementRequest(raw);
}

function emitFailure(
  deps: PdfStatementJobDeps,
  failure: PdfStatementFailure,
  operation: 'render' | 'store',
): void {
  const obs = deps.observability;
  obs?.log?.({
    level: 'error',
    event:
      operation === 'render'
        ? 'pdf_statement.render.failed'
        : 'pdf_statement.store.failed',
    requestId: failure.requestId,
    userId: failure.userId,
    details: { code: failure.code, message: failure.message },
  });
  obs?.metric?.({
    name:
      operation === 'render'
        ? 'pdf_statement.render.failure'
        : 'pdf_statement.store.failure',
    value: 1,
    tags: { code: failure.code },
  });
}

export function createPdfStatementJob(deps: PdfStatementJobDeps) {
  return {
    /**
     * Process one queued statement job. Always resolves with a typed outcome;
     * callers decide whether to retry based on `error.retryable`.
     */
    async process(payload: PdfStatementJobPayload): Promise<PdfStatementOutcome> {
      let request: PdfStatementRequest;
      try {
        request = parsePayload(payload);
      } catch (error) {
        const invalid =
          error instanceof PdfStatementValidationError ||
          error instanceof SyntaxError;
        return {
          ok: false,
          error: failureFromUnknown(
            {
              requestId: 'unknown',
              userId: 'unknown',
              kind: 'monthly',
              period: { start: '', end: '' },
              lineItems: [],
            },
            invalid ? 'INVALID_REQUEST' : 'UNSUPPORTED_SCHEMA',
            error instanceof Error ? error.message : String(error),
            false,
            error,
          ),
        };
      }

      const startedAt = (deps.now?.() ?? new Date()).getTime();
      deps.observability?.log?.({
        level: 'info',
        event: 'pdf_statement.render.started',
        requestId: request.requestId,
        userId: request.userId,
        details: { kind: request.kind, items: request.lineItems.length },
      });

      let outcome: PdfStatementOutcome;
      try {
        outcome = await deps.renderer.render(request);
      } catch (error) {
        outcome = {
          ok: false,
          error: failureFromUnknown(
            request,
            'RENDER_FAILED',
            error instanceof Error ? error.message : String(error),
            true,
            error,
          ),
        };
      }

      const durationMs = (deps.now?.() ?? new Date()).getTime() - startedAt;
      deps.observability?.trace?.({
        operation: 'pdf_statement.render',
        requestId: request.requestId,
        durationMs,
        status: outcome.ok ? 'ok' : 'error',
      });
      deps.observability?.metric?.({
        name: 'pdf_statement.render.duration_ms',
        value: durationMs,
        tags: { kind: request.kind },
      });

      if (!outcome.ok) {
        deps.observability?.log?.({
          level: 'error',
          event: 'pdf_statement.render.failed',
          requestId: request.requestId,
          userId: request.userId,
          details: { code: outcome.error.code, message: outcome.error.message },
        });
        deps.observability?.metric?.({
          name: 'pdf_statement.render.failure',
          value: 1,
          tags: { code: outcome.error.code },
        });
        return outcome;
      }

      const totals = calculatePdfStatementTotals(request);
      if (
        outcome.value.totals.amountMinor !== totals.amountMinor ||
        outcome.value.totals.currency !== totals.currency
      ) {
        const failure = failureFromUnknown(
          request,
          'RENDER_FAILED',
          'renderer totals do not match validated request',
          false,
        );
        emitFailure(deps, failure, 'render');
        return { ok: false, error: failure };
      }

      deps.observability?.log?.({
        level: 'info',
        event: 'pdf_statement.render.succeeded',
        requestId: request.requestId,
        userId: request.userId,
        details: {
          statementId: outcome.value.statementId,
          byteLength: outcome.value.byteLength,
        },
      });
      deps.observability?.metric?.({
        name: 'pdf_statement.render.success',
        value: 1,
        tags: { kind: request.kind },
      });
      deps.observability?.metric?.({
        name: 'pdf_statement.bytes',
        value: outcome.value.byteLength,
        tags: { kind: request.kind },
      });

      const storeStartedAt = (deps.now?.() ?? new Date()).getTime();
      try {
        await deps.store.save(outcome.value);
      } catch (error) {
        const failure = failureFromUnknown(
          request,
          'STORAGE_FAILED',
          error instanceof Error ? error.message : String(error),
          true,
          error,
        );
        emitFailure(deps, failure, 'store');
        deps.observability?.trace?.({
          operation: 'pdf_statement.store',
          requestId: request.requestId,
          durationMs: (deps.now?.() ?? new Date()).getTime() - storeStartedAt,
          status: 'error',
        });
        return { ok: false, error: failure };
      }
      deps.observability?.trace?.({
        operation: 'pdf_statement.store',
        requestId: request.requestId,
        durationMs: (deps.now?.() ?? new Date()).getTime() - storeStartedAt,
        status: 'ok',
      });

      return outcome;
    },
  };
}

export type PdfStatementJob = ReturnType<typeof createPdfStatementJob>;

export function isPdfStatementRenderResult(
  value: unknown,
): value is PdfStatementRenderResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { ok?: unknown }).ok === true &&
    typeof (value as { value?: unknown }).value === 'object'
  );
}
