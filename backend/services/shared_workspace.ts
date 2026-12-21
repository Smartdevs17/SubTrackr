/**
 * Shared Workspace — backend service for managing shared workspaces and
 * role-based access control.
 *
 * Workspaces allow multiple tenants/users to collaborate on shared
 * subscription data. Each workspace has an owner and members with roles
 * (owner, admin, member, viewer). The service is backed by PostgreSQL via
 * the shared connection pool and emits structured logs for observability.
 */

import { Pool } from 'pg';
import { logger } from './shared/logging';

export type WorkspaceRole = 'owner' | 'admin' | 'member' | 'viewer';

export interface Workspace {
  id: string;
  name: string;
  owner_id: string;
  member_count: number;
  created_at: Date;
}

export interface WorkspaceMember {
  user_id: string;
  workspace_id: string;
  role: WorkspaceRole;
  joined_at: Date;
}

const VALID_ROLES: WorkspaceRole[] = ['owner', 'admin', 'member', 'viewer'];

export class SharedWorkspaceService {
  constructor(private readonly pool: Pool) {}

  /** Create a new workspace with the given owner. */
  async createWorkspace(name: string, ownerId: string): Promise<Workspace> {
    const client = await this.pool.connect();
    try {
      const workspaceRes = await client.query(
        `INSERT INTO workspaces (name, owner_id)
         VALUES ($1, $2)
         RETURNING id, name, owner_id, created_at`,
        [name, ownerId]
      );
      const workspace = workspaceRes.rows[0];

      // Add owner as a member
      await client.query(
        `INSERT INTO workspace_members (workspace_id, user_id, role)
         VALUES ($1, $2, 'owner')`,
        [workspace.id, ownerId]
      );

      logger.info('Workspace created', {
        workspaceId: workspace.id,
        ownerId,
        name,
      });

      return {
        id: workspace.id,
        name: workspace.name,
        owner_id: workspace.owner_id,
        member_count: 1,
        created_at: new Date(workspace.created_at),
      };
    } finally {
      client.release();
    }
  }

  /** Get a workspace by ID. */
  async getWorkspace(workspaceId: string): Promise<Workspace | null> {
    const res = await this.pool.query(
      `SELECT w.id, w.name, w.owner_id, w.created_at,
              COUNT(wm.user_id) AS member_count
       FROM workspaces w
       LEFT JOIN workspace_members wm ON wm.workspace_id = w.id
       WHERE w.id = $1
       GROUP BY w.id, w.name, w.owner_id, w.created_at`,
      [workspaceId]
    );
    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    return {
      id: row.id,
      name: row.name,
      owner_id: row.owner_id,
      member_count: parseInt(row.member_count, 10),
      created_at: new Date(row.created_at),
    };
  }

  /** List workspaces a user is a member of. */
  async listUserWorkspaces(userId: string): Promise<Workspace[]> {
    const res = await this.pool.query(
      `SELECT w.id, w.name, w.owner_id, w.created_at,
              COUNT(wm2.user_id) AS member_count
       FROM workspaces w
       INNER JOIN workspace_members wm ON wm.workspace_id = w.id AND wm.user_id = $1
       LEFT JOIN workspace_members wm2 ON wm2.workspace_id = w.id
       GROUP BY w.id, w.name, w.owner_id, w.created_at`,
      [userId]
    );
    return res.rows.map((row) => ({
      id: row.id,
      name: row.name,
      owner_id: row.owner_id,
      member_count: parseInt(row.member_count, 10),
      created_at: new Date(row.created_at),
    }));
  }

  /** Add a member to a workspace. */
  async addMember(
    workspaceId: string,
    userId: string,
    role: WorkspaceRole = 'member',
    actorId: string = '',
  ): Promise<WorkspaceMember> {
    if (!VALID_ROLES.includes(role)) {
      throw new Error(`Invalid role: ${role}`);
    }

    const client = await this.pool.connect();
    try {
      // Verify workspace exists
      const wsRes = await client.query('SELECT id FROM workspaces WHERE id = $1', [workspaceId]);
      if (wsRes.rows.length === 0) {
        throw new Error(`Workspace ${workspaceId} not found`);
      }

      await client.query(
        `INSERT INTO workspace_members (workspace_id, user_id, role)
         VALUES ($1, $2, $3)
         ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = $3`,
        [workspaceId, userId, role]
      );

      logger.info('Workspace member added', {
        workspaceId,
        userId,
        role,
        actorId,
      });

      return { user_id: userId, workspace_id: workspaceId, role, joined_at: new Date() };
    } finally {
      client.release();
    }
  }

  /** Remove a member from a workspace. Owners cannot be removed. */
  async removeMember(workspaceId: string, userId: string, actorId: string = ''): Promise<void> {
    const client = await this.pool.connect();
    try {
      // Check if user is the owner
      const wsRes = await client.query('SELECT owner_id FROM workspaces WHERE id = $1', [workspaceId]);
      if (wsRes.rows.length === 0) {
        throw new Error(`Workspace ${workspaceId} not found`);
      }
      if (wsRes.rows[0].owner_id === userId) {
        throw new Error('Cannot remove workspace owner');
      }

      await client.query(
        'DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = $2',
        [workspaceId, userId]
      );

      logger.info('Workspace member removed', {
        workspaceId,
        userId,
        actorId,
      });
    } finally {
      client.release();
    }
  }

  /** Get a member's role in a workspace. */
  async getMemberRole(workspaceId: string, userId: string): Promise<WorkspaceRole | null> {
    const res = await this.pool.query(
      'SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2',
      [workspaceId, userId]
    );
    if (res.rows.length === 0) return null;
    return res.rows[0].role as WorkspaceRole;
  }

  /** Check if a user has one of the allowed roles in a workspace. */
  async userHasRole(
    workspaceId: string,
    userId: string,
    allowedRoles: WorkspaceRole[],
  ): Promise<boolean> {
    const role = await this.getMemberRole(workspaceId, userId);
    return role !== null && allowedRoles.includes(role);
  }
}
