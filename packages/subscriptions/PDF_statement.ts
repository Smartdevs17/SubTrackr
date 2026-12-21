/**
 * Canonical PDF statement contract shared by producers and consumers.
 *
 * This module is deliberately free of worker, Prisma and I/O imports: both the
 * worker job and the subscription package depend on this typed boundary so a
 * change to the statement shape has exactly one place to land.
 */

export const PDF_STATEMENT_SCHEMA_VERSION = 1 as const;

export type PdfStatementSchemaVersion = typeof PDF_STATEMENT_SCHEMA_VERSION;

export type PdfStatementKind = 'monthly' | 'annual' | 'tax';

export type PdfStatementStatus = 'pending' | 'ready' | 'failed';

export type PdfStatementCurrency = string;

export interface PdfStatementLineItem {
  /** Stable identifier of the source subscription/charge. */
  readonly sourceId: string;
  readonly description: string;
  /** Amount in minor units (cents) to avoid floating point drift. */
  readonly amountMinor: number;
  readonly currency: PdfStatementCurrency;
  readonly occurredAt: string;
}

export interface PdfStatementTotals {
  readonly amountMinor: number;
  readonly currency: PdfStatementCurrency;
  readonly lineItemCount: number;
}

export interface PdfStatementPeriod {
  readonly start: string;
  readonly end: string;
}

export interface PdfStatementRequest {
  readonly requestId: string;
  readonly userId: string;
  readonly kind: PdfStatementKind;
  readonly period: PdfStatementPeriod;
  readonly lineItems: readonly PdfStatementLineItem[];
  readonly locale?: string;
  readonly timezone?: string;
}

export interface PdfStatementRenderResult {
  readonly statementId: string;
  readonly requestId: string;
  readonly userId: string;
  readonly kind: PdfStatementKind;
  readonly period: PdfStatementPeriod;
  readonly totals: PdfStatementTotals;
  readonly byteLength: number;
  readonly renderedAt: string;
  readonly schemaVersion: PdfStatementSchemaVersion;
}

export interface PdfStatementFailure {
  readonly requestId: string;
  readonly userId: string;
  readonly code:
    | 'INVALID_REQUEST'
    | 'UNSUPPORTED_SCHEMA'
    | 'RENDER_FAILED'
    | 'STORAGE_FAILED';
  readonly message: string;
  readonly retryable: boolean;
  readonly causedBy?: unknown;
}

export type PdfStatementOutcome =
  | { readonly ok: true; readonly value: PdfStatementRenderResult }
  | { readonly ok: false; readonly error: PdfStatementFailure };

export type PdfStatementStatusValue =
  | PdfStatementRenderResult
  | PdfStatementFailure;

export interface PdfStatementRenderer {
  render(request: PdfStatementRequest): Promise<PdfStatementOutcome>;
}

export interface PdfStatementStore {
  save(result: PdfStatementRenderResult): Promise<void>;
}

export interface PdfStatementObservability {
  log?(entry: PdfStatementLogEntry): void;
  metric?(entry: PdfStatementMetric): void;
  trace?(entry: PdfStatementTraceEntry): void;
}

export interface PdfStatementLogEntry {
  readonly level: 'info' | 'warn' | 'error';
  readonly event:
    | 'pdf_statement.render.started'
    | 'pdf_statement.render.succeeded'
    | 'pdf_statement.render.failed'
    | 'pdf_statement.store.failed';
  readonly requestId: string;
  readonly userId: string;
  readonly details?: Record<string, unknown>;
}

export interface PdfStatementMetric {
  readonly name:
    | 'pdf_statement.render.duration_ms'
    | 'pdf_statement.render.success'
    | 'pdf_statement.render.failure'
    | 'pdf_statement.store.failure'
    | 'pdf_statement.bytes';
  readonly value: number;
  readonly tags: Readonly<Record<string, string>>;
}

