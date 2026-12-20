import { BillingCycle } from '../../../../../src/types/subscription';
import type {
  ProrationCalculationRequest,
  ProrationCalculationResult,
} from '../../../../../src/types/prorationCalculator';
import { fail, ok } from '../../../../services/shared/apiResponse';
import { calculateExactProration } from '../../../../services/billing/prorationEngine';
import {
  assertUpgradeProrationResponseSize,
  decodeUpgradeProrationBatch,
  encodeUpgradeProrationBatch,
  MAX_UPGRADE_PRORATION_AMOUNT,
  MAX_UPGRADE_PRORATION_BATCH_SIZE,
  MAX_UPGRADE_PRORATION_REQUEST_BYTES,
  MAX_UPGRADE_PRORATION_RESPONSE_BYTES,
  MAX_UPGRADE_PRORATION_RESPONSE_ENVELOPE_BYTES,
  UpgradeProrationBatchError,
  UPGRADE_PRORATION_SCHEMA_VERSION,
  upgradeProrationUtf8ByteLength,
} from '../../../../../src/types/upgradeProrationBatch';
import {
  calculateUpgradeProrationBatch,
  type UpgradeProrationBatchMetrics,
} from '../batchPreviewService';
import {
  decodeUpgradeProrationBatchResponse,
  encodeUpgradeProrationBatch as encodeWebUpgradeProrationBatch,
  readUpgradeProrationBatchResults,
  UpgradeProrationClientError,
} from '../../../../../apps/web/components/upgrade_prorate';

function request(
  overrides: Partial<ProrationCalculationRequest> = {},
): ProrationCalculationRequest {
  return {
    subscriptionId: 'sub-1',
    currentPlanId: 'basic',
    currentPlanName: 'Basic',
    currentPrice: 19.99,
    currentCycle: BillingCycle.MONTHLY,
    newPlanId: 'pro',
    newPlanName: 'Pro',
    newPrice: 39.99,
    newCycle: BillingCycle.MONTHLY,
    cycleStartDate: '2026-09-01T00:00:00.000Z',
    cycleEndDate: '2026-10-01T00:00:00.000Z',
    effectiveDate: '2026-09-15T12:30:00.000Z',
    precision: 'hour',
    config: { includeTax: true, defaultTaxRate: 8.25, currency: 'USD' },
    ...overrides,
  };
}

function financialResult(result: ProrationCalculationResult): unknown {
  const { id: _id, createdAt: _createdAt, breakdown, ...rest } = result;
  return {
    ...rest,
    breakdown: breakdown.map(({ id: _breakdownId, ...item }) => item),
  };
}

function rejectedWithCode(action: () => unknown, code: UpgradeProrationBatchError['code']): void {
  try {
    action();
    throw new Error(`Expected ${code} to be thrown`);
  } catch (error) {
    expect(error).toBeInstanceOf(UpgradeProrationBatchError);
    expect((error as UpgradeProrationBatchError).code).toBe(code);
  }
}

