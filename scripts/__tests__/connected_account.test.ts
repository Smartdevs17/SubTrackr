import { main, parseArgs, runConnectedAccountCheck } from '../connected_account';

describe('connected account manifest CLI', () => {
  it('accepts check, JSON, and help options', () => {
    expect(parseArgs(['--check', '--json'])).toEqual({ json: true, help: false });
    expect(parseArgs(['--help'])).toEqual({ json: false, help: true });
    expect(() => parseArgs(['--apply'])).toThrow('Unknown argument: --apply');
  });

  it('reports the manifest health in text and JSON formats', () => {
    expect(runConnectedAccountCheck()).toMatchObject({
      ok: true,
      errors: [],
      output: 'Connected account manifest is valid (6 jobs).',
    });
    expect(JSON.parse(runConnectedAccountCheck(true).output)).toMatchObject({
      ok: true,
      version: 1,
      jobCount: 6,
      errors: [],
    });
  });

  it('returns a successful exit code for a valid manifest and help', () => {
    expect(main(['--check'])).toBe(0);
    expect(main(['--help'])).toBe(0);
  });
});
