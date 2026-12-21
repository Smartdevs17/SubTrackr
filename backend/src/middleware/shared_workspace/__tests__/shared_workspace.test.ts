import {
  authorizeWorkspaceOperation,
  createSharedWorkspaceMiddleware,
  getSharedWorkspaceContext,
  SharedWorkspaceGuardError,
  transitionSharedWorkspace,
  type SharedWorkspace,
} from '../index';

function makeWorkspace(overrides: Partial<SharedWorkspace> = {}): SharedWorkspace {
  return {
    workspaceId: 'ws_1',
    name: 'Acme Finance',
    ownerId: 'usr_owner',
    state: 'provisioning',
    seatLimit: 5,
    billingDelinquent: false,
    pendingSettlements: 0,
    members: [
      { userId: 'usr_owner', role: 'owner', status: 'active' },
      { userId: 'usr_admin', role: 'admin', status: 'active' },
      { userId: 'usr_viewer', role: 'viewer', status: 'active' },
    ],
    version: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    history: [],
    ...overrides,
  };
}

describe('shared workspace guards and middleware', () => {
  it('activates, rotates owner, suspends, resumes, and archives with transition guards', () => {
    const logger = { info: jest.fn(), warn: jest.fn() };
    const metrics = { increment: jest.fn() };
    const onTransition = jest.fn();

    const ws0 = makeWorkspace();
    const active = transitionSharedWorkspace(
      ws0,
      'ACTIVATE',
      { actorId: 'usr_owner', nowIso: '2026-01-02T00:00:00.000Z' },
      { logger, metrics, onTransition }
    );
    expect(active.state).toBe('active');
    expect(active.version).toBe(2);

    const rotated = transitionSharedWorkspace(active, 'ROTATE_OWNER', {
      actorId: 'usr_owner',
      newOwnerId: 'usr_admin',
      nowIso: '2026-01-03T00:00:00.000Z',
    });
    expect(rotated.ownerId).toBe('usr_admin');
    expect(rotated.members.find((m) => m.userId === 'usr_owner')?.role).toBe('admin');

    const suspended = transitionSharedWorkspace(rotated, 'SUSPEND', {
      actorId: 'billing',
      actorKind: 'billing_system',
      reason: 'Invoice overdue',
      nowIso: '2026-01-04T00:00:00.000Z',
    });
    expect(suspended.state).toBe('suspended');

    const delinquent = { ...suspended, billingDelinquent: true };
    expect(() =>
      transitionSharedWorkspace(delinquent, 'RESUME_ACTIVE', { actorId: 'usr_admin' })
    ).toThrow(SharedWorkspaceGuardError);

    const resumed = transitionSharedWorkspace(delinquent, 'RESUME_ACTIVE', {
      actorId: 'usr_admin',
      billingDelinquentCleared: true,
      nowIso: '2026-01-05T00:00:00.000Z',
    });
    expect(resumed.state).toBe('active');
    expect(resumed.billingDelinquent).toBe(false);

    const withSettlement = { ...resumed, pendingSettlements: 2 };
    expect(() =>
      transitionSharedWorkspace(withSettlement, 'ARCHIVE', {
        actorId: 'usr_admin',
        reason: 'Closing workspace',
      })
    ).toThrow('pending settlements');

    const archived = transitionSharedWorkspace(resumed, 'ARCHIVE', {
      actorId: 'usr_admin',
      reason: 'Completed migration',
      nowIso: '2026-01-06T00:00:00.000Z',
    });
    expect(archived.state).toBe('archived');
    expect(() =>
      transitionSharedWorkspace(archived, 'ACTIVATE', { actorId: 'usr_admin' })
    ).toThrow(SharedWorkspaceGuardError);
    expect(onTransition).toHaveBeenCalledTimes(1);
  });

  it('enforces folded role + state matrix in express-compatible middleware', async () => {
    const active = makeWorkspace({ state: 'active' });
    const readOnly = makeWorkspace({ state: 'read_only' });
    const metrics = { increment: jest.fn() };
    const logger = { info: jest.fn(), warn: jest.fn() };

    const mw = createSharedWorkspaceMiddleware({
      operation: 'write_subscription',
      loadWorkspace: (id) => (id === 'ws_1' ? active : id === 'ws_ro' ? readOnly : null),
      metrics,
      logger,
    });

    const json = jest.fn();
    const res = { status: jest.fn().mockReturnValue({ json }), json };
    const next = jest.fn();

    await mw({ headers: { 'x-workspace-id': 'ws_1' } }, res, next);
    expect(res.status).toHaveBeenCalledWith(401);

    await mw({ headers: { 'x-user-id': 'usr_viewer', 'x-workspace-id': 'ws_1' } }, res, next);
    expect(res.status).toHaveBeenCalledWith(403);

    await mw({ headers: { 'x-user-id': 'usr_owner', 'x-workspace-id': 'ws_ro' } }, res, next);
    expect(res.status).toHaveBeenCalledWith(409);

    const okReq = { headers: { 'x-user-id': 'usr_owner', 'x-workspace-id': 'ws_1' } };
    await mw(okReq, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(getSharedWorkspaceContext(okReq)?.workspace.workspaceId).toBe('ws_1');
    expect(mw.getMetrics().allowed).toBe(1);
    expect(authorizeWorkspaceOperation(readOnly, 'usr_viewer', 'export').allowed).toBe(true);
  });
});
