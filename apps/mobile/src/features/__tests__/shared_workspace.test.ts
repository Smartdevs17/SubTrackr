import {
  buildSharedWorkspaceBanner,
  validateWorkspaceTransitionFromMobile,
  type SharedWorkspace,
} from '../shared_workspace';

const workspace: SharedWorkspace = {
  workspaceId: 'ws_mob_1',
  name: 'Mobile Team',
  ownerId: 'usr_owner',
  state: 'read_only',
  seatLimit: 3,
  billingDelinquent: true,
  pendingSettlements: 0,
  members: [
    { userId: 'usr_owner', role: 'owner', status: 'active' },
    { userId: 'usr_editor', role: 'editor', status: 'active' },
  ],
  version: 2,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  history: [],
};

describe('mobile shared workspace feature helpers', () => {
  it('computes banner permissions matching workspace state and role', () => {
    const banner = buildSharedWorkspaceBanner(workspace, 'usr_owner');
    expect(banner.canWrite).toBe(false);
    expect(banner.canManageMembers).toBe(false);
    expect(banner.canExport).toBe(true);
    expect(banner.bannerTone).toBe('warning');
  });

  it('validates transitions against the folded backend guards', () => {
    const blocked = validateWorkspaceTransitionFromMobile(workspace, 'RESUME_ACTIVE', {
      actorId: 'usr_owner',
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.errorCode).toBe('BILLING_DELINQUENT');

    const cleared = validateWorkspaceTransitionFromMobile(workspace, 'RESUME_ACTIVE', {
      actorId: 'usr_owner',
      billingDelinquentCleared: true,
    });
    expect(cleared.allowed).toBe(true);
    expect(cleared.toState).toBe('active');
  });
});
