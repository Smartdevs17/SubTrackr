import type { NextFunction, Request, Response } from 'express';
import {
  createMappingTemplateMiddleware,
  createDefaultMappingTemplateRegistry,
  createFieldMappingStrategy,
  getMappingTemplateContext,
  MAPPING_TEMPLATE_HEADER,
  MappingTemplateError,
  MappingTemplateRegistry,
  parseAmountToMinor,
  parseBillingCycle,
  parseCurrencyCode,
  parseIsoDate,
  parseMappedStatus,
  type MappingTemplateMiddleware,
  type MappingTemplateObservability,
  type MappingTemplateStrategy,
} from '../mapping_template';
import {
  createInitialMappingTemplateState,
  defaultMappingTemplateRegistry,
  formatMappedAmount,
  formatMappedSubscription,
  MAPPING_TEMPLATE_REQUEST_HEADER,
  mappedPreviewRows,
  previewMappingTemplate,
  reduceMappingTemplateState,
  rejectedPreviewRows,
} from '../../../../apps/web/components/mapping_template/index';

const CSV_ROWS: unknown[] = [
  {
    subscription_name: ' Netflix ',
    amount: '15.99',
    currency: 'usd',
    billing_cycle: 'Monthly',
    next_renewal: '2027-01-15',
    status: 'active',
  },
  {
    subscription_name: 'Spotify',
    amount: 9.99,
    currency: 'EUR',
    billing_cycle: 'month',
    next_renewal: '2027-02-01T08:30:00Z',
  },
  {
    amount: '12.999',
    currency: 'US',
    billing_cycle: 'hourly',
    next_renewal: '2026-02-30',
    status: 'archived',
  },
  null,
  'not-a-record',
  {
    subscription_name: 'No Renewal Date',
    amount: '4.00',
    currency: 'USD',
    billing_cycle: 'weekly',
  },
];

