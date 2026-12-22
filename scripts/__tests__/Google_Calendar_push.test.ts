import {
  main,
  parseArgs,
  runGoogleCalendarPushCli,
  type GoogleCalendarPushCliDeps,
} from '../Google_Calendar_push';
import {
  createInMemoryGoogleCalendarClient,
  type CalendarPushState,
} from '../../workers/src/jobs/Google_Calendar_push';

const STATE: CalendarPushState = {
  userId: 'user-1',
  version: 0,
  renewals: [{ subscriptionId: 'sub-1', name: 'Netflix', renewalDate: '2027-01-05', amountMinor: 1599, currency: 'USD' }],
  pushed: {},
  ledger: [],
};

function memoryFs(files: Record<string, string>): GoogleCalendarPushCliDeps & { files: Record<string, string> } {
  return {
    files,
    readFile: (path) => {
      if (!(path in files)) throw new Error(`ENOENT: ${path}`);
      return files[path];
    },
    writeFile: (path, content) => {
      files[path] = content;
    },
    now: () => new Date('2026-12-22T10:00:00.000Z'),
  };
}

describe('Google Calendar push CLI', () => {
  let stdout: jest.SpyInstance;
  let stderr: jest.SpyInstance;

  beforeEach(() => {
    stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    stdout.mockRestore();
    stderr.mockRestore();
  });

  describe('parseArgs', () => {
    it('defaults to plan mode', () => {
      expect(parseArgs(['--state', 's.json'])).toEqual({
        mode: 'plan',
        statePath: 's.json',
        dryRun: false,
        sandbox: false,
        json: false,
        help: false,
      });
    });

    it('parses apply, rollback, target, out and inline values', () => {
      expect(parseArgs(['--state=s.json', '--apply', '--target', '2', '--out', 'o.json', '--sandbox', '--json'])).toMatchObject({
        mode: 'apply',
        statePath: 's.json',
        targetVersion: 2,
        outPath: 'o.json',
        sandbox: true,
        json: true,
      });
      expect(parseArgs(['--state', 's.json', '--rollback', '--target=0'])).toMatchObject({ mode: 'rollback', targetVersion: 0 });
      expect(parseArgs(['--state', 's.json', '--dry-run'])).toMatchObject({ mode: 'apply', dryRun: true });
      expect(parseArgs(['--help'])).toMatchObject({ help: true });
    });

    it.each([
      [['--state', 's.json', '--bogus'], 'Unknown argument: --bogus'],
      [['--plan'], '--state <file> is required'],
      [['--state'], '--state requires a value'],
      [['--state', 's.json', '--rollback'], '--rollback requires --target <n>'],
      [['--state', 's.json', '--apply', '--rollback', '--target', '1'], '--rollback cannot be combined with --apply'],
      [['--state', 's.json', '--target', '-1'], '--target must be a non-negative integer'],
      [['--state', 's.json', '--out', 'o.json'], '--out is only valid with --apply or --rollback'],
    ])('rejects %j', (args, message) => {
      expect(() => parseArgs(args as string[])).toThrow(message as string);
    });
  });

  describe('runGoogleCalendarPushCli', () => {
    it('prints pending migrations for a state file', async () => {
      const fs = memoryFs({ 's.json': JSON.stringify(STATE) });
      const result = await runGoogleCalendarPushCli(parseArgs(['--state', 's.json']), fs);
      expect(result.exitCode).toBe(0);
      expect(result.output.split('\n')).toEqual([
        'Google Calendar push plan for user-1: v0 -> v3 (latest v3)',
        '  [up] v1 create-renewals-calendar: Create the dedicated "SubTrackr renewals" Google calendar',
        '  [up] v2 push-renewal-events: Push renewal events with stable idempotency keys',
        '  [up] v3 attach-reminders: Attach popup reminders and backfill extendedProperties on pushed events',
      ]);
    });

    it('emits JSON plans', async () => {
      const fs = memoryFs({ 's.json': JSON.stringify(STATE) });
      const result = await runGoogleCalendarPushCli(parseArgs(['--state', 's.json', '--target', '1', '--json']), fs);
      expect(JSON.parse(result.output)).toMatchObject({
        fromVersion: 0,
        toVersion: 1,
        pending: [{ id: 'create-renewals-calendar', version: 1 }],
        drift: { ok: true },
      });
    });

    it('dry-runs without writing state or calling Google', async () => {
      const client = createInMemoryGoogleCalendarClient();
      const fs = { ...memoryFs({ 's.json': JSON.stringify(STATE) }), client };
      const result = await runGoogleCalendarPushCli(parseArgs(['--state', 's.json', '--dry-run']), fs);
      expect(result.exitCode).toBe(0);
      expect(result.output).toContain('(dry run)');
      expect(result.output).toContain('v1 create-renewals-calendar: planned');
      expect(client.calls).toHaveLength(0);
    });

    it('applies in the sandbox and writes the resulting state', async () => {
      const fs = memoryFs({ 's.json': JSON.stringify(STATE) });
      const result = await runGoogleCalendarPushCli(
        parseArgs(['--state', 's.json', '--apply', '--sandbox', '--out', 'out.json']),
        fs
      );
      expect(result.exitCode).toBe(0);
      expect(result.output).toContain('v0 -> v3 OK');
      const written = JSON.parse(fs.files['out.json']) as CalendarPushState;
      expect(written.version).toBe(3);
      expect(written.ledger.map((e) => e.version)).toEqual([1, 2, 3]);

      fs.files['s.json'] = fs.files['out.json'];
      const plan = await runGoogleCalendarPushCli(parseArgs(['--state', 's.json']), fs);
      expect(plan.output).toContain('Nothing to do.');
    });

    it('rolls back through an injected client', async () => {
      const client = createInMemoryGoogleCalendarClient();
      const fs = { ...memoryFs({ 's.json': JSON.stringify(STATE) }), client };
      const applied = await runGoogleCalendarPushCli(parseArgs(['--state', 's.json', '--apply', '--out', 's.json']), fs);
      expect(applied.exitCode).toBe(0);
      const rolledBack = await runGoogleCalendarPushCli(parseArgs(['--state', 's.json', '--rollback', '--target', '0']), fs);
      expect(rolledBack.exitCode).toBe(0);
      expect(rolledBack.state).toMatchObject({ version: 0, ledger: [] });
      expect(client.calendars.size).toBe(0);
    });

    it('returns exit code 1 and reports drift', async () => {
      const drifted = { ...STATE, version: 1, ledger: [{ id: 'renamed', version: 1, checksum: 'x', appliedAt: '', durationMs: 0, attempts: 1 }] };
      const fs = memoryFs({ 's.json': JSON.stringify(drifted) });
      const result = await runGoogleCalendarPushCli(parseArgs(['--state', 's.json']), fs);
      expect(result.exitCode).toBe(1);
      expect(result.output).toContain('Ledger drift detected:');
      expect(result.output).toContain('id_mismatch at v1 (ledger: renamed, registry: create-renewals-calendar)');
    });

    it('refuses to apply without a client or --sandbox', async () => {
      const fs = memoryFs({ 's.json': JSON.stringify(STATE) });
      await expect(runGoogleCalendarPushCli(parseArgs(['--state', 's.json', '--apply']), fs)).rejects.toThrow(
        '--apply/--rollback need a Google Calendar client'
      );
    });
  });

  describe('main', () => {
    it('maps outcomes to exit codes', async () => {
      const fs = memoryFs({ 's.json': JSON.stringify(STATE), 'bad.json': '{"userId":""' });
      await expect(main(['--help'], fs)).resolves.toBe(0);
      await expect(main(['--state', 's.json'], fs)).resolves.toBe(0);
      await expect(main(['--state', 'missing.json'], fs)).resolves.toBe(2);
      await expect(main(['--state', 'bad.json'], fs)).resolves.toBe(2);
      await expect(main(['--nope'], fs)).resolves.toBe(2);
      expect(stderr).toHaveBeenCalledWith('Unknown argument: --nope\n');
    });

    it('reports typed state errors with their code', async () => {
      const fs = memoryFs({ 's.json': JSON.stringify({ ...STATE, userId: ' ' }) });
      await expect(main(['--state', 's.json'], fs)).resolves.toBe(2);
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('GCAL_PUSH_INVALID_STATE'));
    });
  });
});