describe('upgrade proration batch encoding', () => {
  it('round-trips heterogeneous requests without changing order, dates, prices, or optional fields', () => {
    const requests = [
      request({
        subscriptionId: undefined,
        config: undefined,
        effectiveDate: 1_789_468_200_000,
      }),
      request({
        subscriptionId: undefined,
        mode: 'downgrade',
        currentPrice: 0.1 + 0.2,
        newPrice: 8.5,
        newCycle: BillingCycle.ANNUAL,
        cycleStartDate: 1_788_220_800_000,
        cycleEndDate: 1_790_812_800_000,
        effectiveDate: undefined,
        precision: undefined,
        config: {},
      }),
    ];

    const encoded = encodeUpgradeProrationBatch(requests);
    const decoded = decodeUpgradeProrationBatch(encoded);

    expect(encoded).toBe(encodeUpgradeProrationBatch(requests));
    expect(JSON.parse(encoded)).toEqual({
      version: UPGRADE_PRORATION_SCHEMA_VERSION,
      rows: expect.any(Array),
    });
    expect(decoded).toEqual(requests);
    expect(Object.is(decoded[1]?.currentPrice, requests[1]?.currentPrice)).toBe(true);
    expect(decoded[0]).not.toHaveProperty('subscriptionId');
    expect(decoded[0]).not.toHaveProperty('config');
    expect(decoded[1]?.config).toEqual({});
  });

  it('uses the canonical request type field order in each tuple', () => {
    const row = JSON.parse(encodeUpgradeProrationBatch([request()])).rows[0] as unknown[];
    expect(row).toEqual([
      'sub-1',
      'basic',
      'Basic',
      19.99,
      BillingCycle.MONTHLY,
      'pro',
      'Pro',
      39.99,
      BillingCycle.MONTHLY,
      '2026-09-01T00:00:00.000Z',
      '2026-10-01T00:00:00.000Z',
      '2026-09-15T12:30:00.000Z',
      null,
      'hour',
      { includeTax: true, defaultTaxRate: 8.25, currency: 'USD' },
    ]);
  });

  it('treats null optional tuple sentinels as omitted request fields and rejects sparse client batches', () => {
    const row = JSON.parse(encodeUpgradeProrationBatch([request()])).rows[0] as unknown[];
    const decoded = decodeUpgradeProrationBatch(
      JSON.stringify({
        version: 1,
        rows: [row.map((value, index) => ([0, 11, 12, 13, 14].includes(index) ? null : value))],
      }),
    );

    expect(decoded[0]).not.toHaveProperty('subscriptionId');
    expect(decoded[0]).not.toHaveProperty('effectiveDate');
    expect(decoded[0]).not.toHaveProperty('mode');
    expect(decoded[0]).not.toHaveProperty('precision');
    expect(decoded[0]).not.toHaveProperty('config');

    const sparse = new Array<ProrationCalculationRequest>(1);
    rejectedWithCode(() => encodeUpgradeProrationBatch(sparse), 'INVALID_BATCH');
  });

  it('uses exact UTF-8 bytes for Unicode payload limits and interoperates across client and server', () => {
    const encodedByWeb = encodeWebUpgradeProrationBatch([
      request({ currentPlanName: 'Café 😀', newPlanName: '東京プラン' }),
    ]);

    expect(upgradeProrationUtf8ByteLength('Aé😀')).toBe(7);
    expect(upgradeProrationUtf8ByteLength(encodedByWeb)).toBe(Buffer.byteLength(encodedByWeb, 'utf8'));
    expect(decodeUpgradeProrationBatch(encodedByWeb)[0]?.currentPlanName).toBe('Café 😀');
    expect(calculateUpgradeProrationBatch(encodedByWeb)).toHaveLength(1);

    rejectedWithCode(
      () => decodeUpgradeProrationBatch('😀'.repeat(65_537)),
      'PAYLOAD_TOO_LARGE',
    );
    rejectedWithCode(
      () => calculateUpgradeProrationBatch('😀'.repeat(65_537)),
      'PAYLOAD_TOO_LARGE',
    );
  });

  it('allows the configured maximum and rejects empty or oversized batches', () => {
    const maxBatch = Array.from({ length: MAX_UPGRADE_PRORATION_BATCH_SIZE }, () => request());
    const encoded = encodeUpgradeProrationBatch(maxBatch);
    expect(decodeUpgradeProrationBatch(encoded)).toHaveLength(50);
    expect(calculateUpgradeProrationBatch(encoded)).toHaveLength(50);

    rejectedWithCode(() => encodeUpgradeProrationBatch([]), 'INVALID_BATCH');
    rejectedWithCode(
      () =>
        encodeUpgradeProrationBatch([
          ...maxBatch,
          request(),
        ]),
      'INVALID_BATCH',
    );
  });

  it('rejects malformed, unsupported, oversized, and structurally invalid frames', () => {
    rejectedWithCode(() => decodeUpgradeProrationBatch('{'), 'MALFORMED_JSON');
    rejectedWithCode(
      () => decodeUpgradeProrationBatch(' '.repeat(MAX_UPGRADE_PRORATION_REQUEST_BYTES + 1)),
      'PAYLOAD_TOO_LARGE',
    );
    rejectedWithCode(
      () =>
        decodeUpgradeProrationBatch(
          JSON.stringify({ version: 2, rows: [JSON.parse(encodeUpgradeProrationBatch([request()])).rows[0]] }),
        ),
      'UNSUPPORTED_VERSION',
    );
    rejectedWithCode(
      () => decodeUpgradeProrationBatch(JSON.stringify({ version: 1, rows: [[null]] })),
      'INVALID_ROW_WIDTH',
    );
    rejectedWithCode(
      () =>
        decodeUpgradeProrationBatch(
          JSON.stringify({
            version: 1,
            extra: true,
            rows: JSON.parse(encodeUpgradeProrationBatch([request()])).rows,
          }),
        ),
      'INVALID_ENVELOPE',
    );
  });

  it('rejects unknown fields, malformed nested configuration, invalid dates, and unsafe numbers', () => {
    const row = JSON.parse(encodeUpgradeProrationBatch([request()])).rows[0] as unknown[];
    const invalidRows = [
      row.map((value, index) => (index === 14 ? { ...request().config, unknown: true } : value)),
      row.map((value, index) => (index === 3 ? '19.99' : value)),
      row.map((value, index) => (index === 3 ? '__NON_FINITE__' : value)),
      row.map((value, index) => (index === 9 ? 'not-a-date' : value)),
    ];

    for (const invalidRow of invalidRows) {
      const body = JSON.stringify({ version: 1, rows: [invalidRow] }).replace(
        '"__NON_FINITE__"',
        '1e400',
      );
      expect(() => decodeUpgradeProrationBatch(body)).toThrow(UpgradeProrationBatchError);
    }

    const unknownRequest = { ...request(), unexpected: true };
    expect(() => encodeUpgradeProrationBatch([unknownRequest])).toThrow(UpgradeProrationBatchError);
    expect(() =>
      encodeUpgradeProrationBatch([
        request({ config: { includeTax: true, defaultTaxRate: 100.01 } }),
      ]),
    ).toThrow(UpgradeProrationBatchError);

    expect(() =>
      decodeUpgradeProrationBatch(
        JSON.stringify({
          version: 1,
          rows: [row.map((value, index) => (index === 4 ? 'unsupported-cycle' : value))],
        }),
      ),
    ).toThrow(UpgradeProrationBatchError);
    const unsupportedConfigs: NonNullable<ProrationCalculationRequest['config']>[] = [
      { policy: 'calendar_month' },
      { minProratedAmount: 0.5 },
      { refundGracePeriodDays: 3 },
      { allowCredits: true },
    ];
    for (const config of unsupportedConfigs) {
      rejectedWithCode(
        () => encodeUpgradeProrationBatch([request({ config })]),
        'INVALID_CONFIGURATION',
      );
      rejectedWithCode(
        () => encodeWebUpgradeProrationBatch([request({ config })]),
        'INVALID_CONFIGURATION',
      );
      const unsupportedConfigRow = row.map((value, index) => (index === 14 ? config : value));
      const unsupportedConfigPayload = JSON.stringify({
        version: UPGRADE_PRORATION_SCHEMA_VERSION,
        rows: [unsupportedConfigRow],
      });
      rejectedWithCode(
        () => decodeUpgradeProrationBatch(unsupportedConfigPayload),
        'INVALID_CONFIGURATION',
      );
      rejectedWithCode(
        () => calculateUpgradeProrationBatch(unsupportedConfigPayload),
        'INVALID_CONFIGURATION',
      );
    }
  });

  it('enforces explicit string and response bounds', () => {
    expect(() =>
      encodeUpgradeProrationBatch([request({ currentPlanName: 'x'.repeat(129) })]),
    ).toThrow(UpgradeProrationBatchError);
    expect(() =>
      encodeUpgradeProrationBatch([request({ currentPlanId: 'x'.repeat(129) })]),
    ).toThrow(UpgradeProrationBatchError);
    expect(() =>
      encodeUpgradeProrationBatch([request({ subscriptionId: 'x'.repeat(129) })]),
    ).toThrow(UpgradeProrationBatchError);
    expect(() =>
      encodeUpgradeProrationBatch([request({ cycleStartDate: 'x'.repeat(65) })]),
    ).toThrow(UpgradeProrationBatchError);
    expect(() =>
      encodeUpgradeProrationBatch([
        request({ config: { currency: 'x'.repeat(13) } }),
      ]),
    ).toThrow(UpgradeProrationBatchError);

    const rawRow = JSON.parse(encodeUpgradeProrationBatch([request()])).rows[0] as unknown[];
    rawRow[2] = 'x'.repeat(129);
    const invalidServerPayload = JSON.stringify({ version: 1, rows: [rawRow] });
    expect(() => decodeUpgradeProrationBatch(invalidServerPayload)).toThrow(
      UpgradeProrationBatchError,
    );
    rejectedWithCode(
      () => calculateUpgradeProrationBatch(invalidServerPayload),
      'INVALID_FIELD',
    );

    const result = calculateExactProration(request());
    result.explanationText = 'x'.repeat(MAX_UPGRADE_PRORATION_RESPONSE_BYTES + 1);
    expect(() => assertUpgradeProrationResponseSize([result])).toThrow(UpgradeProrationBatchError);
  });
});