function expectErrorCode(run: () => unknown, code: string): void {
  let thrown: unknown;
  try {
    run();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(MappingTemplateError);
  expect((thrown as MappingTemplateError).code).toBe(code);
}

type ResponseDouble = Response & { statusCode: number; body: unknown };

function responseDouble(): ResponseDouble {
  const res: ResponseDouble = {
    statusCode: 0,
    body: undefined as unknown,
    setHeader: jest.fn(),
    status: jest.fn((code: number) => {
      res.statusCode = code;
      return res;
    }),
    json: jest.fn((body: unknown) => {
      res.body = body;
      return res;
    }),
  };
  return res;
}

function requestDouble(headers: Record<string, string | string[] | undefined> = {}): Request {
  return { headers, method: 'POST', path: '/imports' } as unknown as Request;
}

describe('mapping template value normalisation', () => {
  it('parses major-unit amounts into safe minor units', () => {
    expect(parseAmountToMinor(12.99)).toBe(1299);
    expect(parseAmountToMinor(19.99)).toBe(1999);
    expect(parseAmountToMinor(13)).toBe(1300);
    expect(parseAmountToMinor(0)).toBe(0);
    expect(parseAmountToMinor('12.99')).toBe(1299);
    expect(parseAmountToMinor('$1,234.50')).toBe(123450);
    expect(parseAmountToMinor('€0.5')).toBe(50);
    expect(parseAmountToMinor(' 7 ')).toBe(700);
    expect(parseAmountToMinor('12.999')).toBeNull();
    expect(parseAmountToMinor('-5')).toBeNull();
    expect(parseAmountToMinor(-1)).toBeNull();
    expect(parseAmountToMinor('abc')).toBeNull();
    expect(parseAmountToMinor(Number.NaN)).toBeNull();
    expect(parseAmountToMinor(Number.POSITIVE_INFINITY)).toBeNull();
    expect(parseAmountToMinor(true)).toBeNull();
  });

  it('normalises currency, cycle, date and status values', () => {
    expect(parseCurrencyCode(' usd ')).toBe('USD');
    expect(parseCurrencyCode('US')).toBeNull();
    expect(parseCurrencyCode(123)).toBeNull();
    expect(parseBillingCycle('Monthly')).toBe('monthly');
    expect(parseBillingCycle('annual')).toBe('yearly');
    expect(parseBillingCycle('W')).toBe('weekly');
    expect(parseBillingCycle('hourly')).toBeNull();
    expect(parseIsoDate('2027-01-15')).toBe('2027-01-15T00:00:00.000Z');
    expect(parseIsoDate('2027-01-15T12:30:00+02:00')).toBe('2027-01-15T10:30:00.000Z');
    expect(parseIsoDate('2026-02-30')).toBeNull();
    expect(parseIsoDate('not a date')).toBeNull();
    expect(parseIsoDate(20270115)).toBeNull();
    expect(parseMappedStatus(' Active ')).toBe('active');
    expect(parseMappedStatus('archived')).toBeNull();
  });
});

describe('MappingTemplateRegistry strategy dispatch', () => {
  it('ships built-in templates as frozen descriptors', () => {
    const registry = createDefaultMappingTemplateRegistry();
    expect(registry.has('generic')).toBe(true);
    expect(registry.has('csv_subscriptions')).toBe(true);
    expect(registry.has('provider_invoice')).toBe(true);
    expect(registry.has('nope')).toBe(false);
    const descriptors = registry.list();
    expect(descriptors.map((descriptor) => descriptor.id)).toEqual([
      'generic',
      'csv_subscriptions',
      'provider_invoice',
    ]);
    expect(Object.isFrozen(descriptors)).toBe(true);
    expect(Object.isFrozen(descriptors[0])).toBe(true);
    expect(Object.isFrozen(descriptors[0].fields[0])).toBe(true);
    expectErrorCode(() => registry.get('nope'), 'UNKNOWN_TEMPLATE');
  });

  it('rejects duplicate and malformed strategies', () => {
    const registry = createDefaultMappingTemplateRegistry();
    const generic = registry.get('generic');
    expectErrorCode(() => registry.register(generic), 'DUPLICATE_TEMPLATE');

    const base = {
      id: 'custom',
      description: 'Custom',
      fields: [{ target: 'name', source: 'name', transform: 'string' }],
      mapRecord: () => ({ ok: true as const, record: {} as never }),
    };
    const invalid: unknown[] = [
      null,
      { ...base, id: 'Bad Id' },
      { ...base, description: '  ' },
      { ...base, fields: [] },
      { ...base, fields: [{ target: 'unknown', source: 'x', transform: 'string' }] },
      {
        ...base,
        fields: [
          { target: 'name', source: 'a', transform: 'string' },
          { target: 'name', source: 'b', transform: 'string' },
        ],
      },
      { ...base, fields: [{ target: 'name', source: 'name', transform: 'explode' }] },
      { ...base, fields: [{ target: 'name', source: ' ', transform: 'string' }] },
      { ...base, mapRecord: undefined },
    ];
    for (const strategy of invalid) {
      expectErrorCode(
        () => registry.register(strategy as MappingTemplateStrategy),
        'INVALID_TEMPLATE',
      );
    }
  });

  it('dispatches csv_subscriptions rows and isolates rejected rows with typed issues', () => {
    const registry = createDefaultMappingTemplateRegistry();
    const log = jest.fn();
    const metric = jest.fn();
    const trace = jest.fn();
    const observability: MappingTemplateObservability = { log, metric, trace };

    const result = registry.dispatch('csv_subscriptions', CSV_ROWS, { observability });

    expect(result.templateId).toBe('csv_subscriptions');
    expect(result.mappedCount).toBe(2);
    expect(result.rejectedCount).toBe(4);
    expect(result.rows.map((row) => row.status)).toEqual([
      'mapped',
      'mapped',
      'rejected',
      'rejected',
      'rejected',
      'rejected',
    ]);
    expect(Object.isFrozen(result)).toBe(true);
    expect(result.rows[0]).toEqual({
      index: 0,
      status: 'mapped',
      record: {
        name: 'Netflix',
        amountMinor: 1599,
        currency: 'USD',
        cycle: 'monthly',
        nextRenewalAt: '2027-01-15T00:00:00.000Z',
        status: 'active',
      },
      issues: [],
    });
    const second = result.rows[1].record;
    expect(second).toEqual({
      name: 'Spotify',
      amountMinor: 999,
      currency: 'EUR',
      cycle: 'monthly',
      nextRenewalAt: '2027-02-01T08:30:00.000Z',
    });
    expect(Object.prototype.hasOwnProperty.call(second, 'status')).toBe(false);

    const rejectedRow = result.rows[2];
    expect(rejectedRow.record).toBeUndefined();
    expect(rejectedRow.issues.map((issue) => [issue.code, issue.field])).toEqual([
      ['MISSING_FIELD', 'subscription_name'],
      ['INVALID_AMOUNT', 'amount'],
      ['INVALID_CURRENCY', 'currency'],
      ['INVALID_CYCLE', 'billing_cycle'],
      ['INVALID_DATE', 'next_renewal'],
      ['INVALID_STATUS', 'status'],
    ]);
    expect(result.rows[3].issues).toEqual([
      { code: 'INVALID_RECORD', field: 'record', message: 'Record must be an object' },
    ]);
    expect(result.rows[4].issues[0].code).toBe('INVALID_RECORD');
    // A single missing required source yields exactly one issue.
    expect(result.rows[5].issues).toEqual([
      {
        code: 'MISSING_FIELD',
        field: 'next_renewal',
        message: '"next_renewal" is required for nextRenewalAt',
      },
    ]);

    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'info',
        event: 'mapping_template.dispatched',
        details: { rowCount: 6, mappedCount: 2, rejectedCount: 4 },
      }),
    );
    expect(metric).toHaveBeenCalledWith({
      name: 'mapping_template.records_mapped',
      value: 2,
      tags: { template: 'csv_subscriptions' },
    });
    expect(metric).toHaveBeenCalledWith({
      name: 'mapping_template.records_rejected',
      value: 4,
      tags: { template: 'csv_subscriptions' },
    });
    expect(trace).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'mapping_template.dispatch',
        templateId: 'csv_subscriptions',
        status: 'ok',
      }),
    );
  });

  it('maps nested provider_invoice payloads with defaults', () => {
    const registry = createDefaultMappingTemplateRegistry();
    const result = registry.dispatch('provider_invoice', [
      {
        vendor: { displayName: 'Acme Cloud' },
        invoice: { total: '1,200.00', interval: 'annual' },
        renewal: { date: '2027-03-01T00:00:00.000Z' },
      },
      {
        vendor: { displayName: 'Dev Tools' },
        invoice: { total: 25, currency: 'eur', interval: 'm', status: 'trialing' },
        renewal: { date: '2027-01-05' },
      },
      { invoice: { total: 5, interval: 'monthly' }, renewal: { date: '2027-01-05' } },
    ]);

    expect(result.mappedCount).toBe(2);
    expect(result.rows[0].record).toEqual({
      name: 'Acme Cloud',
      amountMinor: 120000,
      currency: 'USD',
      cycle: 'yearly',
      nextRenewalAt: '2027-03-01T00:00:00.000Z',
      status: 'active',
    });
    expect(result.rows[1].record).toMatchObject({ currency: 'EUR', status: 'trialing' });
    expect(result.rows[2].issues).toEqual([
      {
        code: 'MISSING_FIELD',
        field: 'vendor.displayName',
        message: '"vendor.displayName" is required for name',
      },
    ]);
  });

  it('maps canonical generic rows and rejects non-string names', () => {
    const registry = createDefaultMappingTemplateRegistry();
    const result = registry.dispatch('generic', [
      {
        name: 'News',
        amount: 4.5,
        currency: 'gbp',
        cycle: 'weekly',
        nextRenewalAt: '2027-01-01T09:00:00.000Z',
      },
      {
        name: 42,
        amount: 4.5,
        currency: 'GBP',
        cycle: 'weekly',
        nextRenewalAt: '2027-01-01T09:00:00.000Z',
      },
    ]);
    expect(result.rows[0].record).toEqual({
      name: 'News',
      amountMinor: 450,
      currency: 'GBP',
      cycle: 'weekly',
      nextRenewalAt: '2027-01-01T09:00:00.000Z',
    });
    expect(result.rows[1].issues).toEqual([
      {
        code: 'INVALID_NAME',
        field: 'name',
        message: '"name" must be a non-empty string for name',
      },
    ]);
  });

  it('supports custom strategies, defaults and incomplete-template guards', () => {
    const registry = new MappingTemplateRegistry()
      .register(
        createFieldMappingStrategy({
          id: 'cycle_default',
          description: 'CSV rows that omit the billing cycle',
          fields: [
            { target: 'name', source: 'name', transform: 'string' },
            { target: 'amountMinor', source: 'amount', transform: 'amountMinor' },
            { target: 'currency', source: 'currency', transform: 'currency' },
            { target: 'cycle', source: 'cycle', transform: 'cycle', required: false },
            { target: 'nextRenewalAt', source: 'renewal', transform: 'isoDate' },
          ],
          defaults: { cycle: 'monthly' },
        }),
      )
      .register({
        id: 'hand_written',
        description: 'Custom code path',
        fields: [{ target: 'name', source: 'title', transform: 'string' }],
        mapRecord: (record) =>
          record.title === 'skip'
            ? { ok: false, issues: [{ code: 'INVALID_NAME', field: 'title', message: 'skipped' }] }
            : {
                ok: true,
                record: {
                  name: String(record.title),
                  amountMinor: 0,
                  currency: 'USD',
                  cycle: 'monthly',
                  nextRenewalAt: '2027-01-01T00:00:00.000Z',
                },
              },
      })
      .register(
        createFieldMappingStrategy({
          id: 'incomplete',
          description: 'Omits required targets',
          fields: [
            { target: 'name', source: 'name', transform: 'string' },
            { target: 'status', source: 'status', transform: 'status', required: false },
          ],
        }),
      );

    const withDefault = registry.dispatch('cycle_default', [
      { name: 'Defaulted', amount: '3.00', currency: 'USD', renewal: '2027-01-01' },
    ]);
    expect(withDefault.rows[0].record?.cycle).toBe('monthly');

    const missingCycle = registry.dispatch('cycle_default', [
      { name: 'No Cycle', amount: '3.00', currency: 'USD', renewal: '2027-01-01', cycle: '' },
    ]);
    expect(missingCycle.rows[0].record?.cycle).toBe('monthly');

    expect(registry.dispatch('hand_written', [{ title: 'ok' }]).mappedCount).toBe(1);
    expect(registry.dispatch('hand_written', [{ title: 'skip' }]).rows[0].issues[0].code).toBe(
      'INVALID_NAME',
    );

    const incomplete = registry.dispatch('incomplete', [{ name: 'Only Name' }]);
    expect(incomplete.rows[0].status).toBe('rejected');
    expect(incomplete.rows[0].issues.map((issue) => [issue.code, issue.field])).toEqual([
      ['MISSING_FIELD', 'amountMinor'],
      ['MISSING_FIELD', 'currency'],
      ['MISSING_FIELD', 'cycle'],
      ['MISSING_FIELD', 'nextRenewalAt'],
    ]);
  });

  it('throws typed dispatch errors and reports them through observability', () => {
    const registry = createDefaultMappingTemplateRegistry();
    const log = jest.fn();
    const metric = jest.fn();
    const trace = jest.fn();
    const observability = { log, metric, trace };

    expectErrorCode(
      () => registry.dispatch('missing_template', [], { observability }),
      'UNKNOWN_TEMPLATE',
    );
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        event: 'mapping_template.dispatch_rejected',
        templateId: 'missing_template',
      }),
    );
    expect(metric).toHaveBeenCalledWith({
      name: 'mapping_template.requests_rejected',
      value: 1,
      tags: { code: 'UNKNOWN_TEMPLATE' },
    });
    expect(trace).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'mapping_template.dispatch', status: 'error' }),
    );

    expectErrorCode(
      () => registry.dispatch('generic', 'not-an-array' as unknown as unknown[]),
      'INVALID_RECORDS',
    );
    expectErrorCode(() => registry.dispatch('generic', [], { maxRows: 0 }), 'INVALID_OPTIONS');
    expectErrorCode(
      () => registry.dispatch('generic', [], { maxRows: 5001 }),
      'INVALID_OPTIONS',
    );
    expectErrorCode(
      () => registry.dispatch('generic', [{}, {}, {}], { maxRows: 2 }),
      'ROW_LIMIT_EXCEEDED',
    );

    const empty = registry.dispatch('generic', []);
    expect(empty).toEqual({
      templateId: 'generic',
      rows: [],
      mappedCount: 0,
      rejectedCount: 0,
    });
  });
});

