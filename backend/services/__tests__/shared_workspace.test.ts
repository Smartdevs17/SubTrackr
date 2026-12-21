import { Pool } from 'pg';
import { SharedWorkspaceService, type WorkspaceRole } from '../shared_workspace';

// Minimal mock of pg.Pool client interface
function makeMockClient(queries: Record<string, any[]>): any {
  const rowsByQuery: Record<string, any[]> = {};
  for (const [key, rows] of Object.entries(queries)) {
    rowsByQuery[key] = rows;
  }
  return {
    query: jest.fn((sql: string, params?: any[]) => {
      // Normalise the SQL for lookup (collapse whitespace)
      const normalized = sql.replace(/\s+/g, ' ').trim();
      // Find a matching key
      for (const [key, rows] of Object.entries(rowsByQuery)) {
        if (normalized.includes(key.replace(/\s+/g, ' ').trim())) {
          return Promise.resolve({ rows, rowCount: rows.length });
        }
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    }),
    release: jest.fn(),
  };
}

function makeMockPool(queries: Record<string, any[]>): Pool {
  return {
    connect: jest.fn().mockResolvedValue(makeMockClient(queries)),
    query: jest.fn(),
    end: jest.fn(),
  } as unknown as Pool;
}

describe('SharedWorkspaceService (backend)', () => {
  const workspaceRow = {
    id: 'ws-1',
    name: 'Test Workspace',
    owner_id: 'user-1',
    created_at: '2024-01-15T10:00:00Z',
  };

  describe('createWorkspace', () => {
    it('creates a workspace and adds the owner as a member', async () => {
      const pool = makeMockPool({
        'INSERT INTO workspaces': [workspaceRow],
        "INSERT INTO workspace_members": [],
      });
      const svc = new SharedWorkspaceService(pool);
      const ws = await svc.createWorkspace('Test Workspace', 'user-1');
      expect(ws.name).toBe('Test Workspace');
      expect(ws.owner_id).toBe('user-1');
      expect(ws.member_count).toBe(1);
    });
  });

  describe('getWorkspace', () => {
    it('returns a workspace by id', async () => {
      const pool = makeMockPool({
        'SELECT w.id, w.name, w.owner_id': [workspaceRow],
      });
      const svc = new SharedWorkspaceService(pool);
      const ws = await svc.getWorkspace('ws-1');
      expect(ws).not.toBeNull();
      expect(ws?.id).toBe('ws-1');
    });

    it('returns null when workspace not found', async () => {
      const pool = makeMockPool({
        'SELECT w.id, w.name, w.owner_id': [],
      });
      const svc = new SharedWorkspaceService(pool);
      const ws = await svc.getWorkspace('nonexistent');
      expect(ws).toBeNull();
    });
  });

  describe('listUserWorkspaces', () => {
    it('returns workspaces the user is a member of', async () => {
      const pool = makeMockPool({
        'INNER JOIN workspace_members wm': [workspaceRow],
      });
      const svc = new SharedWorkspaceService(pool);
      const workspaces = await svc.listUserWorkspaces('user-1');
      expect(workspaces).toHaveLength(1);
      expect(workspaces[0].id).toBe('ws-1');
    });
  });

  describe('addMember', () => {
    it('adds a member with the given role', async () => {
      const pool = makeMockPool({
        'SELECT id FROM workspaces': [{ id: 'ws-1' }],
        'INSERT INTO workspace_members': [],
      });
      const svc = new SharedWorkspaceService(pool);
      const member = await svc.addMember('ws-1', 'user-2', 'admin', 'user-1');
      expect(member.user_id).toBe('user-2');
      expect(member.role).toBe('admin');
    });

    it('throws on invalid role', async () => {
      const pool = makeMockPool({});
      const svc = new SharedWorkspaceService(pool);
      await expect(svc.addMember('ws-1', 'user-2', 'invalid' as WorkspaceRole)).rejects.toThrow(
        'Invalid role'
      );
    });

    it('throws when workspace not found', async () => {
      const pool = makeMockPool({
        'SELECT id FROM workspaces': [],
      });
      const svc = new SharedWorkspaceService(pool);
      await expect(svc.addMember('nonexistent', 'user-2')).rejects.toThrow('not found');
    });
  });

  describe('removeMember', () => {
    it('removes a non-owner member', async () => {
      const pool = makeMockPool({
        'SELECT owner_id FROM workspaces': [{ owner_id: 'user-1' }],
        'DELETE FROM workspace_members': [],
      });
      const svc = new SharedWorkspaceService(pool);
      await svc.removeMember('ws-1', 'user-2', 'user-1');
    });

    it('throws when removing the owner', async () => {
      const pool = makeMockPool({
        'SELECT owner_id FROM workspaces': [{ owner_id: 'user-1' }],
      });
      const svc = new SharedWorkspaceService(pool);
      await expect(svc.removeMember('ws-1', 'user-1')).rejects.toThrow('Cannot remove workspace owner');
    });
  });

  describe('getMemberRole', () => {
    it('returns the member role', async () => {
      const pool = makeMockPool({
        'SELECT role FROM workspace_members': [{ role: 'admin' }],
      });
      const svc = new SharedWorkspaceService(pool);
      const role = await svc.getMemberRole('ws-1', 'user-2');
      expect(role).toBe('admin');
    });

    it('returns null when not a member', async () => {
      const pool = makeMockPool({
        'SELECT role FROM workspace_members': [],
      });
      const svc = new SharedWorkspaceService(pool);
      const role = await svc.getMemberRole('ws-1', 'user-3');
      expect(role).toBeNull();
    });
  });

  describe('userHasRole', () => {
    it('returns true when user has an allowed role', async () => {
      const pool = makeMockPool({
        'SELECT role FROM workspace_members': [{ role: 'admin' }],
      });
      const svc = new SharedWorkspaceService(pool);
      const hasRole = await svc.userHasRole('ws-1', 'user-2', ['owner', 'admin']);
      expect(hasRole).toBe(true);
    });

    it('returns false when user does not have an allowed role', async () => {
      const pool = makeMockPool({
        'SELECT role FROM workspace_members': [{ role: 'member' }],
      });
      const svc = new SharedWorkspaceService(pool);
      const hasRole = await svc.userHasRole('ws-1', 'user-2', ['owner', 'admin']);
      expect(hasRole).toBe(false);
    });
  });
});
