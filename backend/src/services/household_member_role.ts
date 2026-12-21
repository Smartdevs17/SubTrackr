/**
 * Household member role validation for abuse-report intake.
 *
 * Ensures only household members with an allowed role can open an abuse report
 * against a household resource. Role checks are pure and injectable so the
 * middleware and service share one policy.
 */

export const HOUSEHOLD_MEMBER_ROLES = ['owner', 'admin', 'member', 'viewer'] as const;
export type HouseholdMemberRole = (typeof HOUSEHOLD_MEMBER_ROLES)[number];

export const ABUSE_REPORT_ALLOWED_ROLES: readonly HouseholdMemberRole[] = ['owner', 'admin', 'member'];

export type HouseholdRoleErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_A_MEMBER'
  | 'ROLE_DENIED'
  | 'HOUSEHOLD_MISMATCH'
  | 'SOURCE_ERROR';

export class HouseholdMemberRoleError extends Error {
  readonly code: HouseholdRoleErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: HouseholdRoleErrorCode,
    message: string,
    details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = 'HouseholdMemberRoleError';
    this.code = code;
    this.details = details;
  }
}

export interface HouseholdMembership {
  readonly userId: string;
  readonly householdId: string;
  readonly role: HouseholdMemberRole | string;
  readonly joinedAtMs?: number;
}

export interface HouseholdMembershipSource {
  findMembership(userId: string, householdId: string): Promise<HouseholdMembership | null>;
}

export interface AbuseReportIntakeInput {
  readonly reporterId: string;
  readonly householdId: string;
  readonly subject: string;
  readonly description: string;
  readonly category: string;
  readonly idempotencyKey: string;
  readonly reporterIp?: string;
}

export interface AbuseReportIntakeResult {
  readonly accepted: boolean;
  readonly reportId: string;
  readonly role: string;
  readonly householdId: string;
  readonly triageLabels: string[];
  readonly createdAt: string;
}

export interface HouseholdRoleDecision {
  readonly allowed: boolean;
  readonly code: HouseholdRoleErrorCode | 'ALLOWED';
  readonly role?: string;
  readonly message?: string;
}

export interface HouseholdRoleEvent {
  readonly type: 'allowed' | 'denied' | 'intake';
  readonly userId: string;
  readonly householdId: string;
  readonly role?: string;
  readonly code?: string;
  readonly at: string;
}

export interface HouseholdRoleMetrics {
  evaluated: number;
  allowed: number;
  denied: number;
  intakeAccepted: number;
  byCode: Record<string, number>;
}

export interface HouseholdMemberRoleServiceOptions {
  source: HouseholdMembershipSource;
  allowedRoles?: readonly string[];
  now?: () => number;
  generateId?: (prefix: string) => string;
  onEvent?: (event: HouseholdRoleEvent) => void;
  onMetrics?: (metrics: HouseholdRoleMetrics) => void;
  logger?: {
    info?(message: string, meta?: Record<string, unknown>): void;
    warn?(message: string, meta?: Record<string, unknown>): void;
  };
}

