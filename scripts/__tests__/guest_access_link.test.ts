import { hashGuestAccessToken } from '../../packages/subscriptions/guest_access_link';
import {
  checkGuestAccessLinkSnapshot,
  formatGuestAccessLinkCheck,
  parseGuestAccessLinkArgs,
  parseGuestAccessLinkSnapshot,
  runGuestAccessLinkCli,
} from '../guest_access_link';

const NOW = '2026-06-01T00:00:00.000Z';

function link(n: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `gal_${n}`,
    tokenHash: hashGuestAccessToken(`token_${n}`.padEnd(43, 'x')),
    resourceId: `sub_${n}`,
    expiresAt: '2026-06-08T00:00:00.000Z',
    ...overrides,
  };
}

const files = (content: Record<string, string>) => (path: string) => {
  if (!(path in content)) throw new Error(`ENOENT: ${path}`);
  return content[path];
};

describe('scripts/guest_access_link', () => {
  it('parses flags', () => {
    expect(parseGuestAccessLinkArgs(['--check', '--input', 'a.json', '--json', '--max-links', '10', '--now', NOW])).toEqual({
      inputPath: 'a.json',
      json: true,
      help: false,
      maxLinks: 10,
      now: new Date(NOW),
    });
    expect(() => parseGuestAccessLinkArgs(['--bogus'])).toThrow('Unknown argument: --bogus');
    expect(() => parseGuestAccessLinkArgs(['--now', 'yesterday'])).toThrow('Invalid --now');
    expect(() => parseGuestAccessLinkArgs(['--max-links', '0'])).toThrow('Invalid --max-links');
  });

  it('accepts array and { links } snapshots', () => {
    expect(parseGuestAccessLinkSnapshot(JSON.stringify([link(1)]))).toHaveLength(1);
    expect(parseGuestAccessLinkSnapshot(JSON.stringify({ links: [link(1), link(2)] }))).toHaveLength(2);
    expect(() => parseGuestAccessLinkSnapshot('{"nope":1}')).toThrow('"links" array');
  });

  it('passes a valid snapshot (expired and revoked links are expected, not errors)', async () => {
    const result = await checkGuestAccessLinkSnapshot(
      [link(1), link(2, { expiresAt: '2026-05-01T00:00:00.000Z' }), link(3, { revokedAt: NOW })],
      { now: new Date(NOW) }
    );
    expect(result.ok).toBe(true);
    expect(result.problems).toEqual([]);
    expect(result.stats).toMatchObject({ loaded: 3, inlined: 1, skippedExpired: 1, skippedRevoked: 1 });
    expect(formatGuestAccessLinkCheck(result, false)).toMatch(/^Guest access link snapshot is valid: loaded=3 inlined=1/);
  });

  it('fails on malformed records and hash conflicts with actionable problems', async () => {
    const result = await checkGuestAccessLinkSnapshot(
      [link(1), link(2, { tokenHash: 'abc' }), link(3, { tokenHash: link(1).tokenHash })],
      { now: new Date(NOW) }
    );
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual([
      'record[1] (gal_2): tokenHash must be a lowercase hex SHA-256 digest',
      '1 record(s) share a token hash with another link',
    ]);
    expect(formatGuestAccessLinkCheck(result, false)).toContain('- record[1] (gal_2)');
  });

  it('fails when the boot guard trips', async () => {
    const result = await checkGuestAccessLinkSnapshot([link(1), link(2)], { now: new Date(NOW), maxLinks: 1 });
    expect(result.ok).toBe(false);
    expect(result.stats).toBeNull();
    expect(result.problems[0]).toMatch(/^MAX_LINKS_EXCEEDED:/);
    expect(formatGuestAccessLinkCheck(result, false)).toContain('boot failed');
  });

  describe('runGuestAccessLinkCli', () => {
    it('exits 0 for a good snapshot and emits JSON on request', async () => {
      const read = files({ 'good.json': JSON.stringify([link(1)]) });
      const res = await runGuestAccessLinkCli(['--check', '--input', 'good.json', '--now', NOW, '--json'], read);
      expect(res.exitCode).toBe(0);
      expect(JSON.parse(res.output)).toMatchObject({ ok: true, stats: { inlined: 1 } });
    });

    it('exits 1 for a bad snapshot', async () => {
      const read = files({ 'bad.json': JSON.stringify({ links: [link(1, { expiresAt: 'never' })] }) });
      const res = await runGuestAccessLinkCli(['--check', '--input', 'bad.json', '--now', NOW], read);
      expect(res.exitCode).toBe(1);
      expect(res.output).toContain('expiresAt must be a valid timestamp');
    });

    it('exits 2 on usage, read and parse errors', async () => {
      expect((await runGuestAccessLinkCli(['--check'], files({}))).exitCode).toBe(2);
      expect((await runGuestAccessLinkCli(['--input', 'missing.json'], files({}))).output).toContain('ENOENT');
      const parse = await runGuestAccessLinkCli(['--input', 'x.json'], files({ 'x.json': '{not json' }));
      expect(parse.exitCode).toBe(2);
    });

    it('prints usage on --help', async () => {
      const res = await runGuestAccessLinkCli(['--help'], files({}));
      expect(res.exitCode).toBe(0);
      expect(res.output).toContain('Usage: guest_access_link --check');
    });
  });
});
