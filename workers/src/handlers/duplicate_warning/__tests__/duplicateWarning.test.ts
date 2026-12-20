import {
  createDuplicateWarningContext,
  decodeDuplicateWarningBatch,
  detectDuplicateWarningsBatch,
  DuplicateWarningSchemaError,
  encodeDuplicateWarningBatch,
  handleDuplicateWarningBatch,
  type DuplicateWarning,
  type SubscriptionCandidate,
} from '../index';

const NOW = 1_700_000_000_000;

function makeCandidate(overrides: Partial<SubscriptionCandidate> = {}): SubscriptionCandidate {
  return {
    subscriptionId: 'sub-1',
    userId: 'user-1',
    merchant: 'Netflix.com',
    amountCents: 1599,
    currency: 'usd',
    billingCycle: 'monthly',
    ...overrides,
  };
}

describe('schema-aware duplicate warning encoding', () => {
  it('encodes batches smaller than raw JSON and round-trips cleanly', () => {
    const warnings: DuplicateWarning[] = Array.from({ length: 10 }, (_, idx) => ({
      userId: 'user-repeated-123',
      primarySubscriptionId: `sub-a-${idx}`,
      duplicateSubscriptionId: `sub-b-${idx}`,
      merchant: 'spotify',
      currency: 'USD',
      billingCycle: 'monthly',
      amountCents: 1099,
      confidence: 0.98,
      severity: 'high',
      reason: 'exact_merchant_amount',
      detectedAtMs: NOW,
    }));

    const encoded = encodeDuplicateWarningBatch(warnings);
    const rawBytes = Buffer.byteLength(JSON.stringify(warnings), 'utf8');
    const encodedBytes = Buffer.byteLength(JSON.stringify(encoded), 'utf8');

    expect(encoded.dictionaries.users).toEqual(['user-repeated-123']);
    expect(encoded.dictionaries.merchants).toEqual(['spotify']);
    expect(encodedBytes).toBeLessThan(rawBytes);

    const decoded = decodeDuplicateWarningBatch(encoded);
    expect(decoded).toEqual(warnings);
  });

  it('rejects schema hash mismatch and out-of-bounds dictionary indices', () => {
    const encoded = encodeDuplicateWarningBatch([
      {
        userId: 'user-1',
        primarySubscriptionId: 'sub-1',
        duplicateSubscriptionId: 'sub-2',
        merchant: 'netflix',
        currency: 'USD',
        billingCycle: 'monthly',
        amountCents: 1599,
        confidence: 0.98,
        severity: 'high',
        reason: 'exact_merchant_amount',
        detectedAtMs: NOW,
      },
    ]);

    expect(() =>
      decodeDuplicateWarningBatch({ ...encoded, schemaHash: '0'.repeat(64) })
    ).toThrow(DuplicateWarningSchemaError);

    expect(() =>
      decodeDuplicateWarningBatch({
        ...encoded,
        rows: [[99, 'sub-1', 'sub-2', 0, 0, 0, 1599, 9800, 2, 0, NOW]],
      })
    ).toThrow(DuplicateWarningSchemaError);
  });
});

describe('detectDuplicateWarningsBatch and worker handler', () => {
  it('detects grouped duplicates in O(N) without cross-currency false positives', () => {
    const result = detectDuplicateWarningsBatch(
      [
        makeCandidate({ subscriptionId: 'sub-2', merchant: 'Netflix', amountCents: 1599 }),
        makeCandidate({ subscriptionId: 'sub-1', merchant: 'netflix.com', amountCents: 1599 }),
        makeCandidate({
          subscriptionId: 'sub-3',
          merchant: 'Netflix',
          currency: 'EUR',
          amountCents: 1599,
        }),
        makeCandidate({ subscriptionId: 'sub-4', merchant: 'Hulu', amountCents: 999 }),
      ],
      { nowMs: NOW }
    );

    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatchObject({
      userId: 'user-1',
      primarySubscriptionId: 'sub-1',
      duplicateSubscriptionId: 'sub-2',
      merchant: 'netflix',
      currency: 'USD',
      severity: 'high',
    });
    expect(result.stats.groupCount).toBe(3);
  });

  it('processes pre-encoded batches, deduplicates warnings, and emits observability', async () => {
    const detected = detectDuplicateWarningsBatch(
      [makeCandidate({ subscriptionId: 'sub-1' }), makeCandidate({ subscriptionId: 'sub-2' })],
      { nowMs: NOW }
    );

    const context = createDuplicateWarningContext();
    const logs: string[] = [];
    const spans: string[] = [];

    const first = await handleDuplicateWarningBatch(
      { jobId: 'job-1', encodedBatch: detected.encoded },
      {
        context,
        logger: {
          info: (msg) => logs.push(msg),
          warn: (msg) => logs.push(msg),
          error: (msg) => logs.push(msg),
        },
        tracer: {
          startSpan: (name) => {
            spans.push(name);
            return { end: () => undefined };
          },
        },
      }
    );

    const second = await handleDuplicateWarningBatch(
      { jobId: 'job-2', encodedBatch: detected.encoded },
      { context }
    );

    expect(first.emitted).toBe(1);
    expect(first.deduplicated).toBe(0);
    expect(second.emitted).toBe(0);
    expect(second.deduplicated).toBe(1);
    expect(context.warningsEmitted).toHaveLength(1);
    expect(logs).toContain('duplicate_warning.worker.batch_processed');
    expect(spans).toEqual(['duplicate_warning.worker.batch']);
  });

  it('isolates sink failures when continueOnSinkError is true and logs schema errors', async () => {
    const warnings: DuplicateWarning[] = [
      {
        userId: 'user-1',
        primarySubscriptionId: 'sub-1',
        duplicateSubscriptionId: 'sub-2',
        merchant: 'netflix',
        currency: 'USD',
        billingCycle: 'monthly',
        amountCents: 1599,
        confidence: 0.98,
        severity: 'high',
        reason: 'exact_merchant_amount',
        detectedAtMs: NOW,
      },
      {
        userId: 'user-2',
        primarySubscriptionId: 'sub-3',
        duplicateSubscriptionId: 'sub-4',
        merchant: 'spotify',
        currency: 'USD',
        billingCycle: 'monthly',
        amountCents: 1099,
        confidence: 0.98,
        severity: 'high',
        reason: 'exact_merchant_amount',
        detectedAtMs: NOW,
      },
    ];

    const encodedBatch = encodeDuplicateWarningBatch(warnings);
    const context = createDuplicateWarningContext();

    const result = await handleDuplicateWarningBatch(
      { jobId: 'job-sink', encodedBatch },
      {
        context,
        continueOnSinkError: true,
        emitWarning: async (warning) => {
          if (warning.userId === 'user-1') {
            throw new Error('notification queue timeout');
          }
        },
      }
    );

    expect(result.failed).toBe(1);
    expect(result.emitted).toBe(1);
    expect(context.failedWarningKeys).toEqual(['user-1::sub-1::sub-2']);

    await expect(
      handleDuplicateWarningBatch({
        jobId: 'job-bad-schema',
        encodedBatch: { ...encodedBatch, schemaHash: 'bad-hash' },
      })
    ).rejects.toThrow(DuplicateWarningSchemaError);
  });
});
