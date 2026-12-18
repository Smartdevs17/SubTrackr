import { randomUUID } from 'crypto';
import { canonicalJson, sha256Hex } from '../../ml-service/app/canonical_json';

export const INVITATION_GENESIS_HASH = '0'.repeat(64);
export const DEFAULT_INVITATION_TTL_DAYS = 7;
export const MAX_INVITATION_TTL_DAYS = 30;
export const INVITATION_ROLES = ['admin', 'manager', 'member', 'viewer'] as const;

export type TeamInvitationRole = (typeof INVITATION_ROLES)[number] | 'owner';
export type InvitationStatus = 'pending' | 'accepted' | 'revoked' | 'expired';
export type InvitationIssueCode =
  | 'INVALID_INPUT'
  | 'INVALID_EMAIL'
  | 'INVALID_ROLE'
  | 'MISSING_FIELD'
  | 'SELF_INVITE'
  | 'DUPLICATE_MEMBER'
  | 'SEAT_LIMIT_EXCEEDED'
  | 'INSUFFICIENT_PERMISSION'
  | 'INVALID_EXPIRY';

export interface TeamInvitationInput {
  email: string;
  role: string;
  teamId: string;
  invitedBy: string;
  invitedByRole?: string;
  expiresAt?: Date | string | number;
  seatsUsed?: number;
  seatLimit?: number;
  existingEmails?: string[];
}

export interface TeamInvitationRecord {
  id: string;
  email: string;
  role: string;
  teamId: string;
  invitedBy: string;
  status: InvitationStatus;
  createdAt: number;
  expiresAt: number;
}

export interface InvitationIssue {
  code: InvitationIssueCode;
  field: string;
  message: string;
}

export interface InvitationValidationResult {
  valid: boolean;
  issues: InvitationIssue[];
  email?: string;
  expiresAt?: number;
}

export interface ValidationContext {
  now?: number;
}

export class TeamInvitationValidationError extends Error {
  readonly issues: InvitationIssue[];

  constructor(issues: InvitationIssue[]) {
    super(issues.map((issue) => issue.message).join('; '));
    this.name = 'TeamInvitationValidationError';
    this.issues = issues;
  }
}

export type InvitationEventType = 'validated' | 'invited' | 'accepted' | 'revoked' | 'rejected';

export interface InvitationAuditEvent {
  id: string;
  type: InvitationEventType;
  teamId: string;
  invitationId: string;
  actorId: string;
  decision: 'allow' | 'deny';
  reasons: string[];
  timestamp: number;
}

export interface InvitationLogEntry extends InvitationAuditEvent {
  prevHash: string;
  hash: string;
}

export interface InvitationLogAppendOptions {
  now?: number;
  id?: string;
}

export interface InvitationLogVerification {
  valid: boolean;
  firstInvalidIndex: number | null;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DAY_MS = 24 * 60 * 60 * 1000;

function issue(code: InvitationIssueCode, field: string, message: string): InvitationIssue {
  return { code, field, message };
}

export function validateTeamInvitation(
  input: TeamInvitationInput,
  context: ValidationContext = {},
): InvitationValidationResult {
  const issues: InvitationIssue[] = [];
  const now = context.now ?? Date.now();

  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return {
      valid: false,
      issues: [issue('INVALID_INPUT', 'input', 'Invitation payload must be an object')],
    };
  }

  const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
  if (!email) {
    issues.push(issue('MISSING_FIELD', 'email', 'Email is required'));
  } else if (email.length > 254 || !EMAIL_PATTERN.test(email)) {
    issues.push(issue('INVALID_EMAIL', 'email', 'Email must be a valid address'));
  }

  if (typeof input.teamId !== 'string' || input.teamId.trim().length === 0) {
    issues.push(issue('MISSING_FIELD', 'teamId', 'teamId is required'));
  }
  if (typeof input.invitedBy !== 'string' || input.invitedBy.trim().length === 0) {
    issues.push(issue('MISSING_FIELD', 'invitedBy', 'invitedBy is required'));
  }
  if (!INVITATION_ROLES.includes(input.role as (typeof INVITATION_ROLES)[number])) {
    issues.push(issue('INVALID_ROLE', 'role', 'Role must be admin, manager, member or viewer'));
  }

  if (email && typeof input.invitedBy === 'string' && input.invitedBy.trim().toLowerCase() === email) {
    issues.push(issue('SELF_INVITE', 'email', 'A user cannot invite themselves'));
  }
  if (email && input.existingEmails?.some((entry) => entry.trim().toLowerCase() === email)) {
    issues.push(issue('DUPLICATE_MEMBER', 'email', 'That user already belongs to the team'));
  }

  if (input.seatLimit !== undefined && input.seatsUsed !== undefined) {
    if (input.seatLimit <= 0 || input.seatsUsed >= input.seatLimit) {
      issues.push(issue('SEAT_LIMIT_EXCEEDED', 'teamId', 'The team has no available seats'));
    }
  }

  if (input.invitedByRole !== undefined) {
    const actorRole = input.invitedByRole;
    const canInvite =
      actorRole === 'owner' ||
      actorRole === 'admin' ||
      (actorRole === 'manager' && (input.role === 'member' || input.role === 'viewer'));
    if (!canInvite) {
      issues.push(
        issue('INSUFFICIENT_PERMISSION', 'invitedByRole', 'That role cannot issue this invitation'),
      );
    }
  }