describe('mapping template middleware', () => {
  it('attaches a bound dispatcher for a known template header', () => {
    const log = jest.fn();
    const metric = jest.fn();
    const middleware = createMappingTemplateMiddleware({
      observability: { log, metric },
    });
    const req = requestDouble({ [MAPPING_TEMPLATE_HEADER]: ' csv_subscriptions ' });
    const res = responseDouble();
    const next = jest.fn() as NextFunction;

    middleware(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(middleware.getMetrics()).toEqual({ attached: 1, rejected: 0, byCode: {} });
    expect(metric).toHaveBeenCalledWith({
      name: 'mapping_template.requests_attached',
      value: 1,
      tags: { template: 'csv_subscriptions' },
    });

    const context = getMappingTemplateContext(req);
    expect(context?.templateId).toBe('csv_subscriptions');
    expect(context?.descriptor.id).toBe('csv_subscriptions');
    expect(context?.descriptor.fields.length).toBe(6);

    const mapped = context?.map(CSV_ROWS.slice(0, 2));
    expect(mapped?.mappedCount).toBe(2);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'info',
        event: 'mapping_template.dispatched',
        templateId: 'csv_subscriptions',
      }),
    );
  });

  it('rejects missing and unknown templates with canonical error envelopes', () => {
    const observability = { log: jest.fn(), metric: jest.fn(), trace: jest.fn() };
    const middleware = createMappingTemplateMiddleware({ observability });

    const missingReq = requestDouble();
    const missingRes = responseDouble();
    const missingNext = jest.fn() as NextFunction;
    middleware(missingReq, missingRes, missingNext);

    expect(missingNext).not.toHaveBeenCalled();
    expect(missingRes.statusCode).toBe(400);
    expect(missingRes.body).toMatchObject({
      success: false,
      error: {
        code: 'MAPPING_TEMPLATE_REQUIRED',
        details: { header: MAPPING_TEMPLATE_HEADER },
      },
    });
    expect(getMappingTemplateContext(missingReq)).toBeUndefined();

    const unknownReq = requestDouble({ [MAPPING_TEMPLATE_HEADER]: ['does_not_exist'] });
    const unknownRes = responseDouble();
    const unknownNext = jest.fn() as NextFunction;
    middleware(unknownReq, unknownRes, unknownNext);

    expect(unknownNext).not.toHaveBeenCalled();
    expect(unknownRes.statusCode).toBe(400);
    expect(unknownRes.body).toMatchObject({
      success: false,
      error: {
        code: 'MAPPING_TEMPLATE_UNKNOWN',
        details: {
          templateId: 'does_not_exist',
          available: 'generic,csv_subscriptions,provider_invoice',
        },
      },
    });
    expect(middleware.getMetrics()).toEqual({
      attached: 0,
      rejected: 2,
      byCode: { MAPPING_TEMPLATE_REQUIRED: 1, MAPPING_TEMPLATE_UNKNOWN: 1 },
    });
    expect(observability.log).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'warn', event: 'mapping_template.request_rejected' }),
    );
    expect(observability.metric).toHaveBeenCalledWith({
      name: 'mapping_template.requests_rejected',
      value: 1,
      tags: { code: 'MAPPING_TEMPLATE_UNKNOWN' },
    });
    expect(observability.trace).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'mapping_template.request', status: 'error' }),
    );

    middleware.resetMetrics();
    expect(middleware.getMetrics()).toEqual({ attached: 0, rejected: 0, byCode: {} });
  });

  it('honours custom registry, header, resolver and row ceiling', () => {
    const registry = new MappingTemplateRegistry().register({
      id: 'titles',
      description: 'Title-only strategy',
      fields: [{ target: 'name', source: 'title', transform: 'string' }],
      mapRecord: (record) => ({ ok: true, record: { name: String(record.title) } as never }),
    });
    const middleware: MappingTemplateMiddleware = createMappingTemplateMiddleware({
      registry,
      header: 'x-custom-template',
      maxRows: 1,
      templateIdFromRequest: (req) => (req.query?.template as string | undefined) ?? undefined,
    });

    const req = requestDouble({});
    (req as unknown as { query: Record<string, string> }).query = { template: 'titles' };
    const res = responseDouble();
    const next = jest.fn() as NextFunction;
    middleware(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);

    const context = getMappingTemplateContext(req);
    expect(context?.map([{ title: 'One' }]).mappedCount).toBe(1);
    expectErrorCode(() => context?.map([{ title: 'One' }, { title: 'Two' }]) ?? undefined, 'ROW_LIMIT_EXCEEDED');
    expect(context?.map([{ title: 'One' }, { title: 'Two' }], { maxRows: 2 }).mappedCount).toBe(2);

    // A blank resolver result falls back to the configured header.
    const fallback = createMappingTemplateMiddleware({ templateIdFromRequest: () => '   ' });
    const fallbackReq = requestDouble({ [MAPPING_TEMPLATE_HEADER]: 'generic' });
    const fallbackNext = jest.fn() as NextFunction;
    fallback(fallbackReq, responseDouble(), fallbackNext);
    expect(fallbackNext).toHaveBeenCalledTimes(1);
    expect(getMappingTemplateContext(fallbackReq)?.templateId).toBe('generic');
  });
});