describe('upgrade proration batch service', () => {
  it('matches canonical calculations and preserves input order for mixed cycles and tax settings', () => {
    const requests = [
      request({ newPlanId: 'first', newPlanName: 'First' }),
      request({
        currentPlanId: 'annual',
        currentPlanName: 'Annual',
        currentCycle: BillingCycle.ANNUAL,
        newPlanId: 'downgrade',
        newPlanName: 'Downgrade',
        currentPrice: 199.99,
        newPrice: 49.99,
        newCycle: BillingCycle.MONTHLY,
        mode: 'downgrade',
        config: { includeTax: false },
      }),
    ];
    const result = calculateUpgradeProrationBatch(encodeUpgradeProrationBatch(requests));

    expect(result.map((item) => item.newPlan.id)).toEqual(['first', 'downgrade']);
    expect(result.map(financialResult)).toEqual(
      requests.map((item) => financialResult(calculateExactProration(item))),
    );
  });

  it('rejects the entire batch if any item bypasses client-side validation', () => {
    const validRow = JSON.parse(encodeUpgradeProrationBatch([request()])).rows[0] as unknown[];
    const invalidRow = validRow.map((value, index) => (index === 3 ? -1 : value));
    const encoded = JSON.stringify({ version: 1, rows: [validRow, invalidRow] });

    rejectedWithCode(
      () => calculateUpgradeProrationBatch(encoded),
      'INVALID_FIELD',
    );
  });

  it('keeps extreme supported monetary outputs finite and JSON serializable', () => {
    const extreme = request({
      currentPrice: 0,
      newPrice: MAX_UPGRADE_PRORATION_AMOUNT,
      effectiveDate: '2026-09-01T00:00:00.000Z',
      config: { includeTax: true, defaultTaxRate: 100 },
    });
    const result = calculateUpgradeProrationBatch(encodeUpgradeProrationBatch([extreme]));

    expect(() => JSON.stringify(result)).not.toThrow();
    for (const item of result) {
      expect(Number.isFinite(item.totalAmountDue)).toBe(true);
      expect(Number.isFinite(item.netProratedAmount)).toBe(true);
      expect(Number.isFinite(item.taxAmount)).toBe(true);
      expect(Math.abs(item.totalAmountDue) * 100).toBeLessThanOrEqual(Number.MAX_SAFE_INTEGER);
    }
  });

  it('emits bounded metrics and sanitized validation logs', () => {
    const calls: { name: string; value?: number; tags?: Record<string, string> }[] = [];
    const metrics: UpgradeProrationBatchMetrics = {
      increment: jest.fn((name, value, tags) => calls.push({ name, value, tags })),
      timing: jest.fn((name, milliseconds, tags) => calls.push({ name, value: milliseconds, tags })),
    };
    const logger = { warn: jest.fn(), error: jest.fn() };

    calculateUpgradeProrationBatch(encodeUpgradeProrationBatch([request()]), { metrics, logger });
    expect(calls.some((call) => call.name.endsWith('.success_total'))).toBe(true);
    expect(calls.some((call) => call.name.endsWith('.duration_ms'))).toBe(true);

    const invalid = JSON.stringify({
      version: 1,
      rows: [[
        'sub-sensitive',
        'basic',
        'Basic',
        -1,
        BillingCycle.MONTHLY,
        'pro',
        'Pro',
        39.99,
        BillingCycle.MONTHLY,
        '2026-09-01T00:00:00.000Z',
        '2026-10-01T00:00:00.000Z',
        '2026-09-15T12:30:00.000Z',
        null,
        'hour',
        null,
      ]],
    });
    rejectedWithCode(() => calculateUpgradeProrationBatch(invalid, { metrics, logger }), 'INVALID_FIELD');
    expect(logger.warn).toHaveBeenCalled();
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('sub-sensitive');
    expect(calls.some((call) => call.name.endsWith('.rejected_total'))).toBe(true);
  });

  it('does not let observability hook failures change success or validation results', () => {
    const logger = {
      warn: jest.fn(),
      error: jest.fn(),
    };
    const metrics: UpgradeProrationBatchMetrics = {
      increment: jest.fn(() => {
        throw new Error('metrics unavailable');
      }),
      timing: jest.fn(() => {
        throw new Error('metrics unavailable');
      }),
    };

    expect(calculateUpgradeProrationBatch(encodeUpgradeProrationBatch([request()]), {
      metrics,
      logger,
    })).toHaveLength(1);
    expect(logger.warn).toHaveBeenCalledWith(
      'Upgrade proration observability hook failed',
      expect.objectContaining({ errorType: 'Error' }),
    );

    const invalid = JSON.stringify({
      version: 1,
      rows: [[null, 'basic', 'Basic', -1, BillingCycle.MONTHLY, 'pro', 'Pro', 39.99,
        BillingCycle.MONTHLY, '2026-09-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z',
        '2026-09-15T12:30:00.000Z', null, 'hour', null]],
    });
    rejectedWithCode(
      () => calculateUpgradeProrationBatch(invalid, { metrics, logger }),
      'INVALID_FIELD',
    );
  });
});

