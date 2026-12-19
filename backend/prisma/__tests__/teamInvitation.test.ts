import {
  createTeamInvitation,
  INVITATION_GENESIS_HASH,
  recordInvitationDecision,
  TeamInvitationLog,
  TeamInvitationValidationError,
  validateTeamInvitation,
} from '../team_invitation';

const NOW = 1_700_000_000_000;

const validInput = {
  email: 'New.User@Example.com',
  role: 'member',
  teamId: 'team-1',
  invitedBy: 'admin@example.com',
  invitedByRole: 'admin',
};

describe('team invitation validation', () => {
  it('normalizes a valid invitation and applies the default expiry', () => {
    const result = validateTeamInvitation(validInput, { now: NOW });
    expect(result.valid).toBe(true);
    expect(result.email).toBe('new.user@example.com');
    expect(result.expiresAt).toBe(NOW + 7 * 24 * 60 * 60 * 1000);

    const record = createTeamInvitation(validInput, { now: NOW, id: 'inv-1' });
    expect(record).toMatchObject({
      id: 'inv-1',
      email: 'new.user@example.com',
      status: 'pending',
      createdAt: NOW,
    });
  });

  it('reports hostile and invalid inputs', () => {
    const cases: Array<[Partial<typeof validInput>, string]> = [
      [{ email: 'not-an-email' }, 'INVALID_EMAIL'],
      [{ email: 'admin@example.com' }, 'SELF_INVITE'],
      [{ role: 'owner' }, 'INVALID_ROLE'],
      [{ invitedByRole: 'viewer' }, 'INSUFFICIENT_PERMISSION'],
      [{ seatsUsed: 5, seatLimit: 5 }, 'SEAT_LIMIT_EXCEEDED'],
      [{ existingEmails: ['new.user@example.com'] }, 'DUPLICATE_MEMBER'],
      [{ expiresAt: NOW - 1000 }, 'INVALID_EXPIRY'],
    ];

    for (const [override, code] of cases) {
      const result = validateTeamInvitation({ ...validInput, ...override }, { now: NOW });
      expect(result.issues.map((item) => item.code)).toContain(code);
    }
    expect(validateTeamInvitation(null as never, { now: NOW }).issues[0].code).toBe(
      'INVALID_INPUT',
    );
    expect(() => createTeamInvitation({ ...validInput, email: 'bad' }, { now: NOW })).toThrow(
      TeamInvitationValidationError,
    );
  });
});

describe('tamper-evident invitation log', () => {
  it('links every decision to the previous hash', () => {
    const log = new TeamInvitationLog();
    const first = recordInvitationDecision(log, validInput, { now: NOW, id: 'inv-1' });
    const second = recordInvitationDecision(
      log,
      { ...validInput, email: 'second@example.com' },
      { now: NOW + 1000, id: 'inv-2' },
    );

    expect(first.invitation?.status).toBe('pending');
    expect(second.entry.prevHash).toBe(first.entry.hash);
    expect(log.getHead()?.hash).toBe(second.entry.hash);
    expect(log.getChain()[0].prevHash).toBe(INVITATION_GENESIS_HASH);
    expect(log.toJSON()[0].reasons).toEqual([]);
    expect(log.verify()).toEqual({ valid: true, firstInvalidIndex: null });
  });

  it('detects a mutated payload and records denied decisions', () => {
    const log = new TeamInvitationLog();
    const denied = recordInvitationDecision(log, { ...validInput, email: 'bad' }, { now: NOW });
    expect(denied.invitation).toBeNull();
    expect(denied.entry).toMatchObject({ decision: 'deny', type: 'rejected' });
    expect(denied.entry.reasons).toContain('INVALID_EMAIL');

    log.getChain()[0].reasons.push('ALLOWED_BY_ADMIN');
    expect(log.verify()).toEqual({ valid: false, firstInvalidIndex: 0 });
  });
});
