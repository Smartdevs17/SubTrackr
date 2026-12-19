import {
  recordInvitationDecision,
  validateTeamInvitation,
  type InvitationIssue,
  type InvitationLogEntry,
  type TeamInvitationInput,
  type TeamInvitationLog,
  type TeamInvitationRecord,
} from '../../../../backend/prisma/team_invitation';

const DAY_MS = 24 * 60 * 60 * 1000;

const FIELD_BY_CODE: Record<string, string> = {
  INVALID_INPUT: 'form',
  MISSING_FIELD: 'email',
  INVALID_EMAIL: 'email',
  SELF_INVITE: 'email',
  DUPLICATE_MEMBER: 'email',
  INVALID_ROLE: 'role',
  INSUFFICIENT_PERMISSION: 'role',
  SEAT_LIMIT_EXCEEDED: 'team',
  INVALID_EXPIRY: 'expiresInDays',
};

export interface TeamInvitationFormValues {
  email: string;
  role: string;
  teamId: string;
  invitedBy: string;
  invitedByRole?: string;
  expiresInDays?: number;
  seatsUsed?: number;
  seatLimit?: number;
  existingEmails?: string[];
}

export interface TeamInvitationFormResult {
  valid: boolean;
  fieldErrors: Record<string, string>;
  issues: InvitationIssue[];
}

export type InvitationSubmission =
  | { ok: true; invitation: TeamInvitationRecord; entry: InvitationLogEntry }
  | { ok: false; fieldErrors: Record<string, string>; issues: InvitationIssue[] };

export interface InvitationFormEvent {
  type: 'accepted' | 'rejected';
  teamId: string;
  reasonCodes: string[];
  at: string;
}

export interface InvitationFormMetrics {
  accepted: number;
  rejected: number;
}

export interface InvitationSubmissionOptions {
  now?: number;
  id?: string;
  onEvent?: (event: InvitationFormEvent) => void;
}

export function buildInvitationRequest(
  values: TeamInvitationFormValues,
  now: number = Date.now()
): TeamInvitationInput {
  return {
    email: values.email,
    role: values.role,
    teamId: values.teamId,
    invitedBy: values.invitedBy,
    ...(values.invitedByRole === undefined ? {} : { invitedByRole: values.invitedByRole }),
    ...(values.expiresInDays === undefined
      ? {}
      : { expiresAt: now + values.expiresInDays * DAY_MS }),
    ...(values.seatsUsed === undefined ? {} : { seatsUsed: values.seatsUsed }),
    ...(values.seatLimit === undefined ? {} : { seatLimit: values.seatLimit }),
    ...(values.existingEmails === undefined ? {} : { existingEmails: values.existingEmails }),
  };
}

export function validateTeamInvitationForm(
  values: TeamInvitationFormValues,
  now: number = Date.now()
): TeamInvitationFormResult {
  const result = validateTeamInvitation(buildInvitationRequest(values, now), { now });
  const fieldErrors: Record<string, string> = {};
  for (const issue of result.issues) {
    const field = FIELD_BY_CODE[issue.code] ?? 'form';
    if (!fieldErrors[field]) {
      fieldErrors[field] = issue.message;
    }
  }
  return { valid: result.valid, fieldErrors, issues: result.issues };
}

export function createInvitationSubmission(
  values: TeamInvitationFormValues,
  log: TeamInvitationLog,
  options: InvitationSubmissionOptions = {}
): InvitationSubmission {
  const now = options.now ?? Date.now();
  const emit = (type: InvitationFormEvent['type'], reasonCodes: string[]): void => {
    options.onEvent?.({
      type,
      teamId: values.teamId ?? 'unknown',
      reasonCodes,
      at: new Date(now).toISOString(),
    });
  };

  const form = validateTeamInvitationForm(values, now);
  if (!form.valid) {
    emit(
      'rejected',
      form.issues.map((item) => item.code)
    );
    return { ok: false, fieldErrors: form.fieldErrors, issues: form.issues };
  }
  const result = recordInvitationDecision(log, buildInvitationRequest(values, now), {
    now,
    id: options.id,
  });
  if (!result.invitation) {
    emit(
      'rejected',
      result.issues.map((item) => item.code)
    );
    return { ok: false, fieldErrors: form.fieldErrors, issues: result.issues };
  }
  emit('accepted', []);
  return { ok: true, invitation: result.invitation, entry: result.entry };
}

export function createInvitationFormController(
  log: TeamInvitationLog,
  options: InvitationSubmissionOptions = {}
) {
  let metrics: InvitationFormMetrics = { accepted: 0, rejected: 0 };
  return {
    submit(values: TeamInvitationFormValues, now?: number): InvitationSubmission {
      const result = createInvitationSubmission(values, log, { ...options, now });
      metrics = {
        accepted: metrics.accepted + (result.ok ? 1 : 0),
        rejected: metrics.rejected + (result.ok ? 0 : 1),
      };
      return result;
    },
    getMetrics(): InvitationFormMetrics {
      return { ...metrics };
    },
    resetMetrics(): void {
      metrics = { accepted: 0, rejected: 0 };
    },
  };
}
