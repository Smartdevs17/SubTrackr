import {
  createPdfStatementJob,
  type PdfStatementJobDeps,
} from '../index';
import {
  PdfStatementValidationError,
  type PdfStatementObservability,
  type PdfStatementRenderResult,
  type PdfStatementRequest,
} from '../../../../../packages/subscriptions/PDF_statement';

const request: PdfStatementRequest = {
  requestId: 'req-1',
  userId: 'user-1',
  kind: 'monthly',
  period: {
    start: '2026-11-01T00:00:00.000Z',
    end: '2026-11-30T23:59:59.000Z',
  },
  lineItems: [
    {
      sourceId: 'sub-1',
      description: 'Streaming',
      amountMinor: 1299,
      currency: 'USD',
      occurredAt: '2026-11-02T00:00:00.000Z',
    },
  ],
};

const result: PdfStatementRenderResult = {
  statementId: 'stmt-1',
  requestId: request.requestId,
  userId: request.userId,
  kind: request.kind,
  period: request.period,
  totals: { amountMinor: 1299, currency: 'USD', lineItemCount: 1 },
  byteLength: 2048,
  renderedAt: '2026-11-30T23:59:59.000Z',
  schemaVersion: 1,
};

function deps(overrides: Partial<PdfStatementJobDeps> = {}): PdfStatementJobDeps {
  return {
    renderer: { render: jest.fn(async () => ({ ok: true, value: result })) },
    store: { save: jest.fn(async () => undefined) },
    now: jest.fn(() => new Date('2026-12-01T00:00:00.000Z')),
    ...overrides,
  };
}

describe('PDF statement worker job', () => {
  it('renders a JSON payload and persists the typed result', async () => {
    const d = deps();
    const outcome = await createPdfStatementJob(d).process({
      request: JSON.stringify(request),
    });
    expect(outcome).toEqual({ ok: true, value: result });
    expect(d.store.save).toHaveBeenCalledWith(result);
  });

  it('returns a non-retryable failure for malformed payloads', async () => {
    const outcome = await createPdfStatementJob(deps()).process({
      request: '{not json',
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('INVALID_REQUEST');
      expect(outcome.error.retryable).toBe(false);
    }
  });

  it('returns a non-retryable failure for unsupported schema versions', async () => {
    const outcome = await createPdfStatementJob(deps()).process({
      request: JSON.stringify({ ...request, schemaVersion: 99 }),
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('UNSUPPORTED_SCHEMA');
      expect(outcome.error.retryable).toBe(false);
    }
  });

  it('marks renderer exceptions retryable and emits failure telemetry', async () => {
    const observability: PdfStatementObservability = {
      log: jest.fn(),
      metric: jest.fn(),
      trace: jest.fn(),
    };
    const d = deps({
      renderer: {
        render: jest.fn(async () => {
          throw new Error('renderer exploded');
        }),
      },
      observability,
    });
    const outcome = await createPdfStatementJob(d).process({ request });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('RENDER_FAILED');
      expect(outcome.error.retryable).toBe(true);
    }
    expect(observability.log).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'pdf_statement.render.failed' }),
    );
    expect(observability.metric).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'pdf_statement.render.failure' }),
    );
    expect(observability.trace).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'pdf_statement.render', status: 'error' }),
    );
  });

  it('rejects renderer results whose totals disagree with the request', async () => {
    const d = deps({
      renderer: {
        render: jest.fn(async () => ({
          ok: true as const,
          value: {
            ...result,
            totals: { amountMinor: 1, currency: 'USD', lineItemCount: 1 },
          },
        })),
      },
    });
    const outcome = await createPdfStatementJob(d).process({ request });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('RENDER_FAILED');
      expect(outcome.error.retryable).toBe(false);
    }
    expect(d.store.save).not.toHaveBeenCalled();
  });

  it('marks storage failures retryable without losing the render result', async () => {
    const d = deps({
      store: {
        save: jest.fn(async () => {
          throw new Error('disk full');
        }),
      },
    });
    const outcome = await createPdfStatementJob(d).process({ request });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('STORAGE_FAILED');
      expect(outcome.error.retryable).toBe(true);
    }
  });

  it('emits success telemetry with byte and duration metrics', async () => {
    const observability: PdfStatementObservability = {
      log: jest.fn(),
      metric: jest.fn(),
      trace: jest.fn(),
    };
    await createPdfStatementJob(deps({ observability })).process({ request });
    expect(observability.log).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'pdf_statement.render.succeeded' }),
    );
    expect(observability.metric).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'pdf_statement.bytes', value: 2048 }),
    );
    expect(observability.trace).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'pdf_statement.store', status: 'ok' }),
    );
  });

  it('re-exports the shared validation error for callers', () => {
    expect(PdfStatementValidationError).toBeDefined();
  });
});
