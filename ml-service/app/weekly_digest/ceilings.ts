/**
 * Content-length ceilings for weekly digest payloads.
 *
 * Caps digest sections and the rendered body so a hostile or runaway
 * categorisation result cannot inflate notification payloads unboundedly.
 */

export const WEEKLY_DIGEST_VERSION = 1;

export const DEFAULT_DIGEST_CEILINGS = Object.freeze({
  /** Maximum UTF-8 bytes for the full rendered digest body. */
  maxBodyBytes: 48 * 1024,
  /** Maximum UTF-8 bytes for a single section body. */
  maxSectionBytes: 8 * 1024,
  /** Maximum number of sections in one digest. */
  maxSections: 12,
  /** Maximum UTF-8 bytes for a section title. */
  maxTitleBytes: 256,
  /** Maximum items listed inside a section. */
  maxItemsPerSection: 40,
});

export type DigestCeilings = {
  readonly maxBodyBytes: number;
  readonly maxSectionBytes: number;
  readonly maxTitleBytes: number;
  readonly maxSections: number;
  readonly maxItemsPerSection: number;
};

export type DigestItem = {
  readonly id: string;
  readonly label: string;
  readonly amountCents?: number;
};

export type DigestSection = {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly items?: readonly DigestItem[];
};

export type WeeklyDigestDraft = {
  readonly userId: string;
  readonly weekStart: string;
  readonly currency: string;
  readonly sections: readonly DigestSection[];
  readonly summary?: string;
};

export type DigestDenialCode =
  | 'INVALID_INPUT'
  | 'TOO_MANY_SECTIONS'
  | 'TITLE_TOO_LARGE'
  | 'SECTION_TOO_LARGE'
  | 'TOO_MANY_ITEMS'
  | 'BODY_TOO_LARGE'
  | 'SUMMARY_TOO_LARGE';

export const DIGEST_DENIAL_MESSAGES: Record<DigestDenialCode, string> = {
  INVALID_INPUT: 'The weekly digest draft is incomplete or malformed',
  TOO_MANY_SECTIONS: 'The weekly digest has too many sections',
  TITLE_TOO_LARGE: 'A digest section title exceeds the length ceiling',
  SECTION_TOO_LARGE: 'A digest section body exceeds the length ceiling',
  TOO_MANY_ITEMS: 'A digest section lists too many items',
  BODY_TOO_LARGE: 'The rendered weekly digest exceeds the body length ceiling',
  SUMMARY_TOO_LARGE: 'The digest summary exceeds the length ceiling',
};

export type DigestAuditDecision = {
  readonly allowed: boolean;
  readonly code: DigestDenialCode | 'ALLOWED';
  readonly codes: DigestDenialCode[];
  readonly messages: string[];
  readonly bodyBytes: number;
  readonly truncatedSections: number;
  readonly evaluatedAt: number;
};

export type DigestAuditEvent = {
  readonly type: 'allowed' | 'denied' | 'truncated';
  readonly userId: string;
  readonly weekStart: string;
  readonly codes: DigestDenialCode[];
  readonly bodyBytes: number;
  readonly at: string;
  readonly durationMs: number;
};

export type DigestAuditMetrics = {
  evaluated: number;
  allowed: number;
  denied: number;
  truncated: number;
  rejectedBytes: number;
};

export type DigestLogger = {
  info?(message: string, meta?: Record<string, unknown>): void;
  warn?(message: string, meta?: Record<string, unknown>): void;
};

