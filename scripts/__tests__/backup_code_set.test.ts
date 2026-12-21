import { generateBackupCodeSet, resetBackupCodeSetState, getBackupCodeSetMetrics } from '../backup_code_set';

describe('scripts/backup_code_set', () => {
  beforeEach(() => resetBackupCodeSetState());

  it('memoizes per-block template across invocations', () => {
    const rng = () => 0.3;
    const a = generateBackupCodeSet({ count: 10, blockSize: 5, codeLength: 8, rng });
    const b = generateBackupCodeSet({ count: 10, blockSize: 5, codeLength: 8, rng });
    expect(a.blocks).toHaveLength(2);
    expect(b.meta.cacheHit).toBe(true);
    expect(getBackupCodeSetMetrics().blockCacheHits).toBe(1);
  });

  it('produces stable-shaped blocks and respects prefix', () => {
    const out = generateBackupCodeSet({ count: 3, blockSize: 2, codeLength: 4, alphabet: 'ABCD', rng: () => 0, prefix: 'X-' });
    expect(out.codes).toEqual(['X-AAAA', 'X-AAAA', 'X-AAAA']);
    expect(out.blocks.map((b) => b.codes.length)).toEqual([2, 1]);
  });
});
