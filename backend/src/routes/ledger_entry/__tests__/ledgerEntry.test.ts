import { generateKeyPairSync, sign, type KeyObject } from 'crypto';
import { resealChain } from '../../../lib/tamperChain';
import {
  auditLedgerChain,
  buildSlashingEvidence,
  checkSlashingEvidence,
  createLedgerEntryService,
  LedgerError,
  parseSignedEntry,
  registerLedgerEntryRoutes,
  signingPayload,
  type LedgerEntry,
  type SignedLedgerEntry,
  type SlashingEvidence,
  type WriterStatus,
} from '..';

const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);

function keypair() {
  return generateKeyPairSync('ed25519');
}

const billing = keypair();
const gateway = keypair();
const attacker = keypair();

function entry(overrides: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    writerId: 'billing-1',
    seq: 1,
    accountId: 'acct_42',
    amountMinor: -1999,
    currency: 'USD',
    reference: 'inv_1001',
    occurredAt: '2026-12-19T11:59:00.000Z',
    ...overrides,
  };
}

function signed(e: LedgerEntry, key: KeyObject = billing.privateKey): SignedLedgerEntry {
  return { entry: e, signature: sign(null, signingPayload(e), key).toString('base64url') };
}

function setup() {
  const counters: Record<string, number> = {};
  const logs: Array<[string, Record<string, unknown> | undefined]> = [];
  const slashes: Array<[SlashingEvidence, WriterStatus]> = [];
  const service = createLedgerEntryService({
    now: () => NOW,
    metrics: {
      increment: (name, labels) => {
        const key = labels ? `${name}{${Object.values(labels).join(',')}}` : name;
        counters[key] = (counters[key] ?? 0) + 1;
      },
    },
    logger: {
      info: (message, fields) => logs.push([message, fields]),
      warn: (message, fields) => logs.push([message, fields]),
    },
    onSlash: (evidence, writer) => slashes.push([evidence, writer]),
  });
  service.registerWriter(
    'billing-1',
    billing.publicKey.export({ type: 'spki', format: 'pem' }) as string
  );
  service.registerWriter('gateway-1', gateway.publicKey);
  return { service, counters, logs, slashes };
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof LedgerError) return error.code;
    throw error;
  }
  return 'NO_ERROR';
}

describe('parseSignedEntry', () => {
  const good = signed(entry());

  it('accepts a well-formed signed entry', () => {
    expect(parseSignedEntry(good)).toEqual(good);
  });

  it.each([
    ['extra entry field', { ...good, entry: { ...good.entry, approved: true } }, 'entry.approved'],
    ['extra envelope field', { ...good, writerKey: 'x' }, 'writerKey'],
    [
      'missing field',
      { ...good, entry: { ...good.entry, reference: undefined } },
      'entry.reference',
    ],
    ['zero amount', { ...good, entry: { ...good.entry, amountMinor: 0 } }, 'entry.amountMinor'],
    [
      'fractional amount',
      { ...good, entry: { ...good.entry, amountMinor: 1.5 } },
      'entry.amountMinor',
    ],
    ['huge amount', { ...good, entry: { ...good.entry, amountMinor: 1e16 } }, 'entry.amountMinor'],
    ['zero seq', { ...good, entry: { ...good.entry, seq: 0 } }, 'entry.seq'],
    [
      'lowercase currency',
      { ...good, entry: { ...good.entry, currency: 'usd' } },
      'entry.currency',
    ],
    [
      'impossible date',
      { ...good, entry: { ...good.entry, occurredAt: '2026-02-30T00:00:00Z' } },
      'entry.occurredAt',
    ],
    [
      'bad writer id',
      { ...good, entry: { ...good.entry, writerId: '../admin' } },
      'entry.writerId',
    ],
    ['short signature', { ...good, signature: 'AAAA' }, 'signature'],
    ['entry not an object', { ...good, entry: [good.entry] }, 'entry'],
  ])('rejects %s', (_name, body, field) => {
    try {
      parseSignedEntry(body);
      throw new Error('expected a throw');
    } catch (error) {
      expect((error as LedgerError).code).toBe('INVALID_ENTRY');
      expect((error as LedgerError).issues.map((issue) => issue.field)).toContain(field);
    }
  });

  it('rejects prototype keys and non-plain objects', () => {
    const polluted = JSON.parse(
      JSON.stringify(good).replace('"seq":1', '"seq":1,"__proto__":{"x":1}')
    );
    expect(codeOf(() => parseSignedEntry(polluted))).toBe('INVALID_ENTRY');
    expect(codeOf(() => parseSignedEntry(null))).toBe('INVALID_ENTRY');
    expect(codeOf(() => parseSignedEntry(new (class {})()))).toBe('INVALID_ENTRY');
  });
});

