import {
  auditWeeklyDigest,
  createWeeklyDigestAuditor,
  DEFAULT_DIGEST_CEILINGS,
  DIGEST_DENIAL_MESSAGES,
  enforceDigestCeilings,
  utf8ByteLength,
  type DigestAuditDecision,
  type DigestCeilings,
  type DigestDenialCode,
  type DigestSection,
  type WeeklyDigestDraft,
} from '../../../../ml-service/app/weekly_digest';

export {
  auditWeeklyDigest,
  createWeeklyDigestAuditor,
  DEFAULT_DIGEST_CEILINGS,
  DIGEST_DENIAL_MESSAGES,
  enforceDigestCeilings,
  utf8ByteLength,
  type DigestAuditDecision,
  type DigestCeilings,
  type DigestDenialCode,
  type DigestSection,
  type WeeklyDigestDraft,
};

export interface WeeklyDigestFormValues {
  weekStart: string;
  currency: string;
  summary?: string;
  sections: DigestSection[];
}

export interface WeeklyDigestValidation {
  allowed: boolean;
  codes: DigestDenialCode[];
  message?: string;
  bodyBytes: number;
}

export function buildWeeklyDigestDraft(
  values: WeeklyDigestFormValues,
  userId: string,
): WeeklyDigestDraft {
  return {
    userId,
    weekStart: values.weekStart,
    currency: values.currency,
    sections: values.sections,
    ...(values.summary === undefined ? {} : { summary: values.summary }),
  };
}

export function validateWeeklyDigestInput(
  draft: WeeklyDigestDraft,
  ceilings: DigestCeilings = DEFAULT_DIGEST_CEILINGS,
  now: number = Date.now(),
): WeeklyDigestValidation {
  const decision: DigestAuditDecision = auditWeeklyDigest(draft, ceilings, now);
  return {
    allowed: decision.allowed,
    codes: decision.codes,
    bodyBytes: decision.bodyBytes,
    ...(decision.allowed ? {} : { message: DIGEST_DENIAL_MESSAGES[decision.code as DigestDenialCode] }),
  };
}
