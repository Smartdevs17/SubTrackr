import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  computeHouseholdBundleChecksum,
  createPersistedHouseholdBundle,
  HouseholdBundlePersistenceError,
  HouseholdBundleRepository,
  MemoryHouseholdBundleStore,
  normalizeHouseholdBundle,
  verifyPersistedHouseholdBundle,
  type HouseholdBundleStore,
  type PersistedHouseholdBundle,
} from '../household_bundle';
import { HouseholdBundleValidationError } from '../../subscriptions/household_bundle';
import {
  FileHouseholdBundleStore,
  main,
  parseArgs,
  type HouseholdBundleCliIo,
} from '../../../scripts/household_bundle/index';

const PERSISTED_AT = '2026-12-21T10:00:00.000Z';

function bundleInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    householdId: 'household-1',
    ownerId: 'user-1',
    members: [
      {
        id: 'user-2',
        email: 'Member@Example.com',
        role: 'member',
        subscriptions: ['sub-z', 'sub-a', 'sub-a'],
      },
      {
        id: 'user-1',
        email: 'Owner@Example.com',
        role: 'owner',
        subscriptions: ['sub-b'],
      },
    ],
    currency: 'USD',
    metadata: { zeta: 'last', alpha: 'first' },
    ...overrides,
  };
}

function persisted(overrides: { revision?: number; persistedAt?: string } = {}) {
  return createPersistedHouseholdBundle(normalizeHouseholdBundle(bundleInput()), {
    revision: overrides.revision ?? 1,
    persistedAt: overrides.persistedAt ?? PERSISTED_AT,
  });
}

