import {
  DEFAULT_SUBSCRIPTION_WARNING_SCHEMA,
  DuplicateWarningError,
  DuplicateWarningErrorCode,
  computeRecordFingerprint,
  decodeBatchWithSchema,
  encodeBatchWithSchema,
  evaluateDuplicateWarningBatch,
  validateSchema,
  type DuplicateWarningSchema,
} from '../duplicate_warning';

function makeSub(overrides: Record<string, unknown> = {}) {
  return {
    subscriptionId: 'sub-1',
    userId: 'user-1',
    merchant: 'Netflix',
    amountCents: 1599,
    currency: 'usd',
    billingCycle: 'monthly',
    ...overrides,
  };
}

describe('ml-service duplicate_warning schema-aware encoding', () => {
  it('validates schemas and rejects malformed definitions', () => {
    expect(() => validateSchema(DEFAULT_SUBSCRIPTION_WARNING_SCHEMA)).not.toThrow();

    expect(() =>
      validateSchema({
        id: '',
        version: 1,
        idField: 'id',
        fields: [{ name: 'id', type: 'string', key: true }],
      })
    ).toThrow(DuplicateWarningError);

    expect(() =>
      validateSchema({
        id: 'bad-no-key',
        version: 1,
        idField: 'id',
        fields: [{ name: 'id', type: 'string', key: false }],
      })
    ).toThrow(/key: true/);

    expect(() =>
      validateSchema({
        id: 'bad-enum',
        version: 1,
        idField: 'id',
        fields: [{ name: 'id', type: 'enum', key: true, values: [] }],
      })
    ).toThrow(/non-empty values/);

    expect(() =>
      validateSchema({
        id: 'dup-field',
        version: 1,
        idField: 'id',
        fields: [
          { name: 'id', type: 'string', key: true },
          { name: 'id', type: 'string', key: false },
        ],
      })
    ).toThrow(/Duplicate field name/);
  });

  it('encodes and decodes a batch with dictionary interning and byte savings', () => {
    const records = Array.from({ length: 20 }, (_, i) =>
      makeSub({
        subscriptionId: `sub-${i}`,
        userId: `user-${i % 3}`,
        merchant: i % 2 === 0 ? '  Netflix ' : 'Spotify',
        amountCents: i % 2 === 0 ? 1599 : 999,
        currency: 'usd',
        billingCycle: 'MONTHLY',
      })
    );

    const encoded = encodeBatchWithSchema(records);
    expect(encoded.schemaId).toBe(DEFAULT_SUBSCRIPTION_WARNING_SCHEMA.id);
    expect(encoded.rows).toHaveLength(20);
    expect(encoded.stats.dictionaryEntries).toBeLessThan(records.length * 4);
    expect(encoded.stats.encodedBytes).toBeLessThan(encoded.stats.rawBytes);
    expect(encoded.stats.bytesSaved).toBeGreaterThan(0);

    const decoded = decodeBatchWithSchema(encoded);
    expect(decoded).toHaveLength(20);
    expect(decoded[0]).toEqual({
      subscriptionId: 'sub-0',
      userId: 'user-0',
      merchant: 'netflix',
      amountCents: 1599,
      currency: 'USD',
      billingCycle: 'monthly',
    });
  });

  it('rejects schema mismatch and malformed encoded batches on decode', () => {
    const encoded = encodeBatchWithSchema([makeSub()]);
    const otherSchema: DuplicateWarningSchema = {
      ...DEFAULT_SUBSCRIPTION_WARNING_SCHEMA,
      version: 2,
    };

    try {
      decodeBatchWithSchema(encoded, otherSchema);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(DuplicateWarningError);
      expect((err as DuplicateWarningError).code).toBe(DuplicateWarningErrorCode.SCHEMA_MISMATCH);
    }

    expect(() =>
      decodeBatchWithSchema({
        ...encoded,
        rows: [[0, 999, 1599, 0, 0, 'abc']],
      })
    ).toThrow(/Dictionary index 999 out of bounds/);
  });

  it('enforces maxBatchSize and rejects invalid records', () => {
    expect(() =>
      encodeBatchWithSchema([makeSub(), makeSub({ subscriptionId: 'sub-2' })], undefined, {
        maxBatchSize: 1,
      })
    ).toThrow(/exceeds maxBatchSize/);

    expect(() =>
      encodeBatchWithSchema([makeSub({ billingCycle: 'daily' })])
    ).toThrow(/invalid enum value/);

    expect(() => encodeBatchWithSchema([makeSub({ amountCents: '1599' })])).toThrow(
      /must be a finite number/
    );
  });

  it('detects intra-batch and existing duplicates using normalized fingerprints', () => {
    let clock = 1000;
    const events: unknown[] = [];
    const metricsSnapshots: unknown[] = [];

    const existing = [
      makeSub({
        subscriptionId: 'sub-existing',
        userId: 'user-1',
        merchant: 'Hulu',
        amountCents: 799,
      }),
    ];

    const batch = [
      makeSub({ subscriptionId: 'sub-1', merchant: 'Netflix' }),
      // Same user, merchant (different case/whitespace), amount, currency, cycle
      makeSub({ subscriptionId: 'sub-2', merchant: '  netflix ', currency: 'USD' }),
      // Matches existing record
      makeSub({ subscriptionId: 'sub-3', merchant: 'hulu', amountCents: 799 }),
      // Distinct amount -> not a duplicate
      makeSub({ subscriptionId: 'sub-4', merchant: 'Netflix', amountCents: 2299 }),
    ];

    const result = evaluateDuplicateWarningBatch(batch, {
      existingRecords: existing,
      now: () => {
        clock += 5;
        return clock;
      },
      onEvent: (ev) => events.push(ev),
      onMetrics: (m) => metricsSnapshots.push(m),
    });

    expect(result.warnings).toHaveLength(2);
    expect(result.warnings[0]).toMatchObject({
      recordId: 'sub-2',
      duplicateOfId: 'sub-1',
      source: 'batch',
      severity: 'medium',
      occurrences: 2,
    });
    expect(result.warnings[1]).toMatchObject({
      recordId: 'sub-3',
      duplicateOfId: 'sub-existing',
      source: 'existing',
      severity: 'high',
    });
    expect(result.uniqueCount).toBe(3);
    expect(result.duplicateCount).toBe(2);
    expect(result.metrics.durationMs).toBe(5);
    expect(events).toHaveLength(1);
    expect(metricsSnapshots).toHaveLength(1);
  });

  it('produces identical fingerprints for equivalent unnormalized records', () => {
    const fp1 = computeRecordFingerprint(makeSub({ merchant: 'Spotify', currency: 'eur' }));
    const fp2 = computeRecordFingerprint(
      makeSub({ subscriptionId: 'sub-999', merchant: '  SPOTIFY ', currency: ' EUR ' })
    );
    expect(fp1).toBe(fp2);
  });
});
