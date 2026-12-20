export type SharedWorkspaceState =
  | 'provisioning'
  | 'active'
  | 'read_only'
  | 'suspended'
  | 'archived';

export type WorkspaceMemberRole = 'owner' | 'admin' | 'editor' | 'viewer';

export type WorkspaceMemberStatus = 'invited' | 'active' | 'suspended' | 'removed';

export type WorkspaceOperation =
  | 'read'
  | 'write_subscription'
  | 'manage_members'
  | 'manage_billing'
  | 'export'
  | 'delete_workspace';

export type SharedWorkspaceAction =
  | 'ACTIVATE'
  | 'ENTER_READ_ONLY'
  | 'RESUME_ACTIVE'
  | 'SUSPEND'
  | 'ARCHIVE'
  | 'ROTATE_OWNER';

export interface WorkspaceMember {
  userId: string;
  role: WorkspaceMemberRole;
  status: WorkspaceMemberStatus;
  joinedAt?: string;
}

export interface SharedWorkspaceAuditEntry {
  action: SharedWorkspaceAction;
  fromState: SharedWorkspaceState;
  toState: SharedWorkspaceState;
  actorId: string;
  reason?: string;
  at: string;
  version: number;
}

export interface SharedWorkspace {
  workspaceId: string;
  name: string;
  ownerId: string;
  state: SharedWorkspaceState;
  seatLimit: number;
  billingDelinquent: boolean;
  pendingSettlements: number;
  members: WorkspaceMember[];
  version: number;
  createdAt: string;
  updatedAt: string;
  suspendedReason?: string;
  archivedAt?: string;
  history: SharedWorkspaceAuditEntry[];
}

export interface WorkspaceTransitionContext {
  actorId: string;
  actorKind?: 'member' | 'billing_system' | 'platform_admin';
  reason?: string;
  newOwnerId?: string;
  billingDelinquentCleared?: boolean;
  forceArchive?: boolean;
  expectedVersion?: number;
  nowIso?: string;
}

export interface WorkspaceTransitionEvaluation {
  allowed: boolean;
  fromState: SharedWorkspaceState;
  toState?: SharedWorkspaceState;
  errorCode?: SharedWorkspaceErrorCode;
  message?: string;
}

export interface WorkspaceAuthorizationResult {
  allowed: boolean;
  statusCode: 200 | 401 | 403 | 404 | 409;
  code?: SharedWorkspaceErrorCode;
  reason?: string;
  workspaceState?: SharedWorkspaceState;
  actorRole?: WorkspaceMemberRole;
}

export type SharedWorkspaceErrorCode =
  | 'INVALID_WORKSPACE'
  | 'ILLEGAL_TRANSITION'
  | 'STALE_VERSION'
  | 'UNAUTHORIZED_ACTOR'
  | 'SEAT_LIMIT_EXCEEDED'
  | 'OWNER_REQUIRED'
  | 'BILLING_DELINQUENT'
  | 'PENDING_SETTLEMENTS'
  | 'REASON_REQUIRED'
  | 'MEMBER_NOT_ACTIVE'
  | 'INSUFFICIENT_ROLE'
  | 'WORKSPACE_STATE_BLOCKED'
  | 'WORKSPACE_NOT_FOUND'
  | 'MISSING_IDENTITY';

export class SharedWorkspaceGuardError extends Error {
  readonly code: SharedWorkspaceErrorCode;

  constructor(code: SharedWorkspaceErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'SharedWorkspaceGuardError';
  }
}

export interface SharedWorkspaceLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface SharedWorkspaceMetrics {
  increment(name: string, value?: number, tags?: Record<string, string>): void;
}

export interface SharedWorkspaceObservability {
  logger?: SharedWorkspaceLogger;
  metrics?: SharedWorkspaceMetrics;
  onTransition?: (entry: SharedWorkspaceAuditEntry, workspace: SharedWorkspace) => void;
}

export interface WorkspaceRequestLike {
  headers?: Record<string, string | string[] | undefined>;
  params?: Record<string, string | undefined>;
  user?: { id?: string; userId?: string };
  sharedWorkspace?: SharedWorkspaceContext;
}

export interface WorkspaceResponseLike {
  status(code: number): WorkspaceResponseLike;
  json(body: unknown): void;
}

export type WorkspaceNextLike = (err?: unknown) => void;

export interface SharedWorkspaceContext {
  workspace: SharedWorkspace;
  member?: WorkspaceMember;
  userId: string;
  operation: WorkspaceOperation;
}

export interface SharedWorkspaceMiddlewareMetrics {
  allowed: number;
  denied: number;
  byCode: Record<string, number>;
}

export interface SharedWorkspaceMiddlewareOptions extends SharedWorkspaceObservability {
  loadWorkspace: (
    workspaceId: string,
    req: WorkspaceRequestLike
  ) => Promise<SharedWorkspace | null> | SharedWorkspace | null;
  operation: WorkspaceOperation;
  resolveWorkspaceId?: (req: WorkspaceRequestLike) => string | undefined;
  resolveUserId?: (req: WorkspaceRequestLike) => string | undefined;
  allowPlatformAdminBypass?: boolean;
}
