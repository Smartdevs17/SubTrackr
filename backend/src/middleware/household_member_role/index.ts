import type { NextFunction, Request, Response } from 'express';
import { sendError } from '../errorEnvelope';
import {
  ABUSE_REPORT_ALLOWED_ROLES,
  createHouseholdMemberRoleService,
  evaluateHouseholdMemberRole,
  type AbuseReportIntakeInput,
  type HouseholdMemberRoleService,
  type HouseholdMembershipSource,
  type HouseholdRoleEvent,
  type HouseholdRoleMetrics,
} from '../../services/household_member_role';

export {
  ABUSE_REPORT_ALLOWED_ROLES,
  createHouseholdMemberRoleService,
  evaluateHouseholdMemberRole,
  HouseholdMemberRoleError,
  HOUSEHOLD_MEMBER_ROLES,
  type AbuseReportIntakeInput,
  type AbuseReportIntakeResult,
  type HouseholdMemberRole,
  type HouseholdMemberRoleService,
  type HouseholdMembership,
  type HouseholdMembershipSource,
  type HouseholdRoleDecision,
  type HouseholdRoleEvent,
  type HouseholdRoleMetrics,
} from '../../services/household_member_role';

export const HOUSEHOLD_ID_HEADER = 'x-household-id';

export interface HouseholdRoleContext {
  householdId: string;
  role: string;
  userId: string;
}

export interface HouseholdMemberRoleMiddlewareOptions {
  source: HouseholdMembershipSource;
  allowedRoles?: readonly string[];
  resolveUserId?: (req: Request) => string | undefined;
  resolveHouseholdId?: (req: Request) => string | undefined;
  onEvent?: (event: HouseholdRoleEvent) => void;
  onMetrics?: (metrics: HouseholdRoleMetrics) => void;
}

export type HouseholdMemberRoleMiddleware = ((
  req: Request,
  res: Response,
  next: NextFunction,
) => Promise<void>) & {
  getMetrics: () => HouseholdRoleMetrics;
  resetMetrics: () => void;
  getService: () => HouseholdMemberRoleService;
};

type RoleRequest = Request & {
  householdRole?: HouseholdRoleContext;
  user?: { id?: string; userId?: string };
  body?: Record<string, unknown>;
  params?: Record<string, string>;
};

function defaultUserId(req: Request): string | undefined {
  const typed = req as RoleRequest;
  if (typeof typed.user?.id === 'string' && typed.user.id.length > 0) {
    return typed.user.id;
  }
  if (typeof typed.user?.userId === 'string' && typed.user.userId.length > 0) {
    return typed.user.userId;
  }
  const header = req.headers?.['x-user-id'];
  const value = Array.isArray(header) ? header[0] : header;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function defaultHouseholdId(req: Request): string | undefined {
  const typed = req as RoleRequest;
  const header = req.headers?.[HOUSEHOLD_ID_HEADER];
  const fromHeader = Array.isArray(header) ? header[0] : header;
  if (typeof fromHeader === 'string' && fromHeader.length > 0) {
    return fromHeader;
  }
  if (typeof typed.params?.householdId === 'string' && typed.params.householdId.length > 0) {
    return typed.params.householdId;
  }
  if (typeof typed.body?.householdId === 'string' && typed.body.householdId.length > 0) {
    return typed.body.householdId;
  }
  return undefined;
}

export function getHouseholdRoleContext(req: Request): HouseholdRoleContext | undefined {
  return (req as RoleRequest).householdRole;
}

export function createHouseholdMemberRoleMiddleware(
  options: HouseholdMemberRoleMiddlewareOptions,
): HouseholdMemberRoleMiddleware {
  const service = createHouseholdMemberRoleService({
    source: options.source,
    allowedRoles: options.allowedRoles ?? ABUSE_REPORT_ALLOWED_ROLES,
    onEvent: options.onEvent,
    onMetrics: options.onMetrics,
  });

  const middleware = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const userId = (options.resolveUserId ?? defaultUserId)(req);
    const householdId = (options.resolveHouseholdId ?? defaultHouseholdId)(req);

    if (!userId || !householdId) {
      sendError(req, res, 400, 'userId and householdId are required for household role checks', {
        code: 'HOUSEHOLD_ROLE_INVALID_INPUT',
      });
      return;
    }

    try {
      const decision = await service.assertRole(userId, householdId);
      if (!decision.allowed) {
        const status = decision.code === 'NOT_A_MEMBER' || decision.code === 'ROLE_DENIED' ? 403 : 400;
        sendError(req, res, status, decision.message ?? 'Household role validation failed', {
          code: `HOUSEHOLD_ROLE_${decision.code}`,
          details: {
            householdId,
            ...(decision.role === undefined ? {} : { role: decision.role }),
          },
        });
        return;
      }

      (req as RoleRequest).householdRole = {
        householdId,
        role: decision.role as string,
        userId,
      };
      res.setHeader('X-Household-Role', decision.role as string);
      next();
    } catch {
      sendError(req, res, 500, 'Failed to resolve household membership', {
        code: 'HOUSEHOLD_ROLE_SOURCE_ERROR',
      });
    }
  };

  return Object.assign(middleware, {
    getMetrics: () => service.getMetrics(),
    resetMetrics: () => service.resetMetrics(),
    getService: () => service,
  });
}

/** Helper used by abuse-report routes after the middleware has attached context. */
export function buildAbuseReportIntakeFromRequest(req: Request): AbuseReportIntakeInput | null {
  const typed = req as RoleRequest;
  const context = typed.householdRole;
  const body = typed.body ?? {};
  if (!context) {
    return null;
  }
  if (
    typeof body.subject !== 'string' ||
    typeof body.description !== 'string' ||
    typeof body.category !== 'string' ||
    typeof body.idempotencyKey !== 'string'
  ) {
    return null;
  }
  return {
    reporterId: context.userId,
    householdId: context.householdId,
    subject: body.subject,
    description: body.description,
    category: body.category,
    idempotencyKey: body.idempotencyKey,
    ...(typeof body.reporterIp === 'string' ? { reporterIp: body.reporterIp } : {}),
  };
}