export interface PdfStatementTraceEntry {
  readonly operation: 'pdf_statement.render' | 'pdf_statement.store';
  readonly requestId: string;
  readonly durationMs: number;
  readonly status: 'ok' | 'error';
}

export class PdfStatementValidationError extends Error {
  readonly code: PdfStatementFailure['code'] = 'INVALID_REQUEST';
  readonly retryable = false;

  readonly field: string;

  constructor(message: string, field: string) {
    super(message);
    this.name = 'PdfStatementValidationError';
    this.field = field;
  }
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function validatePdfStatementRequest(
  request: PdfStatementRequest,
): PdfStatementRequest {
  if (!isNonEmptyString(request?.requestId)) {
    throw new PdfStatementValidationError('requestId is required', 'requestId');
  }
  if (!isNonEmptyString(request.userId)) {
    throw new PdfStatementValidationError('userId is required', 'userId');
  }
  if (!['monthly', 'annual', 'tax'].includes(request.kind)) {
    throw new PdfStatementValidationError('kind is unsupported', 'kind');
  }
  if (!ISO_DATE.test(request.period?.start ?? '')) {
    throw new PdfStatementValidationError(
      'period.start must be an ISO timestamp',
      'period.start',
    );
  }
  if (!ISO_DATE.test(request.period?.end ?? '')) {
    throw new PdfStatementValidationError(
      'period.end must be an ISO timestamp',
      'period.end',
    );
  }
  if (Date.parse(request.period.start) > Date.parse(request.period.end)) {
    throw new PdfStatementValidationError(
      'period.start must not be after period.end',
      'period.start',
    );
  }
  if (!Array.isArray(request.lineItems) || request.lineItems.length === 0) {
    throw new PdfStatementValidationError(
      'lineItems must contain at least one item',
      'lineItems',
    );
  }
  const seen = new Set<string>();
  for (const [index, item] of request.lineItems.entries()) {
    if (!isNonEmptyString(item?.sourceId)) {
      throw new PdfStatementValidationError(
        'lineItem.sourceId is required',
        `lineItems[${index}].sourceId`,
      );
    }
    if (seen.has(item.sourceId)) {
      throw new PdfStatementValidationError(
        'lineItem.sourceId must be unique',
        `lineItems[${index}].sourceId`,
      );
    }
    seen.add(item.sourceId);
    if (!Number.isSafeInteger(item.amountMinor)) {
      throw new PdfStatementValidationError(
        'lineItem.amountMinor must be an integer in minor units',
        `lineItems[${index}].amountMinor`,
      );
    }
    if (!isNonEmptyString(item.currency)) {
      throw new PdfStatementValidationError(
        'lineItem.currency is required',
        `lineItems[${index}].currency`,
      );
    }
    if (!ISO_DATE.test(item.occurredAt ?? '')) {
      throw new PdfStatementValidationError(
        'lineItem.occurredAt must be an ISO timestamp',
        `lineItems[${index}].occurredAt`,
      );
    }
  }
  const currencies = new Set(request.lineItems.map((item) => item.currency));
  if (currencies.size > 1) {
    throw new PdfStatementValidationError(
      'all line items must share one currency',
      'lineItems.currency',
    );
  }
  return request;
}

export function calculatePdfStatementTotals(
  request: PdfStatementRequest,
): PdfStatementTotals {
  const currency = request.lineItems[0]?.currency ?? '';
  return {
    amountMinor: request.lineItems.reduce(
      (sum, item) => sum + item.amountMinor,
      0,
    ),
    currency,
    lineItemCount: request.lineItems.length,
  };
}

export function failureFromUnknown(
  request: PdfStatementRequest,
  code: PdfStatementFailure['code'],
  message: string,
  retryable: boolean,
  causedBy?: unknown,
): PdfStatementFailure {
  return {
    requestId: request.requestId,
    userId: request.userId,
    code,
    message,
    retryable,
    causedBy,
  };
}
