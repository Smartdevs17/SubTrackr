import {
  SharedWorkspaceGuardError,
  type SharedWorkspace,
  type SharedWorkspaceAction,
  type SharedWorkspaceAuditEntry,
  type SharedWorkspaceObservability,
  type SharedWorkspaceState,
  type WorkspaceAuthorizationResult,
  type WorkspaceMember,
  type WorkspaceMemberRole,
  type WorkspaceOperation,
  type WorkspaceTransitionContext,
  type WorkspaceTransitionEvaluation,
} from './types';

export const SHARED_WORKSPACE_TRANSITION_MATRIX: Record<
  SharedWorkspaceState,
  Partial<Record<SharedWorkspaceAction, SharedWorkspaceState>>
> = {
  provisioning: {
    ACTIVATE: 'active',
    ARCHIVE: 'archived',
  },
  active: {
    ENTER_READ_ONLY: 'read_only',
    SUSPEND: 'suspended',
    ARCHIVE: 'archived',
    ROTATE_OWNER: 'active',
  },
  read_only: {
    RESUME_ACTIVE: 'active',
    SUSPEND: 'suspended',
    ARCHIVE: 'archived',
    ROTATE_OWNER: 'read_only',
  },
  suspended: {
    RESUME_ACTIVE: 'active',
    ENTER_READ_ONLY: 'read_only',
    ARCHIVE: 'archived',
    ROTATE_OWNER: 'suspended',
  },
  archived: {},
};

const ROLE_OPERATION_MATRIX: Record<WorkspaceMemberRole, ReadonlySet<WorkspaceOperation>> = {
  owner: new Set([
    'read',
    'write_subscription',
    'manage_members',
    'manage_billing',
    'export',
    'delete_workspace',
  ]),
  admin: new Set(['read', 'write_subscription', 'manage_members', 'manage_billing', 'export']),
  editor: new Set(['read', 'write_subscription', 'export']),
  viewer: new Set(['read', 'export']),
};

export function foldActiveSeatCount(workspace: SharedWorkspace): number {
  return workspace.members.filter((m) => m.status === 'active' || m.status === 'invited').length;
}

export function findWorkspaceMember(
  workspace: SharedWorkspace,
  userId: string
): WorkspaceMember | undefined {
  return workspace.members.find((m) => m.userId === userId);
}

export function canPerformWorkspaceTransition(
  state: SharedWorkspaceState,
  action: SharedWorkspaceAction
): boolean {
  return SHARED_WORKSPACE_TRANSITION_MATRIX[state][action] !== undefined;
}

