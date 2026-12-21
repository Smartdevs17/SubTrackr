import { describe, expect, it } from 'vitest';
import { decideRollout } from './receipt_parser';

describe('receipt parser rollout', () => {
  it('keeps the parser disabled when the flag is off', () => {
    expect(decideRollout({ enabled: false, percentage: 100 }, 'user-1').enabled).toBe(false);
  });
  it('allowlists cohorts before the percentage bucket', () => {
    expect(decideRollout({ enabled: true, percentage: 0, allowlist: ['user-1'] }, 'user-1')).toEqual({ enabled: true, reason: 'allowlisted' });
  });
  it('enables everyone at 100 percent', () => {
    expect(decideRollout({ enabled: true, percentage: 100 }, 'anyone').enabled).toBe(true);
  });
});
