/**
 * Mapping template dispatch (issue #2455).
 *
 * External records (CSV exports, provider invoices, canonical JSON) are mapped
 * onto SubTrackr subscription fields by strategy-pattern dispatch: each
 * template is a `MappingTemplateStrategy` registered in a
 * `MappingTemplateRegistry`, and dispatch is a single lookup by template id.
 * Adding a template never edits a conditional chain — it registers another
 * strategy (declarative field specs or a custom `mapRecord`).
 *
 * Design rules:
 *  - Rows are isolated: a malformed row is rejected with typed issues while
 *    the remaining rows still map.
 *  - Dispatch-level failures (unknown template, invalid records, row ceiling)
 *    throw a typed `MappingTemplateError`; the middleware turns those into
 *    canonical error envelopes.
 *  - Registry descriptors are frozen copies that the web layer renders as-is.
 *  - Observability hooks (log/metric/trace) are optional.
 */

import type { NextFunction, Request, Response } from 'express';
import { sendError } from './errorEnvelope';

export const MAPPING_TEMPLATE_HEADER = 'x-mapping-template';
export const DEFAULT_MAX_MAPPING_ROWS = 500;
export const MAX_MAPPING_ROWS = 5000;

const TEMPLATE_ID_PATTERN = /^[a-z][a-z0-9_-]{1,63}$/;
const CURRENCY_CODE = /^[A-Z]{3}$/;
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

// ---------------------------------------------------------------------------
// Canonical target shape
// ---------------------------------------------------------------------------

export const MAPPING_BILLING_CYCLES = ['daily', 'weekly', 'monthly', 'yearly'] as const;
export type MappingBillingCycle = (typeof MAPPING_BILLING_CYCLES)[number];

export const MAPPED_SUBSCRIPTION_STATUSES = ['active', 'trialing', 'paused', 'cancelled'] as const;
export type MappedSubscriptionStatus = (typeof MAPPED_SUBSCRIPTION_STATUSES)[number];

export const SUBSCRIPTION_TARGET_FIELDS = [
  'name',
  'amountMinor',
  'currency',
  'cycle',
  'nextRenewalAt',
  'status',
] as const;
export type SubscriptionTargetField = (typeof SUBSCRIPTION_TARGET_FIELDS)[number];

const REQUIRED_TARGET_FIELDS: readonly SubscriptionTargetField[] = [
  'name',
  'amountMinor',
  'currency',
  'cycle',
  'nextRenewalAt',
];

export interface MappedSubscription {
  readonly name: string;
  /** Amount in minor units, e.g. `12.99` → `1299`. */
  readonly amountMinor: number;
  readonly currency: string;
  readonly cycle: MappingBillingCycle;
  /** Normalised ISO-8601 timestamp. */
  readonly nextRenewalAt: string;
  readonly status?: MappedSubscriptionStatus;
}

export type MappingTransform = 'string' | 'amountMinor' | 'currency' | 'cycle' | 'isoDate' | 'status';

export interface MappingFieldSpec {
  readonly target: SubscriptionTargetField;
  /** Dot-separated path into the source record, e.g. `vendor.displayName`. */
  readonly source: string;
  readonly transform: MappingTransform;
  /** Defaults to `true`; optional fields fall back to `defaults` when missing. */
  readonly required?: boolean;
}

export interface MappingDefaults {
  readonly currency?: string;
  readonly cycle?: MappingBillingCycle;
  readonly status?: MappedSubscriptionStatus;
}

export type MappingIssueCode =
  | 'INVALID_RECORD'
  | 'MISSING_FIELD'
  | 'INVALID_NAME'
  | 'INVALID_AMOUNT'
  | 'INVALID_CURRENCY'
  | 'INVALID_CYCLE'
  | 'INVALID_DATE'
  | 'INVALID_STATUS';

export interface MappingIssue {
  readonly code: MappingIssueCode;
  /** Source path (or target field) the issue refers to. */
  readonly field: string;
  readonly message: string;
}

export type MappingOutcome =
  | { readonly ok: true; readonly record: MappedSubscription }
  | { readonly ok: false; readonly issues: readonly MappingIssue[] };

// ---------------------------------------------------------------------------
// Errors and observability
// ---------------------------------------------------------------------------