describe('ledger entry service', () => {
  it('accepts entries in sequence and seals them into the chain', () => {
    const { service, counters } = setup();
    const first = service.post(signed(entry()));
    const second = service.post(signed(entry({ seq: 2, reference: 'inv_1002', amountMinor: 500 })));
    expect(first).toMatchObject({ replayed: false, writerId: 'billing-1', seq: 1, chainSeq: 1 });
    expect(second).toMatchObject({ seq: 2, chainSeq: 2 });
    expect(service.getWriter('billing-1')).toEqual({
      writerId: 'billing-1',
      status: 'active',
      lastSeq: 2,
    });
    expect(service.verify()).toMatchObject({ valid: true, entriesChecked: 2 });
    expect(counters['ledger.entry.accepted{USD}']).toBe(2);
  });

  it('treats an identical resubmission as an idempotent replay', () => {
    const { service } = setup();
    const body = signed(entry());
    const first = service.post(body);
    expect(service.post(JSON.parse(JSON.stringify(body)))).toEqual({ ...first, replayed: true });
    expect(service.exportChain()).toHaveLength(1);
  });

  it('rejects bad signatures, unknown writers, gaps and reused references without slashing', () => {
    const { service } = setup();
    expect(codeOf(() => service.post(signed(entry(), attacker.privateKey)))).toBe(
      'INVALID_SIGNATURE'
    );
    expect(codeOf(() => service.post(signed(entry({ writerId: 'ghost' }))))).toBe('UNKNOWN_WRITER');
    expect(codeOf(() => service.post(signed(entry({ seq: 2 }))))).toBe('SEQUENCE_GAP');
    service.post(signed(entry()));
    expect(codeOf(() => service.post(signed(entry({ seq: 2 }))))).toBe('DUPLICATE_REFERENCE');
    // A writer cannot sign for another writer id either.
    expect(codeOf(() => service.post(signed(entry({ writerId: 'gateway-1' }))))).toBe(
      'INVALID_SIGNATURE'
    );
    expect(service.getWriter('billing-1')?.status).toBe('active');
  });

  it('does not let a forged conflicting entry slash an honest writer', () => {
    const { service, slashes } = setup();
    service.post(signed(entry()));
    const forged = signed(entry({ amountMinor: -1 }), attacker.privateKey);
    expect(codeOf(() => service.post(forged))).toBe('INVALID_SIGNATURE');
    expect(slashes).toHaveLength(0);
    expect(service.getWriter('billing-1')?.status).toBe('active');
  });

  it('slashes a writer that signs two different entries for the same sequence', () => {
    const { service, slashes, logs } = setup();
    const original = signed(entry());
    service.post(original);
    const conflicting = signed(entry({ amountMinor: -1, reference: 'inv_9999' }));

    let error: LedgerError | undefined;
    try {
      service.post(conflicting);
    } catch (caught) {
      error = caught as LedgerError;
    }
    expect(error?.code).toBe('EQUIVOCATION');
    const evidenceId = error?.evidenceId as string;
    expect(evidenceId).toMatch(/^[0-9a-f]{64}$/);

    const writer = service.getWriter('billing-1');
    expect(writer).toEqual({
      writerId: 'billing-1',
      status: 'slashed',
      lastSeq: 1,
      slashedAt: new Date(NOW).toISOString(),
      evidenceId,
    });
    const evidence = service.getEvidence(evidenceId) as SlashingEvidence;
    expect(evidence).toEqual(buildSlashingEvidence(original, conflicting));
    expect(checkSlashingEvidence(evidence, billing.publicKey)).toEqual([]);
    expect(slashes).toEqual([[evidence, writer]]);
    expect(logs).toContainEqual([
      'ledger.writer.slashed',
      { writerId: 'billing-1', seq: 1, evidenceId },
    ]);

    // Everything from a slashed writer is refused, even correctly signed new entries.
    expect(codeOf(() => service.post(signed(entry({ seq: 2, reference: 'inv_2' }))))).toBe(
      'WRITER_SLASHED'
    );
    // Other writers are unaffected.
    expect(
      service.post(signed(entry({ writerId: 'gateway-1', reference: 'pay_1' }), gateway.privateKey))
        .replayed
    ).toBe(false);

    const chain = service.exportChain();
    expect(chain.map((record) => record.action)).toEqual([
      'ledger.entry.posted',
      'ledger.writer.slashed',
      'ledger.entry.posted',
    ]);
    expect(service.verify().valid).toBe(true);
  });

  it('accepts external evidence only when it proves equivocation', () => {
    const { service, slashes } = setup();
    const a = signed(entry({ seq: 7 }));
    const b = signed(entry({ seq: 7, amountMinor: 1 }));

    const bad: Array<[unknown, string]> = [
      [null, 'INVALID_EVIDENCE'],
      [{ first: a }, 'INVALID_EVIDENCE'],
      [{ first: a, second: a }, 'INVALID_EVIDENCE'],
      [{ first: a, second: signed(entry({ seq: 8 })) }, 'INVALID_EVIDENCE'],
      [
        { first: a, second: signed(entry({ seq: 7, amountMinor: 1 }), attacker.privateKey) },
        'INVALID_EVIDENCE',
      ],
      [{ first: a, second: b, id: 'f'.repeat(64) }, 'INVALID_EVIDENCE'],
      [{ first: a, second: b, note: 'x' }, 'INVALID_EVIDENCE'],
      [{ first: signed(entry({ writerId: 'ghost' })), second: b }, 'UNKNOWN_WRITER'],
    ];
    for (const [body, code] of bad) {
      expect(codeOf(() => service.submitEvidence(body))).toBe(code);
    }
    expect(slashes).toHaveLength(0);

    const accepted = service.submitEvidence({ first: b, second: a });
    expect(accepted.alreadySlashed).toBe(false);
    expect(accepted.evidence).toEqual(buildSlashingEvidence(a, b));
    expect(service.getWriter('billing-1')?.status).toBe('slashed');

    const again = service.submitEvidence({ first: a, second: b });
    expect(again).toEqual({ evidence: accepted.evidence, alreadySlashed: true });
    expect(slashes).toHaveLength(1);
  });

  it('validates writer registration', () => {
    const { service } = setup();
    expect(codeOf(() => service.registerWriter('billing-1', billing.publicKey))).toBe(
      'INVALID_WRITER'
    );
    expect(codeOf(() => service.registerWriter('bad id', billing.publicKey))).toBe(
      'INVALID_WRITER'
    );
    expect(codeOf(() => service.registerWriter('w2', 'not a pem'))).toBe('INVALID_WRITER');
    const rsa = generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey;
    expect(codeOf(() => service.registerWriter('w3', rsa))).toBe('INVALID_WRITER');
    expect(codeOf(() => service.registerWriter('w4', billing.privateKey))).toBe('INVALID_WRITER');
  });
});