export function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function collectCodes(
  draft: WeeklyDigestDraft | null | undefined,
  ceilings: DigestCeilings,
): { codes: DigestDenialCode[]; bodyBytes: number } {
  const codes: DigestDenialCode[] = [];
  if (
    draft === null ||
    draft === undefined ||
    typeof draft !== 'object' ||
    !isNonEmptyString(draft.userId) ||
    !isNonEmptyString(draft.weekStart) ||
    !isNonEmptyString(draft.currency) ||
    !Array.isArray(draft.sections)
  ) {
    return { codes: ['INVALID_INPUT'], bodyBytes: 0 };
  }

  if (draft.sections.length > ceilings.maxSections) {
    codes.push('TOO_MANY_SECTIONS');
  }

  if (draft.summary !== undefined) {
    if (typeof draft.summary !== 'string') {
      codes.push('INVALID_INPUT');
    } else if (utf8ByteLength(draft.summary) > ceilings.maxSectionBytes) {
      codes.push('SUMMARY_TOO_LARGE');
    }
  }

  let bodyBytes = draft.summary ? utf8ByteLength(draft.summary) : 0;
  for (const section of draft.sections) {
    if (
      section === null ||
      typeof section !== 'object' ||
      !isNonEmptyString(section.id) ||
      !isNonEmptyString(section.title) ||
      typeof section.body !== 'string'
    ) {
      codes.push('INVALID_INPUT');
      continue;
    }
    if (utf8ByteLength(section.title) > ceilings.maxTitleBytes) {
      codes.push('TITLE_TOO_LARGE');
    }
    if (utf8ByteLength(section.body) > ceilings.maxSectionBytes) {
      codes.push('SECTION_TOO_LARGE');
    }
    const items = section.items ?? [];
    if (!Array.isArray(items) || items.length > ceilings.maxItemsPerSection) {
      codes.push('TOO_MANY_ITEMS');
    }
    bodyBytes += utf8ByteLength(section.title) + utf8ByteLength(section.body);
    for (const item of items) {
      if (
        item === null ||
        typeof item !== 'object' ||
        !isNonEmptyString(item.id) ||
        !isNonEmptyString(item.label)
      ) {
        codes.push('INVALID_INPUT');
        continue;
      }
      bodyBytes += utf8ByteLength(item.label);
    }
  }

  if (bodyBytes > ceilings.maxBodyBytes) {
    codes.push('BODY_TOO_LARGE');
  }

  return { codes: Array.from(new Set(codes)), bodyBytes };
}

export function auditWeeklyDigest(
  draft: WeeklyDigestDraft | null | undefined,
  ceilings: DigestCeilings = DEFAULT_DIGEST_CEILINGS,
  now: number = Date.now(),
): DigestAuditDecision {
  const { codes, bodyBytes } = collectCodes(draft, ceilings);
  const allowed = codes.length === 0;
  return {
    allowed,
    code: allowed ? 'ALLOWED' : codes[0],
    codes,
    messages: codes.map((code) => DIGEST_DENIAL_MESSAGES[code]),
    bodyBytes,
    truncatedSections: 0,
    evaluatedAt: now,
  };
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (utf8ByteLength(value) <= maxBytes) {
    return value;
  }
  let end = Math.min(value.length, maxBytes);
  while (end > 0 && utf8ByteLength(value.slice(0, end)) > maxBytes) {
    end -= 1;
  }
  return value.slice(0, end);
}

/**
 * Returns a digest that respects every ceiling. Oversized content is truncated
 * rather than rejected when `mode` is `truncate`; `reject` leaves the draft
 * unchanged and reports denials via the audit decision.
 */