function isRole(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function normalizeHouseholdRole(role: string): string {
  return role.trim().toLowerCase();
}

export function evaluateHouseholdMemberRole(
  membership: HouseholdMembership | null | undefined,
  expectedHouseholdId: string,
  allowedRoles: readonly string[] = ABUSE_REPORT_ALLOWED_ROLES,
): HouseholdRoleDecision {
  if (
    typeof expectedHouseholdId !== 'string' ||
    expectedHouseholdId.length === 0 ||
    !Array.isArray(allowedRoles) ||
    allowedRoles.length === 0
  ) {
    return { allowed: false, code: 'INVALID_INPUT', message: 'Household role check is misconfigured' };
  }
  if (!membership) {
    return { allowed: false, code: 'NOT_A_MEMBER', message: 'Caller is not a member of this household' };
  }
  if (membership.householdId !== expectedHouseholdId) {
    return {
      allowed: false,
      code: 'HOUSEHOLD_MISMATCH',
      message: 'Membership household does not match the abuse-report target',
    };
  }
  if (!isRole(membership.role)) {
    return { allowed: false, code: 'INVALID_INPUT', message: 'Membership role is missing' };
  }
  const role = normalizeHouseholdRole(membership.role);
  const allowed = allowedRoles.map(normalizeHouseholdRole);
  if (!allowed.includes(role)) {
    return {
      allowed: false,
      code: 'ROLE_DENIED',
      role,
      message: `Role '${role}' is not permitted to submit household abuse reports`,
    };
  }
  return { allowed: true, code: 'ALLOWED', role };
}

function defaultGenerateId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function deriveTriageLabels(input: AbuseReportIntakeInput): string[] {
  const labels = new Set<string>(['household']);
  const haystack = `${input.subject} ${input.description}`.toLowerCase();
  if (haystack.includes('fraud') || haystack.includes('chargeback')) {
    labels.add('fraud');
  }
  if (haystack.includes('harass') || haystack.includes('abuse')) {
    labels.add('safety');
  }
  if (input.category) {
    labels.add(normalizeHouseholdRole(input.category));
  }
  return Array.from(labels);
}

export function createHouseholdMemberRoleService(options: HouseholdMemberRoleServiceOptions) {
  const allowedRoles = options.allowedRoles ?? ABUSE_REPORT_ALLOWED_ROLES;
  const now = options.now ?? Date.now;
  const generateId = options.generateId ?? defaultGenerateId;
  let metrics: HouseholdRoleMetrics = {
    evaluated: 0,
    allowed: 0,
    denied: 0,
    intakeAccepted: 0,
    byCode: {},
  };

  const snap = (): HouseholdRoleMetrics => ({ ...metrics, byCode: { ...metrics.byCode } });
  const bump = (code: string): void => {
    metrics.byCode[code] = (metrics.byCode[code] ?? 0) + 1;
  };

  async function assertRole(userId: string, householdId: string): Promise<HouseholdRoleDecision> {
    if (typeof userId !== 'string' || userId.length === 0) {
      return { allowed: false, code: 'INVALID_INPUT', message: 'userId is required' };
    }
    let membership: HouseholdMembership | null;
    try {
      membership = await options.source.findMembership(userId, householdId);
    } catch (error) {
      options.logger?.warn?.('[household-member-role] membership source failed', {
        userId,
        householdId,
        error: error instanceof Error ? error.message : 'unknown',
      });
      throw new HouseholdMemberRoleError('SOURCE_ERROR', 'Failed to resolve household membership', {
        userId,
        householdId,
      });
    }
    const decision = evaluateHouseholdMemberRole(membership, householdId, allowedRoles);
    metrics.evaluated += 1;
    if (decision.allowed) {
      metrics.allowed += 1;
      bump('ALLOWED');
    } else {
      metrics.denied += 1;
      bump(decision.code);
    }
    options.onEvent?.({
      type: decision.allowed ? 'allowed' : 'denied',
      userId,
      householdId,
      role: decision.role,
      code: decision.code,
      at: new Date(now()).toISOString(),
    });
    options.onMetrics?.(snap());
    return decision;
  }

  return {
    assertRole,
    async intakeAbuseReport(input: AbuseReportIntakeInput): Promise<AbuseReportIntakeResult> {
      if (
        !input ||
        typeof input.reporterId !== 'string' ||
        typeof input.householdId !== 'string' ||
        typeof input.subject !== 'string' ||
        input.subject.trim().length === 0 ||
        typeof input.description !== 'string' ||
        input.description.trim().length === 0 ||
        typeof input.category !== 'string' ||
        typeof input.idempotencyKey !== 'string' ||
        input.idempotencyKey.length === 0
      ) {
        throw new HouseholdMemberRoleError('INVALID_INPUT', 'Abuse-report intake payload is incomplete');
      }

      const decision = await assertRole(input.reporterId, input.householdId);
      if (!decision.allowed) {
        throw new HouseholdMemberRoleError(
          decision.code === 'ALLOWED' ? 'ROLE_DENIED' : decision.code,
          decision.message ?? 'Household role validation failed',
          { householdId: input.householdId, role: decision.role },
        );
      }

      const createdAt = new Date(now()).toISOString();
      const result: AbuseReportIntakeResult = {
        accepted: true,
        reportId: generateId('abuse'),
        role: decision.role as string,
        householdId: input.householdId,
        triageLabels: deriveTriageLabels(input),
        createdAt,
      };
      metrics.intakeAccepted += 1;
      bump('INTAKE');
      options.onEvent?.({
        type: 'intake',
        userId: input.reporterId,
        householdId: input.householdId,
        role: decision.role,
        at: createdAt,
      });
      options.onMetrics?.(snap());
      options.logger?.info?.('[household-member-role] abuse report accepted', {
        reportId: result.reportId,
        householdId: result.householdId,
        role: result.role,
        labels: result.triageLabels,
      });
      return result;
    },
    getMetrics: snap,
    resetMetrics() {
      metrics = { evaluated: 0, allowed: 0, denied: 0, intakeAccepted: 0, byCode: {} };
    },
  };
}

export type HouseholdMemberRoleService = ReturnType<typeof createHouseholdMemberRoleService>;
