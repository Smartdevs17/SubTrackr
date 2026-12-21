import {
  ABUSE_REPORT_ALLOWED_ROLES,
  createHouseholdMemberRoleService,
  evaluateHouseholdMemberRole,
  HouseholdMemberRoleError,
  type HouseholdMembership,
} from '../household_member_role';

const membership: HouseholdMembership = {
  userId: 'user-1',
  householdId: 'hh-1',
  role: 'member',
  joinedAtMs: 1_700_000_000_000,
};

describe('evaluateHouseholdMemberRole', () => {
  it('allows permitted roles and denies viewers / non-members', () => {
    expect(evaluateHouseholdMemberRole(membership, 'hh-1')).toEqual({
      allowed: true,
      code: 'ALLOWED',
      role: 'member',
    });
    expect(evaluateHouseholdMemberRole({ ...membership, role: 'viewer' }, 'hh-1').code).toBe(
      'ROLE_DENIED',
    );
    expect(evaluateHouseholdMemberRole(null, 'hh-1').code).toBe('NOT_A_MEMBER');
    expect(evaluateHouseholdMemberRole(membership, 'hh-other').code).toBe('HOUSEHOLD_MISMATCH');
    expect(ABUSE_REPORT_ALLOWED_ROLES).toEqual(['owner', 'admin', 'member']);
  });
});

describe('household member role service intake', () => {
  it('accepts abuse reports for allowed roles and records metrics', async () => {
    const events: Array<{ type: string }> = [];
    const service = createHouseholdMemberRoleService({
      source: {
        async findMembership(userId, householdId) {
          if (userId === 'user-1' && householdId === 'hh-1') {
            return membership;
          }
          return null;
        },
      },
      now: () => 1_700_000_000_000,
      generateId: () => 'abuse_fixed',
      onEvent: (event) => events.push(event),
    });

    const result = await service.intakeAbuseReport({
      reporterId: 'user-1',
      householdId: 'hh-1',
      subject: 'Suspicious charge',
      description: 'Possible fraud on shared plan',
      category: 'billing',
      idempotencyKey: 'idem-1',
    });

    expect(result).toMatchObject({
      accepted: true,
      reportId: 'abuse_fixed',
      role: 'member',
      householdId: 'hh-1',
    });
    expect(result.triageLabels).toEqual(expect.arrayContaining(['household', 'fraud', 'billing']));
    expect(events.map((e) => e.type)).toEqual(['allowed', 'intake']);
    expect(service.getMetrics()).toMatchObject({
      evaluated: 1,
      allowed: 1,
      intakeAccepted: 1,
    });
  });

  it('rejects viewers and incomplete payloads', async () => {
    const service = createHouseholdMemberRoleService({
      source: {
        async findMembership() {
          return { ...membership, role: 'viewer' };
        },
      },
    });

    await expect(
      service.intakeAbuseReport({
        reporterId: 'user-1',
        householdId: 'hh-1',
        subject: 'x',
        description: 'y',
        category: 'other',
        idempotencyKey: 'idem-2',
      }),
    ).rejects.toMatchObject({ code: 'ROLE_DENIED' });

    await expect(
      service.intakeAbuseReport({
        reporterId: 'user-1',
        householdId: 'hh-1',
        subject: '',
        description: 'y',
        category: 'other',
        idempotencyKey: 'idem-3',
      }),
    ).rejects.toBeInstanceOf(HouseholdMemberRoleError);
  });
});