export function evaluateWorkspaceTransition(
  workspace: SharedWorkspace,
  action: SharedWorkspaceAction,
  ctx: WorkspaceTransitionContext
): WorkspaceTransitionEvaluation {
  const fromState = workspace.state;
  const toState = SHARED_WORKSPACE_TRANSITION_MATRIX[fromState][action];

  if (!toState) {
    return {
      allowed: false,
      fromState,
      errorCode: 'ILLEGAL_TRANSITION',
      message: `Action ${action} is not valid from workspace state ${fromState}`,
    };
  }

  if (!ctx.actorId || ctx.actorId.trim().length === 0) {
    return {
      allowed: false,
      fromState,
      errorCode: 'UNAUTHORIZED_ACTOR',
      message: 'actorId is required',
    };
  }

  if (ctx.expectedVersion !== undefined && ctx.expectedVersion !== workspace.version) {
    return {
      allowed: false,
      fromState,
      errorCode: 'STALE_VERSION',
      message: `Expected workspace version ${ctx.expectedVersion}, found ${workspace.version}`,
    };
  }

  const actorKind = ctx.actorKind ?? 'member';
  const member = actorKind === 'member' ? findWorkspaceMember(workspace, ctx.actorId) : undefined;
  if (actorKind === 'member' && (!member || member.status !== 'active')) {
    return {
      allowed: false,
      fromState,
      errorCode: 'UNAUTHORIZED_ACTOR',
      message: 'Actor must be an active workspace member',
    };
  }

  if (action === 'ACTIVATE') {
    const activeOwner = workspace.members.some(
      (m) => m.userId === workspace.ownerId && m.role === 'owner' && m.status === 'active'
    );
    if (!activeOwner) {
      return {
        allowed: false,
        fromState,
        errorCode: 'OWNER_REQUIRED',
        message: 'Workspace activation requires an active owner member',
      };
    }
    if (foldActiveSeatCount(workspace) > workspace.seatLimit) {
      return {
        allowed: false,
        fromState,
        errorCode: 'SEAT_LIMIT_EXCEEDED',
        message: 'Active and invited seats exceed workspace seatLimit',
      };
    }
  }

  if (action === 'SUSPEND') {
    const canSuspend =
      actorKind === 'billing_system' ||
      actorKind === 'platform_admin' ||
      member?.role === 'owner';
    if (!canSuspend) {
      return {
        allowed: false,
        fromState,
        errorCode: 'UNAUTHORIZED_ACTOR',
        message: 'Only owner, billing system, or platform admin can suspend workspace',
      };
    }
    if (!ctx.reason || ctx.reason.trim().length === 0) {
      return {
        allowed: false,
        fromState,
        errorCode: 'REASON_REQUIRED',
        message: 'A non-empty reason is required to suspend a workspace',
      };
    }
  }

  if (action === 'RESUME_ACTIVE') {
    const canResume =
      actorKind === 'billing_system' ||
      actorKind === 'platform_admin' ||
      member?.role === 'owner' ||
      member?.role === 'admin';
    if (!canResume) {
      return {
        allowed: false,
        fromState,
        errorCode: 'UNAUTHORIZED_ACTOR',
        message: 'Only owner, admin, billing system, or platform admin can resume workspace',
      };
    }
    if (workspace.billingDelinquent && ctx.billingDelinquentCleared !== true) {
      return {
        allowed: false,
        fromState,
        errorCode: 'BILLING_DELINQUENT',
        message: 'Cannot resume workspace until billing delinquency is cleared',
      };
    }
  }

  if (action === 'ARCHIVE') {
    const isOwnerOrAdmin = actorKind === 'platform_admin' || member?.role === 'owner';
    if (!isOwnerOrAdmin) {
      return {
        allowed: false,
        fromState,
        errorCode: 'UNAUTHORIZED_ACTOR',
        message: 'Only the workspace owner or platform admin can archive a workspace',
      };
    }
    if (!ctx.reason || ctx.reason.trim().length === 0) {
      return {
        allowed: false,
        fromState,
        errorCode: 'REASON_REQUIRED',
        message: 'A non-empty reason is required to archive a workspace',
      };
    }
    if (workspace.pendingSettlements > 0 && ctx.forceArchive !== true) {
      return {
        allowed: false,
        fromState,
        errorCode: 'PENDING_SETTLEMENTS',
        message: 'Workspace has pending settlements and cannot be archived without forceArchive',
      };
    }
  }

  if (action === 'ROTATE_OWNER') {
    const canRotate = actorKind === 'platform_admin' || member?.role === 'owner';
    if (!canRotate) {
      return {
        allowed: false,
        fromState,
        errorCode: 'UNAUTHORIZED_ACTOR',
        message: 'Only the current owner or platform admin can rotate ownership',
      };
    }
    if (!ctx.newOwnerId || ctx.newOwnerId.trim().length === 0) {
      return {
        allowed: false,
        fromState,
        errorCode: 'OWNER_REQUIRED',
        message: 'newOwnerId is required for ROTATE_OWNER',
      };
    }
    const target = findWorkspaceMember(workspace, ctx.newOwnerId.trim());
    if (!target || target.status !== 'active') {
      return {
        allowed: false,
        fromState,
        errorCode: 'MEMBER_NOT_ACTIVE',
        message: 'New owner must already be an active workspace member',
      };
    }
  }

  return {
    allowed: true,
    fromState,
    toState,
  };
}