describe('auditLedgerChain', () => {
  function populated() {
    const { service } = setup();
    service.post(signed(entry()));
    service.post(signed(entry({ seq: 2, reference: 'inv_2' })));
    service.post(signed(entry({ writerId: 'gateway-1', reference: 'pay_1' }), gateway.privateKey));
    return service;
  }
  const keys = () => ({ 'billing-1': billing.publicKey, 'gateway-1': gateway.publicKey });

  it('passes an untouched export', () => {
    const report = auditLedgerChain(populated().exportChain(), keys());
    expect(report).toMatchObject({ valid: true, entriesChecked: 3, slashings: 0, problems: [] });
  });

  it('detects edited, deleted and resealed entries', () => {
    const chain = populated()
      .exportChain()
      .map((record) => JSON.parse(JSON.stringify(record)));

    const edited = JSON.parse(JSON.stringify(chain));
    edited[0].metadata.entry.amountMinor = -1;
    expect(auditLedgerChain(edited, keys()).problems.join('\n')).toMatch(
      /HASH_MISMATCH[\s\S]*signature/
    );

    const deleted = [chain[0], chain[2]];
    expect(auditLedgerChain(deleted, keys()).valid).toBe(false);

    // Even an operator who re-seals the chain after editing cannot forge the writer's signature.
    const resealed = resealChain(edited);
    const report = auditLedgerChain(resealed, keys());
    expect(report.chain.valid).toBe(true);
    expect(report.problems).toEqual(['chain #1: signature by billing-1 does not verify']);
  });

  it('flags missing keys and posts after a slash', () => {
    const { service } = setup();
    service.post(signed(entry()));
    try {
      service.post(signed(entry({ amountMinor: 5 })));
    } catch {
      // expected: equivocation
    }
    const chain = service.exportChain().map((record) => JSON.parse(JSON.stringify(record)));
    expect(auditLedgerChain(chain, keys())).toMatchObject({ valid: true, slashings: 1 });
    expect(auditLedgerChain(chain, { 'gateway-1': gateway.publicKey }).problems).toEqual([
      'chain #1: no public key for writer billing-1',
    ]);
  });
});