describe('mapping template web view model', () => {
  it('reduces template selection, preview lifecycle and filters rows', () => {
    const initial = createInitialMappingTemplateState();
    expect(initial.status).toBe('idle');
    expect(initial.templates.map((template) => template.id)).toEqual([
      'generic',
      'csv_subscriptions',
      'provider_invoice',
    ]);
    expect(defaultMappingTemplateRegistry.has('csv_subscriptions')).toBe(true);
    expect(MAPPING_TEMPLATE_REQUEST_HEADER).toBe('x-mapping-template');

    // Selecting an unknown template leaves state untouched.
    expect(
      reduceMappingTemplateState(initial, { type: 'select-template', templateId: 'nope' }),
    ).toBe(initial);
    expect(reduceMappingTemplateState(initial, { type: 'preview-start' })).toBe(initial);

    const selected = reduceMappingTemplateState(initial, {
      type: 'select-template',
      templateId: 'csv_subscriptions',
    });
    expect(selected).toMatchObject({ status: 'editing', selectedTemplateId: 'csv_subscriptions' });
    const previewing = reduceMappingTemplateState(selected, { type: 'preview-start' });
    expect(previewing.status).toBe('previewing');

    const action = previewMappingTemplate('csv_subscriptions', CSV_ROWS.slice(0, 3));
    expect(action.type).toBe('preview-success');
    const ready = reduceMappingTemplateState(previewing, action);
    expect(ready.status).toBe('ready');
    expect(ready.previewRows).toHaveLength(3);
    expect(ready.previewRows[0]).toMatchObject({
      index: 0,
      status: 'mapped',
      summary: 'Netflix — USD 15.99 / monthly (active)',
    });
    expect(ready.previewRows[2]).toMatchObject({
      index: 2,
      status: 'rejected',
      summary: 'Row 3 rejected (MISSING_FIELD, INVALID_AMOUNT, INVALID_CURRENCY, INVALID_CYCLE, INVALID_DATE, INVALID_STATUS)',
    });
    expect(mappedPreviewRows(ready)).toHaveLength(2);
    expect(rejectedPreviewRows(ready)).toHaveLength(1);
    expect(formatMappedAmount(999, 'eur')).toBe('EUR 9.99');
    expect(formatMappedSubscription(ready.previewRows[1].record!)).toBe(
      'Spotify — EUR 9.99 / monthly',
    );

    const cleared = reduceMappingTemplateState(ready, { type: 'clear' });
    expect(cleared).toMatchObject({
      status: 'idle',
      selectedTemplateId: null,
      result: null,
      previewRows: [],
      error: null,
    });
    expect(cleared.templates).toBe(ready.templates);
  });

  it('turns dispatch failures into error state without keeping stale preview rows', () => {
    const ready = reduceMappingTemplateState(createInitialMappingTemplateState(), {
      type: 'preview-success',
      result: defaultMappingTemplateRegistry.dispatch('generic', []),
    });
    const failure = previewMappingTemplate('unknown_template', []);
    expect(failure).toEqual({
      type: 'preview-failure',
      error: 'Unknown mapping template: unknown_template',
    });
    const failed = reduceMappingTemplateState(ready, failure);
    expect(failed).toMatchObject({
      status: 'error',
      error: 'Unknown mapping template: unknown_template',
      result: null,
      previewRows: [],
    });
    expect(failed.selectedTemplateId).toBe('generic');

    const custom = previewMappingTemplate('generic', [], {
      registry: new MappingTemplateRegistry(),
    });
    expect(custom.type).toBe('preview-failure');
  });
});
