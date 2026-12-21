import { authorizeWorkspaceOperation, findWorkspaceMember } from './guards';
import type {
  SharedWorkspaceContext,
  SharedWorkspaceMiddlewareMetrics,
  SharedWorkspaceMiddlewareOptions,
  WorkspaceNextLike,
  WorkspaceRequestLike,
  WorkspaceResponseLike,
} from './types';

function freshMetrics(): SharedWorkspaceMiddlewareMetrics {
  return { allowed: 0, denied: 0, byCode: {} };
}

function getHeaderValue(req: WorkspaceRequestLike, name: string): string | undefined {
  const headers = req.headers ?? {};
  const raw = headers[name.toLowerCase()] ?? headers[name];
  return Array.isArray(raw) ? raw[0] : raw;
}

function sendErrorResponse(
  res: WorkspaceResponseLike,
  status: number,
  code: string,
  message: string,
  requestId: string
): void {
  res.status(status).json({
    success: false,
    error: { code, message },
    meta: {
      timestamp: new Date().toISOString(),
      requestId,
      apiVersion: 1,
    },
  });
}

export function getSharedWorkspaceContext(
  req: WorkspaceRequestLike
): SharedWorkspaceContext | undefined {
  return req.sharedWorkspace;
}

export function createSharedWorkspaceMiddleware(options: SharedWorkspaceMiddlewareOptions) {
  let metrics = freshMetrics();

  const recordDenied = (code: string, workspaceId?: string, userId?: string) => {
    metrics.denied += 1;
    metrics.byCode[code] = (metrics.byCode[code] ?? 0) + 1;
    options.metrics?.increment('shared_workspace.middleware.denied_total', 1, {
      code,
      operation: options.operation,
    });
    options.logger?.warn('shared_workspace.middleware.denied', {
      code,
      operation: options.operation,
      workspaceId,
      userId,
    });
  };

  const handler = async (
    req: WorkspaceRequestLike,
    res: WorkspaceResponseLike,
    next: WorkspaceNextLike
  ): Promise<void> => {
    const requestId = getHeaderValue(req, 'x-request-id') ?? 'workspace-req';
    const userId =
      options.resolveUserId?.(req) ??
      req.user?.id ??
      req.user?.userId ??
      getHeaderValue(req, 'x-user-id');

    if (!userId || userId.trim().length === 0) {
      recordDenied('MISSING_IDENTITY');
      sendErrorResponse(res, 401, 'MISSING_IDENTITY', 'Authenticated user required', requestId);
      return;
    }

    const workspaceId =
      options.resolveWorkspaceId?.(req) ??
      req.params?.workspaceId ??
      getHeaderValue(req, 'x-workspace-id');

    if (!workspaceId || workspaceId.trim().length === 0) {
      recordDenied('WORKSPACE_NOT_FOUND', undefined, userId);
      sendErrorResponse(res, 404, 'WORKSPACE_NOT_FOUND', 'Workspace id is required', requestId);
      return;
    }

    let workspace = null;
    try {
      workspace = await options.loadWorkspace(workspaceId.trim(), req);
    } catch (err) {
      next(err);
      return;
    }

    if (!workspace) {
      recordDenied('WORKSPACE_NOT_FOUND', workspaceId, userId);
      sendErrorResponse(res, 404, 'WORKSPACE_NOT_FOUND', 'Workspace not found', requestId);
      return;
    }

    const isPlatformAdmin =
      options.allowPlatformAdminBypass === true &&
      getHeaderValue(req, 'x-platform-admin') === 'true';

    const authz = authorizeWorkspaceOperation(workspace, userId.trim(), options.operation, {
      isPlatformAdmin,
    });

    if (!authz.allowed) {
      const code = authz.code ?? 'INSUFFICIENT_ROLE';
      recordDenied(code, workspace.workspaceId, userId);
      sendErrorResponse(
        res,
        authz.statusCode,
        code,
        authz.reason ?? 'Workspace operation denied',
        requestId
      );
      return;
    }

    const member = findWorkspaceMember(workspace, userId.trim());
    req.sharedWorkspace = {
      workspace,
      member,
      userId: userId.trim(),
      operation: options.operation,
    };
    metrics.allowed += 1;
    options.metrics?.increment('shared_workspace.middleware.allowed_total', 1, {
      operation: options.operation,
      state: workspace.state,
    });
    next();
  };

  return Object.assign(handler, {
    getMetrics: (): SharedWorkspaceMiddlewareMetrics => ({
      ...metrics,
      byCode: { ...metrics.byCode },
    }),
    resetMetrics: (): void => {
      metrics = freshMetrics();
    },
  });
}
