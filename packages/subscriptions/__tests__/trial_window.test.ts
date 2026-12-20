import {
  TrialWindowError,
  deriveTrialWindow,
  emptyTrialWindowRecord,
  type TrialWindowInput,
  type TrialWindowRecord,
  type TrialWindowSource,
} from '../../categorization/trial_window';
import { createTrialWindowAdapter } from '../trial_window';

const subscriptionId = 'sub-1';
const userId = 'user-1';

function source(initial?: TrialWindowRecord): TrialWindowSource & {
  records: TrialWindowRecord[];
} {
  let current = initial;
  const records: TrialWindowRecord[] = [];
  return {
    name: 'test',
    records,
    async load() {
      return current;
    },
    async commit(record) {
      current = record;
      records.push(record);
      return record;
    },
  };
}

function input(
  event: TrialWindowInput['event'],
  occurredAt: string,
  endsAt?: string,
): TrialWindowInput {
  return { subscriptionId, userId, event, occurredAt, endsAt };
}

describe('trial window categorisation', () => {
  it('derives legal transitions through eligible, active, grace, recovered', () => {
    const start = '2026-12-01T00:00:00.000Z';
    const end = '2026-12-31T00:00:00.000Z';
    let record: TrialWindowRecord | undefined;
    for (const step of [
      input('ELIGIBILITY_FOUND', start),
      input('ACTIVATED', start, end),
      input('RENEWAL_FAILED', '2026-12-10T00:00:00.000Z'),
      input('RECOVERED', '2026-12-11T00:00:00.000Z', end),
      input('CONVERTED', '2026-12-12T00:00:00.000Z'),
    ]) {
      const decision = deriveTrialWindow(record, step);
      expect(decision.applied).toBe(true);
      record = decision.record;
    }
    expect(record?.state).toBe('converted');
  });

  it('rejects illegal transitions without throwing', () => {
    const base = emptyTrialWindowRecord({ subscriptionId, userId }, '2026-12-01T00:00:00.000Z');
    const decision = deriveTrialWindow(base, input('CONVERTED', '2026-12-02T00:00:00.000Z'));
    expect(decision.applied).toBe(false);
    expect(decision.record.state).toBe('none');
  });

  it('requires endsAt for activation', () => {
    const base = emptyTrialWindowRecord({ subscriptionId, userId }, '2026-12-01T00:00:00.000Z');
    expect(() =>
      deriveTrialWindow(base, input('ACTIVATED', '2026-12-02T00:00:00.000Z')),
    ).toThrow(TrialWindowError);
  });

  it('rejects records with an unsupported schema version', () => {
    const record = {
      ...emptyTrialWindowRecord({ subscriptionId, userId }, '2026-12-01T00:00:00.000Z'),
      schemaVersion: 9,
    } as TrialWindowRecord;
    expect(() => deriveTrialWindow(record, input('ELIGIBILITY_FOUND', '2026-12-02T00:00:00.000Z'))).toThrow(
      expect.objectContaining({ code: 'UNSUPPORTED_SCHEMA' }),
    );
  });
});

describe('trial window adapter', () => {
  it('commits a valid sequence and emits observability hooks', async () => {
    const src = source();
    const observability = {
      log: jest.fn(),
      metric: jest.fn(),
      trace: jest.fn(),
    };
    const adapter = createTrialWindowAdapter({ source: src, observability });
    const first = await adapter.apply(input('ELIGIBILITY_FOUND', '2026-12-01T00:00:00.000Z'));
    expect(first.applied).toBe(true);
    const second = await adapter.apply(
      input('ACTIVATED', '2026-12-02T00:00:00.000Z', '2026-12-31T00:00:00.000Z'),
    );
    expect(second.record.state).toBe('active');
    expect(src.records).toHaveLength(2);
    expect(observability.metric).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'trial_window.transitions' }),
    );
    expect(observability.trace).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'trial_window.commit', status: 'ok' }),
    );
  });

  it('does not commit illegal transitions', async () => {
    const src = source();
    const adapter = createTrialWindowAdapter({ source: src });
    const result = await adapter.apply(input('CONVERTED', '2026-12-01T00:00:00.000Z'));
    expect(result.applied).toBe(false);
    expect(src.records).toHaveLength(0);
  });

  it('rejects stale events when chronology is enforced', async () => {
    const active = deriveTrialWindow(
      undefined,
      input('ELIGIBILITY_FOUND', '2026-12-10T00:00:00.000Z'),
    ).record;
    const src = source(active);
    const adapter = createTrialWindowAdapter({ source: src });
    const result = await adapter.apply(input('ACTIVATED', '2026-12-01T00:00:00.000Z'));
    expect(result.applied).toBe(false);
    expect(src.records).toHaveLength(0);
  });

  it('surfaces source failures as retryable errors', async () => {
    const failing: TrialWindowSource = {
      name: 'broken',
      async load() {
        throw new Error('db down');
      },
      async commit(record) {
        return record;
      },
    };
    await expect(
      createTrialWindowAdapter({ source: failing }).apply(
        input('ELIGIBILITY_FOUND', '2026-12-01T00:00:00.000Z'),
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'SOURCE_FAILED', retryable: true }));
  });

  it('isolates failures inside a batch', async () => {
    let calls = 0;
    const flaky: TrialWindowSource = {
      name: 'flaky',
      async load() {
        calls += 1;
        if (calls === 2) throw new Error('transient');
        return undefined;
      },
      async commit(record) {
        return record;
      },
    };
    const batch = await createTrialWindowAdapter({ source: flaky }).applyAll([
      input('ELIGIBILITY_FOUND', '2026-12-01T00:00:00.000Z'),
      input('ELIGIBILITY_FOUND', '2026-12-02T00:00:00.000Z'),
    ]);
    expect(batch.results).toHaveLength(1);
    expect(batch.failed).toHaveLength(1);
    expect(batch.failed[0].error.code).toBe('SOURCE_FAILED');
  });
});