export function enforceDigestCeilings(
  draft: WeeklyDigestDraft,
  ceilings: DigestCeilings = DEFAULT_DIGEST_CEILINGS,
  mode: 'truncate' | 'reject' = 'truncate',
  now: number = Date.now(),
): { draft: WeeklyDigestDraft; decision: DigestAuditDecision } {
  const initial = auditWeeklyDigest(draft, ceilings, now);
  if (mode === 'reject' || initial.allowed) {
    return { draft, decision: initial };
  }

  const sections = draft.sections
    .slice(0, ceilings.maxSections)
    .map((section) => {
      const items = (section.items ?? [])
        .slice(0, ceilings.maxItemsPerSection)
        .map((item) => ({
          id: item.id,
          label: truncateUtf8(item.label, ceilings.maxTitleBytes),
          ...(item.amountCents === undefined ? {} : { amountCents: item.amountCents }),
        }));
      return {
        id: section.id,
        title: truncateUtf8(section.title, ceilings.maxTitleBytes),
        body: truncateUtf8(section.body, ceilings.maxSectionBytes),
        ...(items.length === 0 ? {} : { items }),
      };
    });

  let summary =
    draft.summary === undefined
      ? undefined
      : truncateUtf8(draft.summary, ceilings.maxSectionBytes);

  let candidate: WeeklyDigestDraft = {
    userId: draft.userId,
    weekStart: draft.weekStart,
    currency: draft.currency,
    sections,
    ...(summary === undefined ? {} : { summary }),
  };

  // Drop trailing sections until the body fits the global ceiling.
  let truncatedSections = Math.max(0, draft.sections.length - sections.length);
  while (sections.length > 0) {
    const decision = auditWeeklyDigest(candidate, ceilings, now);
    if (decision.allowed || !decision.codes.includes('BODY_TOO_LARGE')) {
      return {
        draft: candidate,
        decision: {
          ...decision,
          allowed: decision.codes.length === 0,
          truncatedSections,
          code: decision.codes.length === 0 ? 'ALLOWED' : decision.codes[0],
        },
      };
    }
    sections.pop();
    truncatedSections += 1;
    candidate = {
      userId: draft.userId,
      weekStart: draft.weekStart,
      currency: draft.currency,
      sections: [...sections],
      ...(summary === undefined ? {} : { summary }),
    };
  }

  if (summary !== undefined) {
    summary = truncateUtf8(summary, Math.min(ceilings.maxSectionBytes, ceilings.maxBodyBytes));
  }
  candidate = {
    userId: draft.userId,
    weekStart: draft.weekStart,
    currency: draft.currency,
    sections: [],
    ...(summary === undefined ? {} : { summary }),
  };
  const decision = auditWeeklyDigest(candidate, ceilings, now);
  return {
    draft: candidate,
    decision: { ...decision, truncatedSections, allowed: decision.codes.length === 0 },
  };
}

export function createWeeklyDigestAuditor(options: {
  ceilings?: DigestCeilings;
  now?: () => number;
  onEvent?: (event: DigestAuditEvent) => void;
  onMetrics?: (metrics: DigestAuditMetrics) => void;
  logger?: DigestLogger;
} = {}) {
  const ceilings = options.ceilings ?? DEFAULT_DIGEST_CEILINGS;
  const now = options.now ?? Date.now;
  let metrics: DigestAuditMetrics = {
    evaluated: 0,
    allowed: 0,
    denied: 0,
    truncated: 0,
    rejectedBytes: 0,
  };

  const snapshot = (): DigestAuditMetrics => ({ ...metrics });

  return {
    audit(draft: WeeklyDigestDraft, mode: 'truncate' | 'reject' = 'truncate') {
      const started = now();
      const result = enforceDigestCeilings(draft, ceilings, mode, started);
      metrics.evaluated += 1;
      if (result.decision.allowed) {
        metrics.allowed += 1;
      } else {
        metrics.denied += 1;
        metrics.rejectedBytes += result.decision.bodyBytes;
      }
      if (result.decision.truncatedSections > 0) {
        metrics.truncated += 1;
      }
      const event: DigestAuditEvent = {
        type: result.decision.truncatedSections > 0
          ? 'truncated'
          : result.decision.allowed
            ? 'allowed'
            : 'denied',
        userId: draft.userId,
        weekStart: draft.weekStart,
        codes: result.decision.codes,
        bodyBytes: result.decision.bodyBytes,
        at: new Date(started).toISOString(),
        durationMs: Math.max(0, now() - started),
      };
      options.onEvent?.(event);
      options.onMetrics?.(snapshot());
      if (!result.decision.allowed) {
        options.logger?.warn?.('[weekly-digest] ceiling denied digest', {
          userId: draft.userId,
          codes: result.decision.codes,
          bodyBytes: result.decision.bodyBytes,
        });
      }
      return result;
    },
    getMetrics: snapshot,
    resetMetrics() {
      metrics = { evaluated: 0, allowed: 0, denied: 0, truncated: 0, rejectedBytes: 0 };
    },
    getCeilings: () => ({ ...ceilings }),
  };
}
