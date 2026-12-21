import path from 'node:path';
import { createLedgerEntryService, LedgerError } from '../../backend/src/routes/ledger_entry';
import { run, type CliIo } from '../ledger_entry';

function memoryIo(initial: Record<string, string> = {}) {
  const files = new Map(Object.entries(initial));
  const modes = new Map<string, number | undefined>();
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    readFile: (file) => {
      const value = files.get(file);
      if (value === undefined) throw new Error(`ENOENT ${file}`);
      return value;
    },
    writeFile: (file, contents, mode) => {
      files.set(file, contents);
      modes.set(file, mode);
    },
    exists: (file) => files.has(file),
  };
  return { io, files, modes, out, err };
}

const ENTRY = {
  writerId: 'billing-1',
  seq: 1,
  accountId: 'acct_42',
  amountMinor: -1999,
  currency: 'USD',
  reference: 'inv_1001',
  occurredAt: '2026-12-19T11:59:00.000Z',
};

describe('scripts/ledger_entry.ts', () => {
  it('runs the operator workflow: keygen, sign, post, audit, verify evidence', () => {
    const mem = memoryIo();
    expect(run(['keygen', '--writer', 'billing-1', '--out-dir', 'keys'], mem.io)).toBe(0);
    const privatePath = path.join('keys', 'billing-1.key.pem');
    const publicPath = path.join('keys', 'billing-1.pub.pem');
    expect(mem.modes.get(privatePath)).toBe(0o600);
    expect(mem.files.get(publicPath)).toContain('BEGIN PUBLIC KEY');

    // Refuses to overwrite keys.
    expect(run(['keygen', '--writer', 'billing-1', '--out-dir', 'keys'], mem.io)).toBe(2);

    mem.files.set('entry.json', JSON.stringify(ENTRY));
    mem.files.set('conflict.json', JSON.stringify({ ...ENTRY, amountMinor: -1 }));
    mem.out.length = 0;
    expect(run(['sign', '--key', privatePath, '--entry', 'entry.json'], mem.io)).toBe(0);
    const signed = JSON.parse(mem.out[0]);
    mem.out.length = 0;
    expect(run(['sign', '--key', privatePath, '--entry', 'conflict.json'], mem.io)).toBe(0);
    const conflicting = JSON.parse(mem.out[0]);

    // The server accepts what the CLI signs, and slashes on the conflict.
    const service = createLedgerEntryService({ now: () => Date.UTC(2026, 11, 19) });
    service.registerWriter('billing-1', mem.files.get(publicPath) as string);
    expect(service.post(signed).replayed).toBe(false);
    let evidenceId = '';
    try {
      service.post(conflicting);
    } catch (error) {
      evidenceId = (error as LedgerError).evidenceId as string;
    }
    expect(evidenceId).toMatch(/^[0-9a-f]{64}$/);

    mem.files.set('chain.json', JSON.stringify({ data: service.exportChain() }));
    mem.files.set(
      path.join('keys', 'writers.json'),
      JSON.stringify({ 'billing-1': 'billing-1.pub.pem' })
    );
    mem.out.length = 0;
    expect(
      run(
        ['audit', '--chain', 'chain.json', '--writers', path.join('keys', 'writers.json')],
        mem.io
      )
    ).toBe(0);
    expect(mem.out[0]).toMatch(/^AUDIT OK: 1 entries, 1 slashing\(s\), head [0-9a-f]{64}$/);

    mem.files.set('evidence.json', JSON.stringify({ data: service.getEvidence(evidenceId) }));
    mem.out.length = 0;
    expect(
      run(['verify-evidence', '--evidence', 'evidence.json', '--public-key', publicPath], mem.io)
    ).toBe(0);
    expect(mem.out[0]).toBe(
      'VALID evidence: writer billing-1 signed two different entries for sequence 1'
    );
  });

  it('fails the audit of a tampered export and rejects fake evidence', () => {
    const mem = memoryIo();
    run(['keygen', '--writer', 'billing-1', '--out-dir', 'k'], mem.io);
    run(['keygen', '--writer', 'other', '--out-dir', 'k'], mem.io);
    mem.files.set('entry.json', JSON.stringify(ENTRY));
    mem.out.length = 0;
    run(['sign', '--key', path.join('k', 'billing-1.key.pem'), '--entry', 'entry.json'], mem.io);
    const signed = JSON.parse(mem.out[0]);
    const service = createLedgerEntryService();
    service.registerWriter(
      'billing-1',
      mem.files.get(path.join('k', 'billing-1.pub.pem')) as string
    );
    service.post(signed);

    const chain = JSON.parse(JSON.stringify(service.exportChain()));
    chain[0].metadata.entry.amountMinor = -1;
    mem.files.set('chain.json', JSON.stringify(chain));
    mem.files.set(
      'writers.json',
      JSON.stringify({ 'billing-1': mem.files.get(path.join('k', 'billing-1.pub.pem')) })
    );
    expect(run(['audit', '--chain', 'chain.json', '--writers', 'writers.json'], mem.io)).toBe(1);
    expect(mem.err.join('\n')).toMatch(/AUDIT FAILED[\s\S]*HASH_MISMATCH[\s\S]*does not verify/);

    mem.files.set('fake.json', JSON.stringify({ first: signed, second: signed }));
    expect(
      run(
        [
          'verify-evidence',
          '--evidence',
          'fake.json',
          '--public-key',
          path.join('k', 'other.pub.pem'),
        ],
        mem.io
      )
    ).toBe(1);
    expect(mem.err.join('\n')).toContain('entries are identical, not conflicting');
  });

  it.each([
    [[], 'No command given'],
    [['explode'], 'Unknown command "explode"'],
    [['sign', '--key'], 'Expected --flag value pairs'],
    [['sign', '--key', 'k.pem'], 'Missing --entry'],
    [['keygen', '--writer', '../x', '--out-dir', 'k'], '--writer must match'],
    [
      ['sign', '--key', 'missing.pem', '--entry', 'e.json'],
      'missing.pem is not a readable private key',
    ],
    [['audit', '--chain', 'missing.json', '--writers', 'w.json'], 'Cannot read missing.json'],
  ])('exits 2 with usage for %j', (args, message) => {
    const mem = memoryIo();
    expect(run(args as string[], mem.io)).toBe(2);
    expect(mem.err[0]).toContain(message);
    expect(mem.err[0]).toContain('Usage: ledger_entry');
  });

  it('refuses to sign an invalid entry and reports every field', () => {
    const mem = memoryIo();
    run(['keygen', '--writer', 'w', '--out-dir', 'k'], mem.io);
    mem.files.set(
      'bad.json',
      JSON.stringify({ ...ENTRY, amountMinor: 0, currency: 'usd', extra: 1 })
    );
    expect(run(['sign', '--key', path.join('k', 'w.key.pem'), '--entry', 'bad.json'], mem.io)).toBe(
      2
    );
    expect(mem.err[0]).toContain('entry.extra: unsupported field');
    expect(mem.err[0]).toContain('entry.amountMinor');
    expect(mem.err[0]).toContain('entry.currency');
    mem.files.set('notjson.json', '{');
    expect(
      run(['sign', '--key', path.join('k', 'w.key.pem'), '--entry', 'notjson.json'], mem.io)
    ).toBe(2);
  });
});
