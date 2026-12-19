import {
  buildInvitationRequest,
  createInvitationFormController,
  createInvitationSubmission,
  validateTeamInvitationForm,
  type InvitationFormEvent,
  type TeamInvitationFormValues,
} from '../index';
import { TeamInvitationLog } from '../../../../../backend/prisma/team_invitation';

const NOW = 1_700_000_000_000;

const values: TeamInvitationFormValues = {
  email: 'teammate@example.com',
  role: 'member',
  teamId: 'team-1',
  invitedBy: 'admin@example.com',
  invitedByRole: 'admin',
  expiresInDays: 3,
};

describe('team invitation form adapter', () => {
  it('maps validation issues to form fields', () => {
    expect(validateTeamInvitationForm(values, NOW)).toEqual({
      valid: true,
      fieldErrors: {},
      issues: [],
    });
    const invalid = validateTeamInvitationForm({ ...values, email: 'nope', role: 'owner' }, NOW);
    expect(invalid.valid).toBe(false);
    expect(invalid.fieldErrors.email).toContain('valid address');
    expect(invalid.fieldErrors.role).toContain('Role must be');
  });

  it('builds a request with an absolute expiry', () => {
    expect(buildInvitationRequest(values, NOW).expiresAt).toBe(NOW + 3 * 24 * 60 * 60 * 1000);
  });

  it('records a hash-chained decision only for valid submissions', () => {
    const log = new TeamInvitationLog();
    const events: InvitationFormEvent[] = [];
    const accepted = createInvitationSubmission(values, log, {
      now: NOW,
      id: 'inv-1',
      onEvent: (event) => events.push(event),
    });
    expect(accepted.ok).toBe(true);
    if (accepted.ok) {
      expect(accepted.invitation.email).toBe('teammate@example.com');
      expect(accepted.entry.hash).toMatch(/^[a-f0-9]{64}$/);
    }

    const rejected = createInvitationSubmission({ ...values, email: 'bad' }, log, {
      now: NOW,
      onEvent: (event) => events.push(event),
    });
    expect(rejected.ok).toBe(false);
    expect(events.map((event) => event.type)).toEqual(['accepted', 'rejected']);
    expect(log.verify()).toEqual({ valid: true, firstInvalidIndex: null });
    expect(log.getChain()).toHaveLength(1);
  });

  it('exposes submission counters through a controller', () => {
    const controller = createInvitationFormController(new TeamInvitationLog(), { now: NOW });
    controller.submit(values, NOW);
    controller.submit({ ...values, email: 'bad' }, NOW);
    expect(controller.getMetrics()).toEqual({ accepted: 1, rejected: 1 });
    controller.resetMetrics();
    expect(controller.getMetrics()).toEqual({ accepted: 0, rejected: 0 });
  });
});