function expectPersistenceError(run: () => unknown, code: string): HouseholdBundlePersistenceError {
  let thrown: unknown;
  try {
    run();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(HouseholdBundlePersistenceError);
  expect((thrown as HouseholdBundlePersistenceError).code).toBe(code);
  return thrown as HouseholdBundlePersistenceError;
}

async function expectRejectionCode(promise: Promise<unknown>, code: string): Promise<void> {
  let thrown: unknown;
  try {
    await promise;
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(HouseholdBundlePersistenceError);
  expect((thrown as HouseholdBundlePersistenceError).code).toBe(code);
}

describe('household bundle normalisation', () => {
  it('returns the canonical bundle: sorted members, metadata, emails and subscriptions', () => {
    const bundle = normalizeHouseholdBundle(bundleInput());

    expect(bundle.householdId).toBe('household-1');
    expect(bundle.currency).toBe('USD');
    expect(bundle.members.map((member) => member.id)).toEqual(['user-1', 'user-2']);
    expect(bundle.members[0]).toEqual({
      id: 'user-1',
      email: 'owner@example.com',
      role: 'owner',
      subscriptions: ['sub-b'],
    });
    expect(bundle.members[1].subscriptions).toEqual(['sub-a', 'sub-z']);
    expect(Object.keys(bundle.metadata ?? {})).toEqual(['alpha', 'zeta']);
    expect(Object.isFrozen(bundle)).toBe(true);
    expect(Object.isFrozen(bundle.members[0])).toBe(true);
  });

  it('rejects invalid bundles with HouseholdBundleValidationError', () => {
    const invalid = [
      null,
      bundleInput({ householdId: '' }),
      bundleInput({ ownerId: 'user-2' }),
      bundleInput({ currency: 'usd' }),
      bundleInput({ metadata: { alpha: 5 } }),
      bundleInput({ metadata: [] }),
    ];
    for (const candidate of invalid) {
      expect(() => normalizeHouseholdBundle(candidate)).toThrow(HouseholdBundleValidationError);
    }
    try {
      normalizeHouseholdBundle(bundleInput({ metadata: { alpha: 5 } }));
    } catch (error) {
      expect((error as HouseholdBundleValidationError).issues).toEqual([
        expect.objectContaining({ field: 'metadata.alpha' }),
      ]);
    }
  });

  it('honours validation ceilings', () => {
    expect(() => normalizeHouseholdBundle(bundleInput(), { maxMembers: 1 })).toThrow(
      HouseholdBundleValidationError
    );
  });
});

describe('persisted household bundle integrity', () => {
  it('seals a deterministic record with revision, timestamp and checksum', () => {
    const record = persisted();
    expect(record).toMatchObject({
      recordVersion: 1,
      householdId: 'household-1',
      ownerId: 'user-1',
      revision: 1,
      persistedAt: PERSISTED_AT,
    });
    expect(record.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.isFrozen(record)).toBe(true);
    expect(persisted().checksum).toBe(record.checksum);

    const { checksum: _checksum, ...unsealed } = record;
    expect(computeHouseholdBundleChecksum(unsealed)).toBe(record.checksum);
    expect(persisted({ revision: 2 }).checksum).not.toBe(record.checksum);
    expect(persisted({ persistedAt: '2026-12-22T10:00:00.000Z' }).checksum).not.toBe(
      record.checksum
    );
  });

  it('verifies and normalises a stored record', () => {
    const record = persisted();
    const raw = JSON.parse(JSON.stringify(record)) as PersistedHouseholdBundle & {
      members: Array<Record<string, unknown>>;
    };
    // Reordering stored members is normalised back to the canonical order.
    raw.members.reverse();
    expect(verifyPersistedHouseholdBundle(raw)).toEqual(record);
  });

  it('detects tampering and unsupported record versions', () => {
    const record = persisted() as unknown as Record<string, unknown>;
    expectPersistenceError(
      () =>
        verifyPersistedHouseholdBundle({
          ...record,
          members: [
            {
              id: 'user-1',
              email: 'owner@example.com',
              role: 'owner',
              subscriptions: ['sub-b', 'sub-tampered'],
            },
            {
              id: 'user-2',
              email: 'member@example.com',
              role: 'member',
              subscriptions: ['sub-a', 'sub-z'],
            },
          ],
        }),
      'CHECKSUM_MISMATCH'
    );
    expectPersistenceError(
      () =>
        verifyPersistedHouseholdBundle({
          ...record,
          metadata: { alpha: 'tampered', zeta: 'last' },
        }),
      'CHECKSUM_MISMATCH'
    );
    expectPersistenceError(
      () => verifyPersistedHouseholdBundle({ ...record, revision: 2 }),
      'CHECKSUM_MISMATCH'
    );
    expectPersistenceError(
      () => verifyPersistedHouseholdBundle({ ...record, persistedAt: '2026-12-22T10:00:00.000Z' }),
      'CHECKSUM_MISMATCH'
    );
    expectPersistenceError(
      () => verifyPersistedHouseholdBundle({ ...record, checksum: '0'.repeat(64) }),
      'CHECKSUM_MISMATCH'
    );
    expectPersistenceError(
      () => verifyPersistedHouseholdBundle({ ...record, recordVersion: 2 }),
      'UNSUPPORTED_RECORD_VERSION'
    );
  });

  it('rejects malformed stored records and records violating ceilings', () => {
    const record = persisted() as unknown as Record<string, unknown>;
    const malformed: unknown[] = [
      null,
      [],
      { ...record, recordVersion: undefined },
      { ...record, revision: 0 },
      { ...record, revision: 1.5 },
      { ...record, persistedAt: 'yesterday' },
      { ...record, checksum: 'abc' },
      { ...record, members: 'none' },
      { ...record, ownerId: '' },
    ];
    for (const raw of malformed) {
      expectPersistenceError(() => verifyPersistedHouseholdBundle(raw), 'CORRUPT_RECORD');
    }
    expectPersistenceError(
      () => verifyPersistedHouseholdBundle(record, { maxMembers: 1 }),
      'CORRUPT_RECORD'
    );
  });

  it('validates seal inputs', () => {
    const bundle = normalizeHouseholdBundle(bundleInput());
    expectPersistenceError(
      () => createPersistedHouseholdBundle(bundle, { revision: 0, persistedAt: PERSISTED_AT }),
      'CORRUPT_RECORD'
    );
    expectPersistenceError(
      () => createPersistedHouseholdBundle(bundle, { revision: 1, persistedAt: 'yesterday' }),
      'CORRUPT_RECORD'
    );
    expect(
      createPersistedHouseholdBundle(bundle, { revision: 1, persistedAt: Date.parse(PERSISTED_AT) })
        .persistedAt
    ).toBe(PERSISTED_AT);
  });
});

describe('HouseholdBundleRepository persistence boundary', () => {
  it('saves, increments revisions and loads through the store with observability', async () => {
    const store = new MemoryHouseholdBundleStore();
    const log = jest.fn();
    const metric = jest.fn();
    const trace = jest.fn();
    let nowMs = Date.parse(PERSISTED_AT);
    const repository = new HouseholdBundleRepository({
      store,
      observability: { log, metric, trace },
      now: () => new Date(nowMs),
    });

    await expect(repository.load('household-1')).resolves.toEqual({ status: 'missing' });

    const first = await repository.save(bundleInput());
    expect(first.created).toBe(true);
    expect(first.revision).toBe(1);
    expect(first.record.persistedAt).toBe(PERSISTED_AT);

    const loaded = await repository.load('household-1');
    expect(loaded).toEqual({ status: 'found', record: first.record });

    nowMs += 60_000;
    const second = await repository.save(
      bundleInput({ metadata: { beta: 'added', alpha: 'first' } }),
      { expectedRevision: 1 }
    );
    expect(second.created).toBe(false);
    expect(second.revision).toBe(2);
    expect(second.record.persistedAt).toBe('2026-12-21T10:01:00.000Z');
    expect(second.record.metadata).toEqual({ alpha: 'first', beta: 'added' });
    expect(second.record.checksum).not.toBe(first.record.checksum);

    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'info', event: 'household_bundle.saved' })
    );
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'info', event: 'household_bundle.loaded' })
    );
    expect(metric).toHaveBeenCalledWith({
      name: 'household_bundle.save',
      value: 1,
      tags: { status: 'created' },
    });
    expect(metric).toHaveBeenCalledWith({
      name: 'household_bundle.load',
      value: 1,
      tags: { status: 'found' },
    });
    expect(trace).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'household_bundle.save', status: 'ok' })
    );
  });

  it('enforces optimistic concurrency with expectedRevision', async () => {
    const store = new MemoryHouseholdBundleStore();
    const metric = jest.fn();
    const log = jest.fn();
    const repository = new HouseholdBundleRepository({
      store,
      observability: { log, metric },
      now: () => new Date(PERSISTED_AT),
    });

    await repository.save(bundleInput(), { expectedRevision: 0 });
    const conflict = await repository
      .save(bundleInput(), { expectedRevision: 0 })
      .catch((error: unknown) => error);
    expect(conflict).toBeInstanceOf(HouseholdBundlePersistenceError);
    expect((conflict as HouseholdBundlePersistenceError).code).toBe('REVISION_CONFLICT');
    expect((conflict as HouseholdBundlePersistenceError).details).toEqual({
      expectedRevision: 0,
      currentRevision: 1,
    });
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        event: 'household_bundle.save_failed',
        details: expect.objectContaining({ reason: 'revision_conflict' }),
      })
    );
    expect(metric).toHaveBeenCalledWith({
      name: 'household_bundle.save',
      value: 1,
      tags: { status: 'revision_conflict' },
    });

    await repository.save(bundleInput(), { expectedRevision: 1 });
    await expectRejectionCode(
      repository.save(bundleInput(), { expectedRevision: 1 }),
      'REVISION_CONFLICT'
    );
    await expectRejectionCode(
      repository.save(bundleInput(), { expectedRevision: -1 }),
      'REVISION_CONFLICT'
    );
    // Omitting expectedRevision still increments from the stored revision.
    await expect(repository.save(bundleInput())).resolves.toMatchObject({ revision: 3 });
  });

  it('rejects invalid bundles before touching the store', async () => {
    const save = jest.fn();
    const store: HouseholdBundleStore = { load: jest.fn(async () => null), save };
    const repository = new HouseholdBundleRepository({ store });
    await expect(repository.save(bundleInput({ ownerId: 'nobody' }))).rejects.toThrow(
      HouseholdBundleValidationError
    );
    expect(save).not.toHaveBeenCalled();
  });

  it('surfaces corrupt stored records without leaking them', async () => {
    const record = persisted() as unknown as Record<string, unknown>;
    const load = jest.fn(async () => record);
    const store: HouseholdBundleStore = { load, save: jest.fn(async () => undefined) };
    const log = jest.fn();
    const metric = jest.fn();
    const trace = jest.fn();
    const repository = new HouseholdBundleRepository({
      store,
      observability: { log, metric, trace },
    });
    load.mockResolvedValue({ ...record, metadata: { alpha: 'tampered', zeta: 'last' } });

    const result = await repository.load('household-1');
    expect(result.status).toBe('unavailable');
    if (result.status === 'unavailable') expect(result.reason).toBe('checksum_mismatch');
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'warn', event: 'household_bundle.load_failed' })
    );
    expect(metric).toHaveBeenCalledWith({
      name: 'household_bundle.load',
      value: 1,
      tags: { status: 'unavailable' },
    });
    expect(trace).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'household_bundle.load', status: 'error' })
    );

    // A save must not silently overwrite a corrupt record.
    await expectRejectionCode(repository.save(bundleInput()), 'CHECKSUM_MISMATCH');
  });

  it('maps stored-record failure modes to typed load results', async () => {
    const record = persisted() as unknown as Record<string, unknown>;
    const cases: Array<{ stored: unknown; reason: string }> = [
      { stored: { ...record, recordVersion: 9 }, reason: 'unsupported_version' },
      { stored: { ...record, members: 'nope' }, reason: 'corrupt_record' },
    ];
    for (const { stored, reason } of cases) {
      const repository = new HouseholdBundleRepository({
        store: { load: async () => stored, save: async () => undefined },
      });
      const result = await repository.load('household-1');
      expect(result.status).toBe('unavailable');
      if (result.status === 'unavailable') expect(result.reason).toBe(reason);
    }

    // A valid record stored under the wrong household id is also corrupt.
    const otherRecord = createPersistedHouseholdBundle(
      normalizeHouseholdBundle(bundleInput({ householdId: 'household-2' })),
      { revision: 1, persistedAt: PERSISTED_AT }
    );
    const mismatched = new HouseholdBundleRepository({
      store: { load: async () => otherRecord, save: async () => undefined },
    });
    const mismatchResult = await mismatched.load('household-1');
    expect(mismatchResult).toMatchObject({ status: 'unavailable', reason: 'corrupt_record' });
  });

  it('reports store failures for load and save without leaking raw errors', async () => {
    const loadFailure: HouseholdBundleStore = {
      load: async () => {
        throw new Error('database offline');
      },
      save: async () => undefined,
    };
    const repository = new HouseholdBundleRepository({
      store: loadFailure,
      observability: { log: jest.fn(), metric: jest.fn() },
    });
    await expect(repository.load('household-1')).resolves.toEqual({
      status: 'unavailable',
      reason: 'store_failed',
      message: 'database offline',
    });
    await expectRejectionCode(repository.save(bundleInput()), 'STORE_FAILED');

    const saveFailure: HouseholdBundleStore = {
      load: async () => null,
      save: async () => {
        throw new Error('disk full');
      },
    };
    const log = jest.fn();
    const metric = jest.fn();
    const trace = jest.fn();
    const failingSave = new HouseholdBundleRepository({
      store: saveFailure,
      observability: { log, metric, trace },
    });
    const error = await failingSave.save(bundleInput()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HouseholdBundlePersistenceError);
    expect((error as HouseholdBundlePersistenceError).code).toBe('STORE_FAILED');
    expect((error as Error).message).toContain('disk full');
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'error', event: 'household_bundle.save_failed' })
    );
    expect(metric).toHaveBeenCalledWith({
      name: 'household_bundle.save',
      value: 1,
      tags: { status: 'store_failed' },
    });
    expect(trace).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'household_bundle.save', status: 'error' })
    );
  });

  it('validates constructor and household id arguments', async () => {
    expect(
      () => new HouseholdBundleRepository(undefined as unknown as { store: HouseholdBundleStore })
    ).toThrow(HouseholdBundlePersistenceError);
    const repository = new HouseholdBundleRepository({ store: new MemoryHouseholdBundleStore() });
    await expectRejectionCode(repository.load('  '), 'INVALID_HOUSEHOLD_ID');
  });
});