describe('ledger entry routes', () => {
  type Handler = (req: any, res: any) => void;
  function mount() {
    const ctx = setup();
    const routes: Record<string, Handler> = {};
    registerLedgerEntryRoutes(
      {
        post: (path, handler) => {
          routes[`POST ${path}`] = handler as Handler;
        },
        get: (path, handler) => {
          routes[`GET ${path}`] = handler as Handler;
        },
      },
      { service: ctx.service }
    );
    const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const call = (route: string, req: Record<string, unknown> = {}) => {
      const res: any = { statusCode: 0 };
      res.status = (code: number) => {
        res.statusCode = code;
        return res;
      };
      res.json = (body: unknown) => {
        res.body = body;
      };
      routes[route]({ log, ...req }, res);
      return res;
    };
    return { ...ctx, call, log };
  }

  it('maps the whole lifecycle to HTTP', () => {
    const { call, log } = mount();
    const body = signed(entry());
    expect(call('POST /ledger/entries', { body }).statusCode).toBe(201);
    expect(call('POST /ledger/entries', { body }).statusCode).toBe(200);

    const invalid = call('POST /ledger/entries', { body: { entry: {}, signature: 'x' } });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.body.error.code).toBe('INVALID_ENTRY');
    expect(invalid.body.error.issues.length).toBeGreaterThan(0);

    expect(
      call('POST /ledger/entries', { body: signed(entry(), attacker.privateKey) }).statusCode
    ).toBe(401);
    expect(call('POST /ledger/entries', { body: signed(entry({ seq: 3 })) }).statusCode).toBe(409);

    const conflict = call('POST /ledger/entries', { body: signed(entry({ amountMinor: 1 })) });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.body.error.code).toBe('EQUIVOCATION');
    const { evidenceId } = conflict.body.error;
    expect(log.warn).toHaveBeenCalledWith('ledger_entry.route.rejected', {
      code: 'EQUIVOCATION',
      evidenceId,
    });

    const slashed = call('POST /ledger/entries', {
      body: signed(entry({ seq: 2, reference: 'inv_2' })),
    });
    expect([slashed.statusCode, slashed.body.error.code, slashed.body.error.evidenceId]).toEqual([
      403,
      'WRITER_SLASHED',
      evidenceId,
    ]);

    expect(
      call('GET /ledger/writers/:writerId', { params: { writerId: 'billing-1' } }).body.data
    ).toMatchObject({
      status: 'slashed',
      evidenceId,
    });
    expect(
      call('GET /ledger/writers/:writerId', { params: { writerId: 'nobody' } }).statusCode
    ).toBe(404);
    expect(call('GET /ledger/evidence/:evidenceId', { params: { evidenceId } }).body.data.id).toBe(
      evidenceId
    );
    expect(
      call('GET /ledger/evidence/:evidenceId', { params: { evidenceId: 'nope' } }).statusCode
    ).toBe(404);

    const chain = call('GET /ledger/chain');
    expect(chain.body.meta).toMatchObject({ entries: 2, valid: true });
  });

  it('accepts evidence over HTTP and reports repeats', () => {
    const { call } = mount();
    const a = signed(entry({ writerId: 'gateway-1' }), gateway.privateKey);
    const b = signed(entry({ writerId: 'gateway-1', amountMinor: 7 }), gateway.privateKey);
    const first = call('POST /ledger/evidence', { body: { first: a, second: b } });
    expect(first.statusCode).toBe(201);
    expect(first.body.data).toMatchObject({ writerId: 'gateway-1', seq: 1, alreadySlashed: false });
    expect(call('POST /ledger/evidence', { body: { first: a, second: b } }).statusCode).toBe(200);
    expect(call('POST /ledger/evidence', { body: { first: a, second: a } }).statusCode).toBe(400);
  });

  it('hides unexpected failures behind a 500', () => {
    const routes: Record<string, Handler> = {};
    const broken = {
      post: () => {
        throw new Error('db down');
      },
    } as unknown as ReturnType<typeof createLedgerEntryService>;
    registerLedgerEntryRoutes(
      {
        post: (path, handler) => {
          routes[path] = handler as Handler;
        },
        get: () => undefined,
      },
      { service: broken }
    );
    const res: any = {};
    res.status = (code: number) => {
      res.statusCode = code;
      return res;
    };
    res.json = (body: unknown) => {
      res.body = body;
    };
    const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    routes['/ledger/entries']({ body: {}, log }, res);
    expect(res.statusCode).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('db down');
    expect(log.error).toHaveBeenCalled();
  });
});
