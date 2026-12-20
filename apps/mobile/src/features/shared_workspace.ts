import {
  authorizeWorkspaceOperation,
  evaluateWorkspaceTransition,
  foldActiveSeatCount,
  transitionSharedWorkspace,
  type SharedWorkspace,
  type SharedWorkspaceAction,
  type SharedWorkspaceState,
  type WorkspaceMember,
  type WorkspaceMemberRole,
  type WorkspaceOperation,
  type WorkspaceTransitionContext,
  type WorkspaceTransitionEvaluation,
} from '../../../../backend/src/middleware/shared_workspace/guards';

export {
  authorizeWorkspaceOperation,
  evaluateWorkspaceTransition,
  foldActiveSeatCount,
  transitionSharedWorkspace,
  type SharedWorkspace,
  type SharedWorkspaceAction,
  type SharedWorkspaceState,
  type WorkspaceMember,
  type WorkspaceMemberRole,
  type WorkspaceOperation,
  type WorkspaceTransitionContext,
  type WorkspaceTransitionEvaluation,
};

export interface SharedWorkspaceBannerState {
  state: SharedWorkspaceState;
  canWrite: boolean;
  canManageMembers: boolean;
  canExport: boolean;
  bannerTone: 'neutral' | 'warning' | 'danger';
  bannerMessage?: string;
}

export function buildSharedWorkspaceBanner(
  workspace: SharedWorkspace,
  userId: string
): SharedWorkspaceBannerState {
  const canWrite = authorizeWorkspaceOperation(workspace, userId, 'write_subscription').allowed;
  const canManageMembers = authorizeWorkspaceOperation(workspace, userId, 'manage_members').allowed;
  const canExport = authorizeWorkspaceOperation(workspace, userId, 'export').allowed;

  if (workspace.state === 'archived') {
    return {
      state: workspace.state,
      canWrite: false,
      canManageMembers: false,
      canExport: false,
      bannerTone: 'danger',
      bannerMessage: 'This shared workspace has been archived and is permanently locked.',
    };
  }
  if (workspace.state === 'suspended') {
    return {
      state: workspace.state,
      canWrite: false,
      canManageMembers: false,
      canExport,
      bannerTone: 'danger',
      bannerMessage: workspace.suspendedReason
        ? `Workspace suspended: ${workspace.suspendedReason}`
        : 'Workspace is suspended pending review.',
    };
  }
  if (workspace.state === 'read_only') {
    return {
      state: workspace.state,
      canWrite: false,
      canManageMembers: false,
      canExport,
      bannerTone: 'warning',
      bannerMessage: 'Workspace is in read-only mode.',
    };
  }
  if (workspace.state === 'provisioning') {
    return {
      state: workspace.state,
      canWrite: false,
      canManageMembers: false,
      canExport: false,
      bannerTone: 'warning',
      bannerMessage: 'Workspace is still provisioning.',
    };
  }

  return {
    state: workspace.state,
    canWrite,
    canManageMembers,
    canExport,
    bannerTone: 'neutral',
  };
}

export function validateWorkspaceTransitionFromMobile(
  workspace: SharedWorkspace,
  action: SharedWorkspaceAction,
  ctx: WorkspaceTransitionContext
): WorkspaceTransitionEvaluation {
  return evaluateWorkspaceTransition(workspace, action, ctx);
}