describe('household bundle CLI', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'household-bundle-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function captureIo(stdin = ''): {
    io: HouseholdBundleCliIo;
    stdout: string[];
    stderr: string[];
  } {
    const stdout: string[] = [];
    const stderr: string[] = [];
    return {
      stdout,
      stderr,
      io: {
        stdout: (text) => stdout.push(text),
        stderr: (text) => stderr.push(text),
        readStdin: async () => stdin,
      },
    };
  }

  it('parses arguments and rejects invalid flags and values', () => {
    expect(parseArgs([])).toEqual({ command: 'normalize', json: false, help: false });
    expect(
      parseArgs([
        'save',
        '--input=bundle.json',
        '--state',
        'state.json',
        '--expected-revision',
        '0',
        '--now',
        PERSISTED_AT,
        '--json',
      ])
    ).toEqual({
      command: 'save',
      input: 'bundle.json',
      state: 'state.json',
      expectedRevision: 0,
      now: PERSISTED_AT,
      json: true,
      help: false,
    });
    expect(parseArgs(['load', '--household', ' household-1 ']).household).toBe('household-1');
    expect(parseArgs(['--help']).help).toBe(true);
    expect(() => parseArgs(['--input'])).toThrow('Missing value for --input');
    expect(() => parseArgs(['--apply'])).toThrow('Unknown argument: --apply');
    expect(() => parseArgs(['destroy'])).toThrow('Unknown command: destroy');
    expect(() => parseArgs(['save', 'extra'])).toThrow('Unknown argument: extra');
    expect(() => parseArgs(['--household='])).toThrow('Missing value for --household');
    expect(() => parseArgs(['--household', '  '])).toThrow('--household must not be empty');
    expect(() => parseArgs(['--expected-revision', '-1'])).toThrow(
      '--expected-revision must be a non-negative integer'
    );
  });

  it('normalises bundles from stdin in text and JSON modes', async () => {
    const jsonIo = captureIo(JSON.stringify(bundleInput()));
    await expect(main(['normalize', '--input', '-', '--json'], jsonIo.io)).resolves.toBe(0);
    const output = JSON.parse(jsonIo.stdout.join('\n'));
    expect(output.ok).toBe(true);
    expect(output.bundle.members.map((member: { id: string }) => member.id)).toEqual([
      'user-1',
      'user-2',
    ]);
    expect(Object.keys(output.bundle.metadata)).toEqual(['alpha', 'zeta']);

    const textIo = captureIo(JSON.stringify(bundleInput()));
    await expect(main(['normalize', '--input', '-'], textIo.io)).resolves.toBe(0);
    expect(textIo.stdout.join('\n')).toContain('Normalised household household-1: 2 member(s)');

    const invalidBundleIo = captureIo(JSON.stringify(bundleInput({ ownerId: 'user-2' })));
    await expect(main(['--input', '-', '--json'], invalidBundleIo.io)).resolves.toBe(1);
    expect(JSON.parse(invalidBundleIo.stdout.join('\n'))).toMatchObject({
      ok: false,
      code: 'INVALID_BUNDLE',
    });

    const invalidTextIo = captureIo(JSON.stringify(bundleInput({ currency: 'usd' })));
    await expect(main(['--input', '-'], invalidTextIo.io)).resolves.toBe(1);
    expect(invalidTextIo.stderr.join('\n')).toContain('currency must be a three-letter code');

    const invalidJsonIo = captureIo('not json');
    await expect(main(['normalize', '--input', '-', '--json'], invalidJsonIo.io)).resolves.toBe(1);
    expect(JSON.parse(invalidJsonIo.stdout.join('\n'))).toMatchObject({
      ok: false,
      code: 'INVALID_JSON',
    });
  });

  it('saves, updates and loads a bundle through the file-backed store', async () => {
    const inputPath = join(dir, 'bundle.json');
    const statePath = join(dir, 'nested', 'households.json');
    await writeFile(inputPath, JSON.stringify(bundleInput()));

    const first = captureIo();
    await expect(
      main(
        [
          'save',
          '--input',
          inputPath,
          '--state',
          statePath,
          '--expected-revision',
          '0',
          '--now',
          PERSISTED_AT,
          '--json',
        ],
        first.io
      )
    ).resolves.toBe(0);
    const saved = JSON.parse(first.stdout.join('\n'));
    expect(saved).toMatchObject({ ok: true, created: true, revision: 1 });
    expect(saved.record.checksum).toMatch(/^[0-9a-f]{64}$/);

    const stored = JSON.parse(await readFile(statePath, 'utf8'));
    expect(stored.version).toBe(1);
    expect(stored.records['household-1']).toEqual(saved.record);

    const loaded = captureIo();
    await expect(
      main(['load', '--household', 'household-1', '--state', statePath, '--json'], loaded.io)
    ).resolves.toBe(0);
    expect(JSON.parse(loaded.stdout.join('\n'))).toEqual({
      ok: true,
      status: 'found',
      record: saved.record,
    });

    const conflict = captureIo();
    await expect(
      main(
        ['save', '--input', inputPath, '--state', statePath, '--expected-revision', '0', '--json'],
        conflict.io
      )
    ).resolves.toBe(1);
    expect(JSON.parse(conflict.stdout.join('\n'))).toMatchObject({
      ok: false,
      code: 'REVISION_CONFLICT',
    });

    const second = captureIo();
    await expect(
      main(
        ['save', '--input', inputPath, '--state', statePath, '--now', '2026-12-22T10:00:00.000Z'],
        second.io
      )
    ).resolves.toBe(0);
    expect(second.stdout.join('\n')).toContain(
      'Saved household household-1 at revision 2 (updated)'
    );
    expect(second.stdout.join('\n')).toContain('Checksum:');

    const textLoad = captureIo();
    await expect(
      main(['load', '--household', 'household-1', '--state', statePath], textLoad.io)
    ).resolves.toBe(0);
    expect(textLoad.stdout.join('\n')).toContain(
      'Household household-1 (owner user-1) — revision 2'
    );
    expect(textLoad.stdout.join('\n')).toContain('- user-1 <owner@example.com> (owner) [sub-b]');
  });

  it('reports missing, tampered and broken stores with correct exit codes', async () => {
    const inputPath = join(dir, 'bundle.json');
    const statePath = join(dir, 'households.json');
    await writeFile(inputPath, JSON.stringify(bundleInput()));

    const missing = captureIo();
    await expect(
      main(['load', '--household', 'household-1', '--state', statePath, '--json'], missing.io)
    ).resolves.toBe(1);
    expect(JSON.parse(missing.stdout.join('\n'))).toMatchObject({ ok: false, code: 'NOT_FOUND' });

    const save = captureIo();
    await expect(main(['save', '--input', inputPath, '--state', statePath], save.io)).resolves.toBe(
      0
    );

    // Tamper with the stored record: the checksum must reject it on load.
    const stored = JSON.parse(await readFile(statePath, 'utf8'));
    stored.records['household-1'].metadata.alpha = 'tampered';
    await writeFile(statePath, JSON.stringify(stored));
    const tampered = captureIo();
    await expect(
      main(['load', '--household', 'household-1', '--state', statePath, '--json'], tampered.io)
    ).resolves.toBe(1);
    expect(JSON.parse(tampered.stdout.join('\n'))).toMatchObject({
      ok: false,
      code: 'CHECKSUM_MISMATCH',
      reason: 'checksum_mismatch',
    });

    const corruptStatePath = join(dir, 'corrupt.json');
    await writeFile(corruptStatePath, 'not json');
    const corrupt = captureIo();
    await expect(
      main(['save', '--input', inputPath, '--state', corruptStatePath, '--json'], corrupt.io)
    ).resolves.toBe(1);
    expect(JSON.parse(corrupt.stdout.join('\n'))).toMatchObject({
      ok: false,
      code: 'STORE_FAILED',
    });

    const badArgs = captureIo();
    await expect(main(['--bogus'], badArgs.io)).resolves.toBe(2);
    expect(badArgs.stderr.join('\n')).toContain('Unknown argument: --bogus');

    const missingInput = captureIo();
    await expect(main(['normalize'], missingInput.io)).resolves.toBe(2);
    expect(missingInput.stderr.join('\n')).toContain('Missing required --input');

    const missingState = captureIo();
    await expect(main(['save', '--input', inputPath], missingState.io)).resolves.toBe(2);
    expect(missingState.stderr.join('\n')).toContain('Missing required --state');

    const missingHousehold = captureIo();
    await expect(main(['load', '--state', statePath], missingHousehold.io)).resolves.toBe(2);
    expect(missingHousehold.stderr.join('\n')).toContain('Missing required --household');

    const invalidNow = captureIo();
    await expect(
      main(
        ['save', '--input', inputPath, '--state', statePath, '--now', 'yesterday'],
        invalidNow.io
      )
    ).resolves.toBe(2);
    expect(invalidNow.stderr.join('\n')).toContain('Invalid --now value');

    const help = captureIo();
    await expect(main(['--help'], help.io)).resolves.toBe(0);
    expect(help.stdout.join('\n')).toContain('Usage: tsx scripts/household_bundle/index.ts');
  });

  it('reads raw records through the file store without trusting them', async () => {
    const statePath = join(dir, 'state.json');
    const store = new FileHouseholdBundleStore(statePath);
    const record = persisted();
    await expect(store.load('household-1')).resolves.toBeNull();
    await store.save(record);
    await expect(store.load('household-1')).resolves.toEqual(JSON.parse(JSON.stringify(record)));
    await expect(store.load('household-2')).resolves.toBeNull();

    await writeFile(statePath, JSON.stringify({ version: 2, records: {} }));
    await expect(store.load('household-1')).rejects.toThrow('is malformed');
  });
});