export function transitionSharedWorkspace(
  workspace: SharedWorkspace,
  action: SharedWorkspaceAction,
  ctx: WorkspaceTransitionContext,
  observability: SharedWorkspaceObservability = {}
): SharedWorkspace {
  const evaluation = evaluateWorkspaceTransition(workspace, action, ctx);
  if (!evaluation.allowed || !evaluation.toState) {
    observability.metrics?.increment('shared_workspace.transition.denied_total', 1, {
      action,
      fromState: workspace.state,
      code: evaluation.errorCode ?? 'UNKNOWN',
    });
    observability.logger?.warn('shared_workspace.transition.denied', {
      workspaceId: workspace.workspaceId,
      action,
      fromState: workspace.state,
      code: evaluation.errorCode,
      message: evaluation.message,
    });
    throw new SharedWorkspaceGuardError(
      evaluation.errorCode ?? 'ILLEGAL_TRANSITION',
      evaluation.message ?? 'Workspace transition rejected'
    );
  }

  const nowIso = ctx.nowIso ?? new Date().toISOString();
  const nextVersion = workspace.version + 1;
  const toState = evaluation.toState;

  let nextOwnerId = workspace.ownerId;
  let nextMembers = workspace.members.map((m) => ({ ...m }));
  if (action === 'ROTATE_OWNER' && ctx.newOwnerId) {
    const newOwnerId = ctx.newOwnerId.trim();
    nextMembers = nextMembers.map((m) => {
      if (m.userId === workspace.ownerId && m.role === 'owner') {
        return { ...m, role: 'admin' as const };
      }
      if (m.userId === newOwnerId) {
        return { ...m, role: 'owner' as const };
      }
      return m;
    });
    nextOwnerId = newOwnerId;
  }

  const entry: SharedWorkspaceAuditEntry = {
    action,
    fromState: workspace.state,
    toState,
    actorId: ctx.actorId.trim(),
    ...(ctx.reason ? { reason: ctx.reason.trim() } : {}),
    at: nowIso,
    version: nextVersion,
  };

  const nextWorkspace: SharedWorkspace = {
    ...workspace,
    ownerId: nextOwnerId,
    members: nextMembers,
    state: toState,
    billingDelinquent:
      action === 'RESUME_ACTIVE' && ctx.billingDelinquentCleared
        ? false
        : workspace.billingDelinquent,
    updatedAt: nowIso,
    version: nextVersion,
    suspendedReason:
      action === 'SUSPEND'
        ? ctx.reason?.trim()
        : toState === 'active'
          ? undefined
          : workspace.suspendedReason,
    archivedAt: toState === 'archived' ? nowIso : workspace.archivedAt,
    history: [...workspace.history, entry],
  };

  observability.metrics?.increment('shared_workspace.transition.applied_total', 1, {
    action,
    fromState: workspace.state,
    toState,
  });
  observability.logger?.info('shared_workspace.transition.applied', {
    workspaceId: nextWorkspace.workspaceId,
    action,
    fromState: workspace.state,
    toState,
    version: nextVersion,
  });
  observability.onTransition?.(entry, nextWorkspace);
  return nextWorkspace;
}

export function authorizeWorkspaceOperation(
  workspace: SharedWorkspace,
  userId: string,
  operation: WorkspaceOperation,
  options: { isPlatformAdmin?: boolean } = {}
): WorkspaceAuthorizationResult {
  if (workspace.state === 'archived') {
    return {
      allowed: false,
      statusCode: 409,
      code: 'WORKSPACE_STATE_BLOCKED',
      reason: 'Archived workspaces reject all operations',
      workspaceState: workspace.state,
    };
  }

  if (workspace.state === 'suspended' && operation !== 'read') {
    return {
      allowed: false,
      statusCode: 409,
      code: 'WORKSPACE_STATE_BLOCKED',
      reason: 'Suspended workspaces allow read-only inspection only',
      workspaceState: workspace.state,
    };
  }

  if (
    workspace.state === 'provisioning' &&
    operation !== 'read' &&
    operation !== 'manage_billing'
  ) {
    return {
      allowed: false,
      statusCode: 409,
      code: 'WORKSPACE_STATE_BLOCKED',
      reason: 'Provisioning workspaces cannot run subscription mutations yet',
      workspaceState: workspace.state,
    };
  }

  if (workspace.state === 'read_only' && operation !== 'read' && operation !== 'export') {
    return {
      allowed: false,
      statusCode: 409,
      code: 'WORKSPACE_STATE_BLOCKED',
      reason: `Operation ${operation} is blocked while workspace is read_only`,
      workspaceState: workspace.state,
    };
  }

  if (options.isPlatformAdmin) {
    return {
      allowed: true,
      statusCode: 200,
      workspaceState: workspace.state,
    };
  }

  const member = findWorkspaceMember(workspace, userId);
  if (!member || member.status !== 'active') {
    return {
      allowed: false,
      statusCode: 403,
      code: 'MEMBER_NOT_ACTIVE',
      reason: 'Active workspace membership is required',
      workspaceState: workspace.state,
    };
  }

  if (!ROLE_OPERATION_MATRIX[member.role].has(operation)) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'INSUFFICIENT_ROLE',
      reason: `Role ${member.role} cannot perform ${operation}`,
      workspaceState: workspace.state,
      actorRole: member.role,
    };
  }

  return {
    allowed: true,
    statusCode: 200,
    workspaceState: workspace.state,
    actorRole: member.role,
  };
}