  let expiresAt: number;
  if (input.expiresAt === undefined) {
    expiresAt = now + DEFAULT_INVITATION_TTL_DAYS * DAY_MS;
  } else {
    const parsed = input.expiresAt instanceof Date ? input.expiresAt.getTime() : new Date(input.expiresAt).getTime();
    if (!Number.isFinite(parsed) || parsed <= now || parsed > now + MAX_INVITATION_TTL_DAYS * DAY_MS) {
      issues.push(
        issue(
          'INVALID_EXPIRY',
          'expiresAt',
          `Expiry must be in the future and at most ${MAX_INVITATION_TTL_DAYS} days away`,
        ),
      );
      expiresAt = now + DEFAULT_INVITATION_TTL_DAYS * DAY_MS;
    } else {
      expiresAt = parsed;
    }
  }

  return {
    valid: issues.length === 0,
    issues,
    email,
    expiresAt,
  };
}

export function createTeamInvitation(
  input: TeamInvitationInput,
  options: { now?: number; id?: string } = {},
): TeamInvitationRecord {
  const now = options.now ?? Date.now();
  const validation = validateTeamInvitation(input, { now });
  if (!validation.valid) {
    throw new TeamInvitationValidationError(validation.issues);
  }
  return {
    id: options.id ?? randomUUID(),
    email: validation.email as string,
    role: input.role,
    teamId: input.teamId.trim(),
    invitedBy: input.invitedBy.trim(),
    status: 'pending',
    createdAt: now,
    expiresAt: validation.expiresAt as number,
  };
}

export function computeInvitationHash(
  entry: Omit<InvitationLogEntry, 'hash'>,
): string {
  const withoutHash: Record<string, unknown> = { ...entry };
  delete withoutHash.hash;
  return sha256Hex(canonicalJson(withoutHash));
}

export class TeamInvitationLog {
  private entries: InvitationLogEntry[] = [];

  append(
    event: Omit<InvitationAuditEvent, 'id' | 'timestamp'> & Partial<Pick<InvitationAuditEvent, 'id' | 'timestamp'>>,
    options: InvitationLogAppendOptions = {},
  ): InvitationLogEntry {
    const timestamp = options.now ?? event.timestamp ?? Date.now();
    const prevHash = this.entries.length === 0
      ? INVITATION_GENESIS_HASH
      : this.entries[this.entries.length - 1].hash;
    const base: Omit<InvitationLogEntry, 'hash'> = {
      id: options.id ?? event.id ?? randomUUID(),
      type: event.type,
      teamId: event.teamId,
      invitationId: event.invitationId,
      actorId: event.actorId,
      decision: event.decision,
      reasons: [...event.reasons],
      timestamp,
      prevHash,
    };
    const entry: InvitationLogEntry = { ...base, hash: computeInvitationHash(base) };
    this.entries.push(entry);
    return entry;
  }

  verify(): InvitationLogVerification {
    let previous = INVITATION_GENESIS_HASH;
    for (let index = 0; index < this.entries.length; index += 1) {
      const entry = this.entries[index];
      if (entry.prevHash !== previous || computeInvitationHash(entry) !== entry.hash) {
        return { valid: false, firstInvalidIndex: index };
      }
      previous = entry.hash;
    }
    return { valid: true, firstInvalidIndex: null };
  }

  getChain(): readonly InvitationLogEntry[] {
    return this.entries;
  }

  getHead(): InvitationLogEntry | null {
    return this.entries[this.entries.length - 1] ?? null;
  }

  toJSON(): InvitationLogEntry[] {
    return this.entries.map((entry) => ({ ...entry, reasons: [...entry.reasons] }));
  }
}

export interface InvitationDecisionResult {
  invitation: TeamInvitationRecord | null;
  entry: InvitationLogEntry;
  issues: InvitationIssue[];
}

export function recordInvitationDecision(
  log: TeamInvitationLog,
  input: TeamInvitationInput,
  options: { now?: number; id?: string } = {},
): InvitationDecisionResult {
  const now = options.now ?? Date.now();
  const safeInput =
    input !== null && typeof input === 'object' && !Array.isArray(input)
      ? input
      : ({} as TeamInvitationInput);
  const validation = validateTeamInvitation(safeInput, { now });
  const invitation = validation.valid
    ? createTeamInvitation(safeInput, { now, id: options.id })
    : null;
  const invitationId =
    invitation?.id ??
    `rejected:${sha256Hex(canonicalJson({ email: safeInput.email, teamId: safeInput.teamId }))}`;
  const entry = log.append(
    {
      type: validation.valid ? 'invited' : 'rejected',
      teamId: typeof safeInput.teamId === 'string' ? safeInput.teamId : 'unknown',
      invitationId,
      actorId: typeof safeInput.invitedBy === 'string' ? safeInput.invitedBy : 'unknown',
      decision: validation.valid ? 'allow' : 'deny',
      reasons: validation.issues.map((item) => item.code),
    },
    { now },
  );
  return { invitation, entry, issues: validation.issues };
}
