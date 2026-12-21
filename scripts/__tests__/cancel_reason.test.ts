import fs from 'fs';
import os from 'os';
import path from 'path';
import { replayCancelReasons } from '../../packages/pricing/cancel_reason';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const cli = require('../cancel_reason/index.js');

const sampleEvents = [
  {
    eventId: 'evt-1',
    subscriptionId: 'sub-1',
    tenantId: 'tenant-1',
    action: 'record',
    reason: 'too_expensive',
    monthlyAmountCents: 1900,
    currency: 'USD',
    recordedAt: '2026-12-01T10:00:00.000Z',
    sequence: 1,
  },
  {
    eventId: 'evt-2',
    subscriptionId: 'sub-2',
    tenantId: 'tenant-1',
    action: 'record',
    reason: 'missing_features',
    monthlyAmountCents: 4900,
    currency: 'USD',
    recordedAt: '2026-12-01T10:05:00.000Z',
    sequence: 2,
  },
];

describe('scripts/cancel_reason CLI', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cancel-reason-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it('produces the exact same stateHash as packages/pricing/cancel_reason.ts', () => {
    const tsResult = replayCancelReasons(sampleEvents);
    const jsResult = cli.replayEvents(sampleEvents);

    expect(jsResult.stateHash).toBe(tsResult.stateHash);
    expect(jsResult.totalMrrLostCents).toBe(tsResult.totalMrrLostCents);
    expect(jsResult.appliedCount).toBe(tsResult.appliedCount);
  });

  it('parses both JSON array and NDJSON inputs', () => {
    const jsonArr = JSON.stringify(sampleEvents);
    const ndjson = sampleEvents.map((e) => JSON.stringify(e)).join('\n');

    expect(cli.parseEventInput(jsonArr)).toHaveLength(2);
    expect(cli.parseEventInput(ndjson)).toHaveLength(2);
    expect(cli.parseEventInput('   ')).toEqual([]);
  });

  it('runs CLI with --verify and --expected-hash and exits 0 on match', () => {
    const filePath = path.join(tmpDir, 'events.ndjson');
    fs.writeFileSync(filePath, sampleEvents.map((e) => JSON.stringify(e)).join('\n'), 'utf8');

    const expectedHash = replayCancelReasons(sampleEvents).stateHash;
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    const exitCode = cli.runCli([
      '--input',
      filePath,
      '--verify',
      '--expected-hash',
      expectedHash,
      '--json',
    ]);

    expect(exitCode).toBe(0);
    expect(logSpy).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(logSpy.mock.calls[0][0]);
    expect(parsed.deterministic).toBe(true);
    expect(parsed.expectedHashMatched).toBe(true);
    expect(parsed.stateHash).toBe(expectedHash);
  });

  it('exits 2 when --expected-hash does not match', () => {
    const filePath = path.join(tmpDir, 'events.json');
    fs.writeFileSync(filePath, JSON.stringify(sampleEvents), 'utf8');
    jest.spyOn(console, 'log').mockImplementation(() => {});

    const exitCode = cli.runCli(['--input', filePath, '--expected-hash', 'f'.repeat(64)]);
    expect(exitCode).toBe(2);
  });

  it('exits 1 in --strict mode when malformed events are present', () => {
    const filePath = path.join(tmpDir, 'bad.json');
    fs.writeFileSync(
      filePath,
      JSON.stringify([...sampleEvents, { eventId: 'evt-bad', reason: 'invalid' }]),
      'utf8',
    );
    jest.spyOn(console, 'log').mockImplementation(() => {});

    const exitCode = cli.runCli(['--input', filePath, '--strict']);
    expect(exitCode).toBe(1);
  });
});