describe('web proration response decoder', () => {
  it('accepts standard success envelopes and exposes typed results', () => {
    const results = [calculateExactProration(request())];
    const decoded = decodeUpgradeProrationBatchResponse(JSON.stringify(ok(results, 'request-1')));

    expect(decoded.success).toBe(true);
    if (decoded.success) expect(decoded.data).toHaveLength(1);
    expect(readUpgradeProrationBatchResults(JSON.stringify(ok(results, 'request-1')))).toHaveLength(1);
  });

  it('surfaces standard API failures and rejects malformed response results', () => {
    const failure = fail('VALIDATION_ERROR', 'Invalid batch', 'request-1', {
      field: 'rows',
    });
    const response = JSON.stringify(failure);
    expect(() => readUpgradeProrationBatchResults(response)).toThrow('Invalid batch');
    expect(decodeUpgradeProrationBatchResponse(response)).toMatchObject({
      success: false,
      error: { code: 'VALIDATION_ERROR', details: { field: 'rows' } },
    });
    expect(() => decodeUpgradeProrationBatchResponse('{')).toThrow('not valid JSON');
    try {
      decodeUpgradeProrationBatchResponse(
        ' '.repeat(MAX_UPGRADE_PRORATION_RESPONSE_ENVELOPE_BYTES + 1),
      );
      throw new Error('Expected an oversized response to be rejected');
    } catch (error) {
      expect(error).toBeInstanceOf(UpgradeProrationClientError);
      expect((error as UpgradeProrationClientError).code).toBe('RESPONSE_TOO_LARGE');
    }

    const invalid = JSON.stringify({
      success: true,
      data: [{ id: 'bad', totalAmountDue: Number.NaN }],
      meta: { timestamp: new Date().toISOString(), requestId: 'request-1', apiVersion: 1 },
    });
    expect(() => decodeUpgradeProrationBatchResponse(invalid)).toThrow('invalid results');
  });
});