export type MappingTemplateErrorCode =
  | 'UNKNOWN_TEMPLATE'
  | 'DUPLICATE_TEMPLATE'
  | 'INVALID_TEMPLATE'
  | 'INVALID_RECORDS'
  | 'INVALID_OPTIONS'
  | 'ROW_LIMIT_EXCEEDED';

export class MappingTemplateError extends Error {
  readonly code: MappingTemplateErrorCode;

  constructor(code: MappingTemplateErrorCode, message: string) {
    super(message);
    this.name = 'MappingTemplateError';
    this.code = code;
  }
}

export interface MappingTemplateObservability {
  log?(entry: MappingTemplateLogEntry): void;
  metric?(entry: MappingTemplateMetric): void;
  trace?(entry: MappingTemplateTrace): void;
}

export interface MappingTemplateLogEntry {
  readonly level: 'info' | 'warn' | 'error';
  readonly event:
    | 'mapping_template.dispatched'
    | 'mapping_template.dispatch_rejected'
    | 'mapping_template.attached'
    | 'mapping_template.request_rejected';
  readonly templateId?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface MappingTemplateMetric {
  readonly name:
    | 'mapping_template.dispatches'
    | 'mapping_template.records_mapped'
    | 'mapping_template.records_rejected'
    | 'mapping_template.requests_attached'
    | 'mapping_template.requests_rejected';
  readonly value: number;
  readonly tags: Readonly<Record<string, string>>;
}

export interface MappingTemplateTrace {
  readonly operation: 'mapping_template.dispatch' | 'mapping_template.request';
  readonly templateId?: string;
  readonly durationMs: number;
  readonly status: 'ok' | 'error';
}

// ---------------------------------------------------------------------------
// Value normalisation
// ---------------------------------------------------------------------------

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMissing(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
}

function isRealCalendarDate(year: number, month: number, day: number): boolean {
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

/** Read a dot-separated path from a source record; returns `undefined` when absent. */
export function readSourcePath(record: Readonly<Record<string, unknown>>, source: string): unknown {
  let current: unknown = record;
  for (const segment of source.split('.')) {
    if (!isPlainRecord(current) || !Object.prototype.hasOwnProperty.call(current, segment)) {
      return undefined;
    }
    current = current[segment];
  }
  return current;
}

/** Parse a major-unit amount (number or decimal string) into safe minor units. */
export function parseAmountToMinor(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return null;
    const scaled = Math.round(value * 100);
    if (Math.abs(value * 100 - scaled) > 1e-6 || !Number.isSafeInteger(scaled)) return null;
    return scaled;
  }
  if (typeof value !== 'string') return null;
  const cleaned = value
    .trim()
    .replace(/^[$€£¥]\s?/, '')
    .replace(/,/g, '');
  if (!/^\d+(?:\.\d{1,2})?$/.test(cleaned)) return null;
  const [whole, fraction = ''] = cleaned.split('.');
  const minor = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  return Number.isSafeInteger(minor) ? minor : null;
}

export function parseCurrencyCode(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const currency = value.trim().toUpperCase();
  return CURRENCY_CODE.test(currency) ? currency : null;
}

const CYCLE_ALIASES: Readonly<Record<string, MappingBillingCycle>> = {
  day: 'daily',
  daily: 'daily',
  d: 'daily',
  week: 'weekly',
  weekly: 'weekly',
  w: 'weekly',
  month: 'monthly',
  monthly: 'monthly',
  m: 'monthly',
  year: 'yearly',
  yearly: 'yearly',
  annual: 'yearly',
  annually: 'yearly',
  y: 'yearly',
};

export function parseBillingCycle(value: unknown): MappingBillingCycle | null {
  if (typeof value !== 'string') return null;
  return CYCLE_ALIASES[value.trim().toLowerCase()] ?? null;
}

export function parseIsoDate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const dateOnly = DATE_ONLY.exec(trimmed);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    if (!isRealCalendarDate(year, month, day)) return null;
    return new Date(Date.UTC(year, month - 1, day)).toISOString();
  }
  if (!ISO_TIMESTAMP.test(trimmed)) return null;
  const datePart = DATE_ONLY.exec(trimmed.slice(0, 10));
  if (!datePart) return null;
  if (
    !isRealCalendarDate(Number(datePart[1]), Number(datePart[2]), Number(datePart[3]))
  ) {
    return null;
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function parseMappedStatus(value: unknown): MappedSubscriptionStatus | null {
  if (typeof value !== 'string') return null;
  const status = value.trim().toLowerCase();
  return MAPPED_SUBSCRIPTION_STATUSES.includes(status as MappedSubscriptionStatus)
    ? (status as MappedSubscriptionStatus)
    : null;
}

// ---------------------------------------------------------------------------
// Strategies
// ---------------------------------------------------------------------------

export interface MappingTemplateStrategy {
  readonly id: string;
  readonly description: string;
  readonly fields: readonly MappingFieldSpec[];
  mapRecord(record: Readonly<Record<string, unknown>>): MappingOutcome;
}

export type MappingTemplateDescriptor = Pick<
  MappingTemplateStrategy,
  'id' | 'description' | 'fields'
>;

export interface FieldMappingStrategyConfig {
  readonly id: string;
  readonly description: string;
  readonly fields: readonly MappingFieldSpec[];
  readonly defaults?: MappingDefaults;
}

const TRANSFORM_ISSUE: Readonly<
  Record<MappingTransform, { code: MappingIssueCode; expectation: string }>
> = {
  string: { code: 'INVALID_NAME', expectation: 'a non-empty string' },
  amountMinor: {
    code: 'INVALID_AMOUNT',
    expectation: 'a non-negative amount with up to 2 decimal places',
  },
  currency: { code: 'INVALID_CURRENCY', expectation: 'a three-letter currency code' },
  cycle: { code: 'INVALID_CYCLE', expectation: 'daily, weekly, monthly or yearly' },
  isoDate: { code: 'INVALID_DATE', expectation: 'a valid ISO-8601 date or timestamp' },
  status: { code: 'INVALID_STATUS', expectation: 'active, trialing, paused or cancelled' },
};

function transformValue(
  spec: MappingFieldSpec,
  raw: unknown,
): { ok: true; value: string | number } | { ok: false; issue: MappingIssue } {
  const invalid = (): { ok: false; issue: MappingIssue } => {
    const { code, expectation } = TRANSFORM_ISSUE[spec.transform];
    return {
      ok: false,
      issue: {
        code,
        field: spec.source,
        message: `"${spec.source}" must be ${expectation} for ${spec.target}`,
      },
    };
  };
  switch (spec.transform) {
    case 'string': {
      if (typeof raw !== 'string' || raw.trim().length === 0) return invalid();
      return { ok: true, value: raw.trim() };
    }
    case 'amountMinor': {
      const minor = parseAmountToMinor(raw);
      return minor === null ? invalid() : { ok: true, value: minor };
    }
    case 'currency': {
      const currency = parseCurrencyCode(raw);
      return currency === null ? invalid() : { ok: true, value: currency };
    }
    case 'cycle': {
      const cycle = parseBillingCycle(raw);
      return cycle === null ? invalid() : { ok: true, value: cycle };
    }
    case 'isoDate': {
      const date = parseIsoDate(raw);
      return date === null ? invalid() : { ok: true, value: date };
    }
    case 'status': {
      const status = parseMappedStatus(raw);
      return status === null ? invalid() : { ok: true, value: status };
    }
  }
}

function mapFields(
  record: unknown,
  fields: readonly MappingFieldSpec[],
  defaults: MappingDefaults | undefined,
): MappingOutcome {
  if (!isPlainRecord(record)) {
    return {
      ok: false,
      issues: [{ code: 'INVALID_RECORD', field: 'record', message: 'Record must be an object' }],
    };
  }
  const issues: MappingIssue[] = [];
  const mapped: Partial<Record<SubscriptionTargetField, string | number>> = {};
  const flaggedTargets = new Set<SubscriptionTargetField>();

  for (const spec of fields) {
    const raw = readSourcePath(record, spec.source);
    if (isMissing(raw)) {
      const fallback =
        spec.target === 'currency'
          ? defaults?.currency
          : spec.target === 'cycle'
            ? defaults?.cycle
            : spec.target === 'status'
              ? defaults?.status
              : undefined;
      if (fallback !== undefined) {
        mapped[spec.target] = fallback;
      } else if (spec.required !== false) {
        flaggedTargets.add(spec.target);
        issues.push({
          code: 'MISSING_FIELD',
          field: spec.source,
          message: `"${spec.source}" is required for ${spec.target}`,
        });
      }
      continue;
    }
    const transformed = transformValue(spec, raw);
    if (transformed.ok) {
      mapped[spec.target] = transformed.value;
    } else {
      flaggedTargets.add(spec.target);
      issues.push(transformed.issue);
    }
  }

  // A template may omit or relax a required target; never emit an incomplete record.
  for (const target of REQUIRED_TARGET_FIELDS) {
    if (mapped[target] === undefined && !flaggedTargets.has(target)) {
      issues.push({
        code: 'MISSING_FIELD',
        field: target,
        message: `Required target "${target}" was not mapped`,
      });
    }
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  return {
    ok: true,
    record: Object.freeze({
      name: mapped.name as string,
      amountMinor: mapped.amountMinor as number,
      currency: mapped.currency as string,
      cycle: mapped.cycle as MappingBillingCycle,
      nextRenewalAt: mapped.nextRenewalAt as string,
      ...(mapped.status !== undefined
        ? { status: mapped.status as MappedSubscriptionStatus }
        : {}),
    }),
  };
}

/** Build a declarative strategy from field specs; custom logic can implement `mapRecord` directly. */
export function createFieldMappingStrategy(config: FieldMappingStrategyConfig): MappingTemplateStrategy {
  const fields = Object.freeze(config.fields.map((field) => Object.freeze({ ...field })));
  const defaults = config.defaults ? Object.freeze({ ...config.defaults }) : undefined;
  return Object.freeze({
    id: config.id,
    description: config.description,
    fields,
    mapRecord: (record: Readonly<Record<string, unknown>>): MappingOutcome =>
      mapFields(record, fields, defaults),
  });
}

function assertValidStrategy(strategy: unknown): asserts strategy is MappingTemplateStrategy {
  const invalid = (message: string): never => {
    throw new MappingTemplateError('INVALID_TEMPLATE', message);
  };
  if (!isPlainRecord(strategy)) invalid('Mapping template strategy must be an object');
  const candidate = strategy as unknown as Record<string, unknown>;
  if (typeof candidate.id !== 'string' || !TEMPLATE_ID_PATTERN.test(candidate.id)) {
    invalid('Mapping template id must match /^[a-z][a-z0-9_-]{1,63}$/');
  }
  if (typeof candidate.description !== 'string' || candidate.description.trim().length === 0) {
    invalid(`Mapping template "${String(candidate.id)}" must have a description`);
  }
  if (typeof candidate.mapRecord !== 'function') {
    invalid(`Mapping template "${String(candidate.id)}" must implement mapRecord()`);
  }
  if (!Array.isArray(candidate.fields) || candidate.fields.length === 0) {
    invalid(`Mapping template "${String(candidate.id)}" must declare at least one field`);
  }
  const seenTargets = new Set<string>();
  for (const field of candidate.fields as unknown[]) {
    if (!isPlainRecord(field)) invalid('Mapping field spec must be an object');
    const spec = field as Record<string, unknown>;
    if (!SUBSCRIPTION_TARGET_FIELDS.includes(spec.target as SubscriptionTargetField)) {
      invalid(`Unknown mapping target "${String(spec.target)}"`);
    }
    if (seenTargets.has(spec.target as string)) {
      invalid(`Duplicate mapping target "${String(spec.target)}"`);
    }
    seenTargets.add(spec.target as string);
    if (typeof spec.source !== 'string' || spec.source.trim().length === 0) {
      invalid(`Mapping target "${String(spec.target)}" must declare a source path`);
    }
    if (typeof spec.transform !== 'string' || !(spec.transform in TRANSFORM_ISSUE)) {
      invalid(`Unknown transform "${String(spec.transform)}" for target "${String(spec.target)}"`);
    }
  }
}

// ---------------------------------------------------------------------------
// Registry (strategy lookup)
// ---------------------------------------------------------------------------

export interface MappingDispatchOptions {
  readonly maxRows?: number;
  readonly observability?: MappingTemplateObservability;
}

export interface MappingRecordResult {
  readonly index: number;
  readonly status: 'mapped' | 'rejected';
  readonly record?: MappedSubscription;
  readonly issues: readonly MappingIssue[];
}

export interface MappingDispatchResult {
  readonly templateId: string;
  readonly rows: readonly MappingRecordResult[];
  readonly mappedCount: number;
  readonly rejectedCount: number;
}

export class MappingTemplateRegistry {
  private readonly strategies = new Map<string, MappingTemplateStrategy>();

  /** Register a strategy; duplicate ids are rejected. */
  register(strategy: MappingTemplateStrategy): this {
    assertValidStrategy(strategy);
    if (this.strategies.has(strategy.id)) {
      throw new MappingTemplateError(
        'DUPLICATE_TEMPLATE',
        `Mapping template "${strategy.id}" is already registered`,
      );
    }
    this.strategies.set(strategy.id, strategy);
    return this;
  }

  has(templateId: string): boolean {
    return this.strategies.has(templateId);
  }

  /** Resolve a strategy by id; unknown ids throw `UNKNOWN_TEMPLATE`. */
  get(templateId: string): MappingTemplateStrategy {
    const strategy = this.strategies.get(templateId);
    if (!strategy) {
      throw new MappingTemplateError(
        'UNKNOWN_TEMPLATE',
        `Unknown mapping template: ${String(templateId)}`,
      );
    }
    return strategy;
  }

  /** Frozen descriptors for UI pickers and documentation. */
  list(): readonly MappingTemplateDescriptor[] {
    return Object.freeze(
      [...this.strategies.values()].map((strategy) =>
        Object.freeze({
          id: strategy.id,
          description: strategy.description,
          fields: Object.freeze(strategy.fields.map((field) => Object.freeze({ ...field }))),
        }),
      ),
    );
  }

  /**
   * Strategy-pattern dispatch: resolve the strategy for `templateId` and map
   * each record. Per-row failures are captured; dispatch failures throw.
   */
  dispatch(
    templateId: string,
    records: readonly unknown[],
    options: MappingDispatchOptions = {},
  ): MappingDispatchResult {
    const startedAt = Date.now();
    const observability = options.observability;
    const fail = (code: MappingTemplateErrorCode, message: string): never => {
      observability?.log?.({
        level: 'warn',
        event: 'mapping_template.dispatch_rejected',
        templateId,
        details: { code, message },
      });
      observability?.metric?.({
        name: 'mapping_template.requests_rejected',
        value: 1,
        tags: { code },
      });
      observability?.trace?.({
        operation: 'mapping_template.dispatch',
        templateId,
        durationMs: Date.now() - startedAt,
        status: 'error',
      });
      throw new MappingTemplateError(code, message);
    };

    let strategy: MappingTemplateStrategy;
    try {
      strategy = this.get(templateId);
    } catch (error) {
      return fail(
        'UNKNOWN_TEMPLATE',
        error instanceof Error ? error.message : `Unknown mapping template: ${String(templateId)}`,
      );
    }
    if (!Array.isArray(records)) {
      return fail('INVALID_RECORDS', 'records must be an array');
    }
    const maxRows = options.maxRows ?? DEFAULT_MAX_MAPPING_ROWS;
    if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > MAX_MAPPING_ROWS) {
      return fail('INVALID_OPTIONS', `maxRows must be an integer between 1 and ${MAX_MAPPING_ROWS}`);
    }
    if (records.length > maxRows) {
      return fail(
        'ROW_LIMIT_EXCEEDED',
        `Mapping request has ${records.length} rows; the limit is ${maxRows}`,
      );
    }

    const rows: MappingRecordResult[] = records.map((record, index) => {
      const outcome: MappingOutcome = isPlainRecord(record)
        ? strategy.mapRecord(record)
        : {
            ok: false,
            issues: [
              { code: 'INVALID_RECORD', field: 'record', message: 'Record must be an object' },
            ],
          };
      if (outcome.ok) {
        return Object.freeze({ index, status: 'mapped' as const, record: outcome.record, issues: [] });
      }
      observability?.log?.({
        level: 'warn',
        event: 'mapping_template.dispatched',
        templateId: strategy.id,
        details: {
          rowIndex: index,
          rejected: true,
          codes: outcome.issues.map((issue) => issue.code).join(','),
        },
      });
      return Object.freeze({
        index,
        status: 'rejected' as const,
        issues: Object.freeze(outcome.issues.map((issue) => Object.freeze({ ...issue }))),
      });
    });

    const mappedCount = rows.filter((row) => row.status === 'mapped').length;
    const rejectedCount = rows.length - mappedCount;
    const result: MappingDispatchResult = Object.freeze({
      templateId: strategy.id,
      rows: Object.freeze(rows),
      mappedCount,
      rejectedCount,
    });

    observability?.log?.({
      level: 'info',
      event: 'mapping_template.dispatched',
      templateId: strategy.id,
      details: { rowCount: rows.length, mappedCount, rejectedCount },
    });
    observability?.metric?.({
      name: 'mapping_template.dispatches',
      value: 1,
      tags: { template: strategy.id },
    });
    observability?.metric?.({
      name: 'mapping_template.records_mapped',
      value: mappedCount,
      tags: { template: strategy.id },
    });
    observability?.metric?.({
      name: 'mapping_template.records_rejected',
      value: rejectedCount,
      tags: { template: strategy.id },
    });
    observability?.trace?.({
      operation: 'mapping_template.dispatch',
      templateId: strategy.id,
      durationMs: Date.now() - startedAt,
      status: 'ok',
    });
    return result;
  }
}

/** Registry pre-loaded with the built-in templates. */
export function createDefaultMappingTemplateRegistry(): MappingTemplateRegistry {
  return new MappingTemplateRegistry()
    .register(
      createFieldMappingStrategy({
        id: 'generic',
        description: 'Canonical SubTrackr fields (name, amount, currency, cycle, nextRenewalAt)',
        fields: [
          { target: 'name', source: 'name', transform: 'string' },
          { target: 'amountMinor', source: 'amount', transform: 'amountMinor' },
          { target: 'currency', source: 'currency', transform: 'currency' },
          { target: 'cycle', source: 'cycle', transform: 'cycle' },
          { target: 'nextRenewalAt', source: 'nextRenewalAt', transform: 'isoDate' },
          { target: 'status', source: 'status', transform: 'status', required: false },
        ],
      }),
    )
    .register(
      createFieldMappingStrategy({
        id: 'csv_subscriptions',
        description: 'Subscription spreadsheet export with snake_case headers',
        fields: [
          { target: 'name', source: 'subscription_name', transform: 'string' },
          { target: 'amountMinor', source: 'amount', transform: 'amountMinor' },
          { target: 'currency', source: 'currency', transform: 'currency' },
          { target: 'cycle', source: 'billing_cycle', transform: 'cycle' },
          { target: 'nextRenewalAt', source: 'next_renewal', transform: 'isoDate' },
          { target: 'status', source: 'status', transform: 'status', required: false },
        ],
      }),
    )
    .register(
      createFieldMappingStrategy({
        id: 'provider_invoice',
        description: 'Accounting provider invoice payload (vendor + invoice + renewal)',
        fields: [
          { target: 'name', source: 'vendor.displayName', transform: 'string' },
          { target: 'amountMinor', source: 'invoice.total', transform: 'amountMinor' },
          { target: 'currency', source: 'invoice.currency', transform: 'currency', required: false },
          { target: 'cycle', source: 'invoice.interval', transform: 'cycle' },
          { target: 'nextRenewalAt', source: 'renewal.date', transform: 'isoDate' },
          { target: 'status', source: 'invoice.status', transform: 'status', required: false },
        ],
        defaults: { currency: 'USD', status: 'active' },
      }),
    );
}

// ---------------------------------------------------------------------------
// Express middleware
// ---------------------------------------------------------------------------

export interface MappingTemplateContext {
  readonly templateId: string;
  readonly descriptor: MappingTemplateDescriptor;
  map(
    records: readonly unknown[],
    options?: Omit<MappingDispatchOptions, 'observability'>,
  ): MappingDispatchResult;
}

export type MappingTemplateRequest = Request & { mappingTemplate?: MappingTemplateContext };

export interface MappingTemplateMiddlewareOptions {
  readonly registry?: MappingTemplateRegistry;
  readonly header?: string;
  readonly maxRows?: number;
  readonly observability?: MappingTemplateObservability;
  /** Override how the requested template id is read from the request. */
  readonly templateIdFromRequest?: (req: Request) => string | undefined;
}

export interface MappingTemplateMiddlewareMetrics {
  readonly attached: number;
  readonly rejected: number;
  readonly byCode: Readonly<Record<string, number>>;
}

export type MappingTemplateMiddleware = ((
  req: Request,
  res: Response,
  next: NextFunction,
) => void) & {
  getMetrics(): MappingTemplateMiddlewareMetrics;
  resetMetrics(): void;
};

function requestHeader(req: Request, name: string): string | undefined {
  const raw = req.headers?.[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

export function getMappingTemplateContext(req: Request): MappingTemplateContext | undefined {
  return (req as MappingTemplateRequest).mappingTemplate;
}

/**
 * Resolve the requested mapping template strategy once per request and attach
 * a bound `map` dispatcher to `req.mappingTemplate` for the route handler.
 */
export function createMappingTemplateMiddleware(
  options: MappingTemplateMiddlewareOptions = {},
): MappingTemplateMiddleware {
  const header = (options.header ?? MAPPING_TEMPLATE_HEADER).toLowerCase();
  const registry = options.registry ?? createDefaultMappingTemplateRegistry();
  let attached = 0;
  let rejected = 0;
  const byCode: Record<string, number> = {};

  const snapshot = (): MappingTemplateMiddlewareMetrics => ({
    attached,
    rejected,
    byCode: { ...byCode },
  });

  const reject = (req: Request, res: Response, templateId: string | undefined, code: string, message: string, details: Record<string, string>): void => {
    rejected += 1;
    byCode[code] = (byCode[code] ?? 0) + 1;
    options.observability?.log?.({
      level: 'warn',
      event: 'mapping_template.request_rejected',
      ...(templateId !== undefined ? { templateId } : {}),
      details: { code, header },
    });
    options.observability?.metric?.({
      name: 'mapping_template.requests_rejected',
      value: 1,
      tags: { code },
    });
    options.observability?.trace?.({
      operation: 'mapping_template.request',
      durationMs: 0,
      status: 'error',
    });
    sendError(req, res, 400, message, { code, details });
  };

  const middleware = ((req: Request, res: Response, next: NextFunction): void => {
    const requested = options.templateIdFromRequest?.(req);
    const templateId =
      (typeof requested === 'string' && requested.trim().length > 0
        ? requested.trim()
        : undefined) ?? requestHeader(req, header);
    if (!templateId) {
      reject(req, res, undefined, 'MAPPING_TEMPLATE_REQUIRED', 'A mapping template is required', {
        header,
      });
      return;
    }
    if (!registry.has(templateId)) {
      reject(req, res, templateId, 'MAPPING_TEMPLATE_UNKNOWN', `Unknown mapping template: ${templateId}`, {
        templateId,
        available: registry
          .list()
          .map((descriptor) => descriptor.id)
          .join(','),
      });
      return;
    }

    const strategy = registry.get(templateId);
    const descriptor = Object.freeze({
      id: strategy.id,
      description: strategy.description,
      fields: strategy.fields,
    });
    const context: MappingTemplateContext = Object.freeze({
      templateId: strategy.id,
      descriptor,
      map: (
        records: readonly unknown[],
        mapOptions: Omit<MappingDispatchOptions, 'observability'> = {},
      ): MappingDispatchResult =>
        registry.dispatch(strategy.id, records, {
          maxRows: mapOptions.maxRows ?? options.maxRows,
          observability: options.observability,
        }),
    });
    (req as MappingTemplateRequest).mappingTemplate = context;
    attached += 1;
    options.observability?.log?.({
      level: 'info',
      event: 'mapping_template.attached',
      templateId: strategy.id,
      details: { header },
    });
    options.observability?.metric?.({
      name: 'mapping_template.requests_attached',
      value: 1,
      tags: { template: strategy.id },
    });
    next();
  }) as MappingTemplateMiddleware;

  middleware.getMetrics = () => snapshot();
  middleware.resetMetrics = () => {
    attached = 0;
    rejected = 0;
    for (const code of Object.keys(byCode)) delete byCode[code];
  };
  return middleware;
}
