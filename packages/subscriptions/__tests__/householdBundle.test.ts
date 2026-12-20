import {
  assertHouseholdBundle,
  DEFAULT_MAX_HOUSEHOLD_BUNDLE_BYTES,
  HOUSEHOLD_BUNDLE_VERSION,
  HouseholdBundleValidationError,
  parseContentLength,
  validateHouseholdBundle,
  type HouseholdBundleInput,
} from '../household_bundle';

function bundle(overrides: Partial<HouseholdBundleInput> = {}): HouseholdBundleInput {
  return {
    householdId: 'household-1',
    ownerId: 'user-1',
    members: [
      {
        id: 'user-1',
        email: 'Owner@Example.com',
        role: 'owner',
        subscriptions: ['sub-b', 'sub-a'],
      },
      { id: 'user-2', email: 'member@example.com', role: 'member' },
    ],
    currency: 'USD',
    ...overrides,
  };
}

describe('household bundle validation', () => {
  it('normalizes a valid bundle and measures its canonical size', () => {
    const result = validateHouseholdBundle(bundle(), {
      declaredContentLength: 42,
      actualContentLength: 42,
    });

    expect(result.valid).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.bundle).toMatchObject({
      version: HOUSEHOLD_BUNDLE_VERSION,
      householdId: 'household-1',
      ownerId: 'user-1',
      currency: 'USD',
    });
    expect(result.bundle?.members[0]).toMatchObject({
      id: 'user-1',
      email: 'owner@example.com',
      subscriptions: ['sub-a', 'sub-b'],
    });
    expect(result.byteLength).toBeGreaterThan(0);
    expect(result.byteLength).toBeLessThanOrEqual(DEFAULT_MAX_HOUSEHOLD_BUNDLE_BYTES);
  });

  it('returns issues for malformed input and membership rules', () => {
    const result = validateHouseholdBundle(
      bundle({
        members: [
          { id: 'user-1', role: 'viewer' },
          { id: 'user-1', role: 'owner', email: 'not-an-email' },
          { id: 'user-3', role: 'owner', subscriptions: 'sub-a' as unknown as string[] },
        ],
        currency: 'usd',
      }),
    );

    expect(result.valid).toBe(false);
    expect(result.issues.map((item) => item.code)).toEqual(
      expect.arrayContaining([
        'INVALID_ROLE',
        'MISSING_OWNER',
        'DUPLICATE_MEMBER',
        'INVALID_EMAIL',
        'INVALID_SUBSCRIPTION',
        'INVALID_CURRENCY',
      ]),
    );
  });

  it('enforces owner identity, member limits and required fields', () => {
    const wrongOwner = validateHouseholdBundle(
      bundle({
        ownerId: 'user-9',
        members: [{ id: 'user-1', role: 'owner' }],
      }),
    );
    expect(wrongOwner.issues.map((item) => item.code)).toContain('OWNER_MISMATCH');

    const tooMany = validateHouseholdBundle(
      bundle({
        members: Array.from({ length: 9 }, (_, index) => ({
          id: `user-${index + 1}`,
          role: index === 0 ? 'owner' : 'member',
        })),
      }),
    );
    expect(tooMany.issues.map((item) => item.code)).toContain('MEMBER_LIMIT_EXCEEDED');

    const missing = validateHouseholdBundle({ householdId: '', ownerId: 'user-1' });
    expect(missing.issues.map((item) => item.code)).toEqual(
      expect.arrayContaining(['MISSING_FIELD', 'INVALID_INPUT']),
    );
  });

  it('enforces declared content-length ceilings and body agreement', () => {
    const invalid = validateHouseholdBundle(bundle(), { declaredContentLength: null });
    expect(invalid.issues.map((item) => item.code)).toContain('CONTENT_LENGTH_INVALID');

    const oversized = validateHouseholdBundle(bundle(), {
      declaredContentLength: DEFAULT_MAX_HOUSEHOLD_BUNDLE_BYTES + 1,
    });
    expect(oversized.issues.map((item) => item.code)).toContain('CONTENT_LENGTH_EXCEEDED');

    const mismatch = validateHouseholdBundle(bundle(), {
      declaredContentLength: 10,
      actualContentLength: 11,
    });
    expect(mismatch.issues.map((item) => item.code)).toContain('CONTENT_LENGTH_MISMATCH');
  });

  it('rejects a bundle whose canonical form exceeds the byte ceiling', () => {
    const large = bundle({
      metadata: { note: 'x'.repeat(DEFAULT_MAX_HOUSEHOLD_BUNDLE_BYTES) },
    });
    const result = validateHouseholdBundle(large);

    expect(result.valid).toBe(false);
    expect(result.issues.map((item) => item.code)).toContain('SIZE_EXCEEDED');
  });

  it('throws a typed error with all issues from assertHouseholdBundle', () => {
    expect(() => assertHouseholdBundle(null)).toThrow(HouseholdBundleValidationError);
    try {
      assertHouseholdBundle(null);
    } catch (error) {
      expect(error).toMatchObject({
        name: 'HouseholdBundleValidationError',
        issues: [{ code: 'INVALID_INPUT', field: 'input' }],
      });
    }
  });
});

describe('parseContentLength', () => {
  it('accepts safe non-negative integers only', () => {
    expect(parseContentLength('42')).toBe(42);
    expect(parseContentLength(0)).toBe(0);
    expect(parseContentLength(['42'])).toBe(42);
    expect(parseContentLength('-1')).toBeNull();
    expect(parseContentLength('4.2')).toBeNull();
    expect(parseContentLength('')).toBeNull();
    expect(parseContentLength(['42', '43'])).toBeNull();
    expect(parseContentLength(Number.MAX_SAFE_INTEGER + 1)).toBeNull();
  });
});
