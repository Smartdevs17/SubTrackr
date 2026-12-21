import { createBackupCodeSetHandler, generateBackupCodeSet, getBackupCodeSetMetrics, resetBackupCodeSetState } from '../backup_code_set';

function makeReq(body: any = {}): any { return { body }; }
function makeRes(): any {
  const data: any = { headers: {} };
  return { _data: data, status(code: number) { data.status = code; return this; }, json(body: any) { data.body = body; return this; } };
}

describe('backup_code_set', () => {
  beforeEach(() => resetBackupCodeSetState());

  it('generates codes and groups into blocks', () => {
    let n = 0;
    const rng = () => (n++ % 10) / 10; // deterministic
    const result = generateBackupCodeSet({ count: 6, blockSize: 4, codeLength: 6, alphabet: 'ABCDEFGH', rng, prefix: 'ST-' });
    expect(result.codes).toHaveLength(6);
    expect(result.codes.every((c) => c.startsWith('ST-') && c.length === 9)).toBe(true);
    expect(result.blocks).toHaveLength(2);
    expect(result.blocks[0].codes).toHaveLength(4);
    expect(result.blocks[1].codes).toHaveLength(2);
    expect(result.meta.cacheHit).toBe(false);
  });

  it('memoizes block template on repeated same-shape generation', () => {
    const rng = () => 0.1;
    const a = generateBackupCodeSet({ count: 5, blockSize: 5, codeLength: 8, rng });
    const b = generateBackupCodeSet({ count: 5, blockSize: 5, codeLength: 8, rng });
    expect(a.meta.cacheHit).toBe(false);
    expect(b.meta.cacheHit).toBe(true);
    const m = getBackupCodeSetMetrics();
    expect(m.blockCacheMisses).toBe(1);
    expect(m.blockCacheHits).toBe(1);
    expect(m.generatedSets).toBe(2);
    expect(m.generatedCodes).toBe(10);
  });

  it('treats different shapes as different cache keys', () => {
    const rng = () => 0.2;
    generateBackupCodeSet({ count: 4, blockSize: 2, codeLength: 8, rng });
    generateBackupCodeSet({ count: 4, blockSize: 4, codeLength: 8, rng });
    const m = getBackupCodeSetMetrics();
    expect(m.blockCacheMisses).toBe(2);
    expect(m.memoizedBlocks).toBe(2);
  });

  it('rejects invalid input', () => {
    expect(() => generateBackupCodeSet({ count: 0 })).toThrow(/count/);
    expect(() => generateBackupCodeSet({ count: 1, alphabet: 'AA' })).toThrow(/unique/);
  });

  it('handler returns 200 with metrics and 400 on bad input', () => {
    const handler = createBackupCodeSetHandler();
    const okRes = makeRes();
    handler(makeReq({ count: 4, blockSize: 2, codeLength: 6, alphabet: 'ABCDEFGH' }), okRes);
    expect(okRes._data.status).toBe(200);
    expect(okRes._data.body.codes).toHaveLength(4);
    expect(okRes._data.body.metrics.generatedSets).toBe(1);

    const badRes = makeRes();
    handler(makeReq({ count: -1 }), badRes);
    expect(badRes._data.status).toBe(400);
    expect(badRes._data.body.error.code).toBe('INVALID_INPUT');
  });
});
