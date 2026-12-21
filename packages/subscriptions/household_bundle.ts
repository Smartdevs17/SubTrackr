/**
 * Household bundle validation with content-length ceilings (issue #2507).
 *
 * The route reader caps raw bytes before parsing; this module caps the
 * canonical representation as well, so whitespace padding cannot smuggle a
 * larger bundle past the declared `Content-Length`. It also pins the owner,
 * role and membership rules that a household import must satisfy.
 */

import { canonicalPayload } from './ledger_entry';

export const HOUSEHOLD_BUNDLE_VERSION = 1;
export const HOUSEHOLD_BUNDLE_HEADER = 'x-household-bundle';
export const DEFAULT_MAX_HOUSEHOLD_BUNDLE_BYTES = 256 * 1024;
export const MAX_HOUSEHOLD_BUNDLE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_HOUSEHOLD_MEMBERS = 8;
export const MAX_HOUSEHOLD_MEMBERS = 16;
export const HOUSEHOLD_ROLES = ['owner', 'admin', 'member', 'viewer'] as const;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type HouseholdRole = (typeof HOUSEHOLD_ROLES)[number];

export type HouseholdBundleIssueCode =
  | 'INVALID_INPUT'
  | 'MISSING_FIELD'
  | 'INVALID_MEMBER'
  | 'MEMBER_LIMIT_EXCEEDED'
  | 'DUPLICATE_MEMBER'
  | 'MISSING_OWNER'
  | 'OWNER_MISMATCH'
  | 'INVALID_ROLE'
  | 'INVALID_EMAIL'
  | 'INVALID_SUBSCRIPTION'
  | 'INVALID_CURRENCY'
  | 'CONTENT_LENGTH_INVALID'
  | 'CONTENT_LENGTH_EXCEEDED'
  | 'CONTENT_LENGTH_MISMATCH'
  | 'SIZE_EXCEEDED';

export interface HouseholdBundleIssue {
  code: HouseholdBundleIssueCode;
  field: string;
  message: string;
}

export interface HouseholdMember {
  id: string;
  email?: string;
  role: string;
  subscriptions?: string[];
}

export interface HouseholdBundleInput {
  householdId: string;
  ownerId: string;
  members: HouseholdMember[];
  currency?: string;
  metadata?: Record<string, string>;
}

export interface NormalizedHouseholdBundle extends HouseholdBundleInput {
  version: number;
  members: HouseholdMember[];
}

export interface HouseholdBundleValidationOptions {
  maxBytes?: number;
  maxMembers?: number;
  declaredContentLength?: number | null;
  actualContentLength?: number;
}

export interface HouseholdBundleValidationResult {
  valid: boolean;
  issues: HouseholdBundleIssue[];
  bundle?: NormalizedHouseholdBundle;
  byteLength?: number;
}

export class HouseholdBundleValidationError extends Error {
  readonly issues: HouseholdBundleIssue[];

  constructor(issues: HouseholdBundleIssue[]) {
    super(issues.map((issue) => issue.message).join('; '));
    this.name = 'HouseholdBundleValidationError';
    this.issues = issues;
  }
}

function issue(
  code: HouseholdBundleIssueCode,
  field: string,
  message: string,
): HouseholdBundleIssue {
  return { code, field, message };
}

/** Strict HTTP Content-Length parser: no decimals, negatives or duplicate values. */
export function parseContentLength(value: string | string[] | number | undefined): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  const header = Array.isArray(value) ? (value.length === 1 ? value[0] : null) : value;
  if (typeof header !== 'string' || !/^\d+$/.test(header.trim())) {
    return null;
  }
  return Number(header.trim());
}

function validateMembers(
  members: HouseholdMember[],
  ownerId: string,
  maxMembers: number,
  issues: HouseholdBundleIssue[],
): HouseholdMember[] {
  if (members.length === 0) {
    issues.push(issue('MISSING_FIELD', 'members', 'At least one member is required'));
    return [];
  }
  if (members.length > maxMembers) {
    issues.push(
      issue('MEMBER_LIMIT_EXCEEDED', 'members', `At most ${maxMembers} members are allowed`),
    );
  }
  const seenIds = new Set<string>();
  const seenEmails = new Set<string>();
  let ownerCount = 0;

  for (let index = 0; index < members.length; index += 1) {
    const member = members[index];
    const field = `members[${index}]`;
    if (!member || typeof member !== 'object' || Array.isArray(member)) {
      issues.push(issue('INVALID_MEMBER', field, 'Member must be an object'));
      continue;
    }
    if (typeof member.id !== 'string' || member.id.trim().length === 0) {
      issues.push(issue('INVALID_MEMBER', `${field}.id`, 'Member id is required'));
    } else if (seenIds.has(member.id)) {
      issues.push(issue('DUPLICATE_MEMBER', `${field}.id`, 'Member id is duplicated'));
    } else {
      seenIds.add(member.id);
    }
    if (!HOUSEHOLD_ROLES.includes(member.role as HouseholdRole)) {
      issues.push(issue('INVALID_ROLE', `${field}.role`, 'Member role is invalid'));
    } else if (member.role === 'owner') {
      ownerCount += 1;
    }
    if (member.email !== undefined) {
      const email = member.email.trim().toLowerCase();
      if (email.length > 254 || !EMAIL_PATTERN.test(email)) {
        issues.push(issue('INVALID_EMAIL', `${field}.email`, 'Member email is invalid'));
      } else if (seenEmails.has(email)) {
        issues.push(issue('DUPLICATE_MEMBER', `${field}.email`, 'Member email is duplicated'));
      } else {
        seenEmails.add(email);
      }
    }
    if (member.subscriptions !== undefined) {
      if (!Array.isArray(member.subscriptions)) {
        issues.push(
          issue('INVALID_SUBSCRIPTION', `${field}.subscriptions`, 'Subscriptions must be an array'),
        );
      } else if (
        member.subscriptions.some(
          (subscription) => typeof subscription !== 'string' || subscription.trim().length === 0,
        )
      ) {
        issues.push(
          issue(
            'INVALID_SUBSCRIPTION',
            `${field}.subscriptions`,
            'Subscription ids must be strings',
          ),
        );
      }
    }
  }

  if (ownerCount !== 1) {
    issues.push(issue('MISSING_OWNER', 'members', 'Exactly one owner is required'));
  } else if (!members.some((member) => member?.id === ownerId && member.role === 'owner')) {
    issues.push(issue('OWNER_MISMATCH', 'ownerId', 'The owner must match the bundle ownerId'));
  }
  return members;
}

export function validateHouseholdBundle(
  input: unknown,
  options: HouseholdBundleValidationOptions = {},
): HouseholdBundleValidationResult {
  const issues: HouseholdBundleIssue[] = [];
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_HOUSEHOLD_BUNDLE_BYTES;
  const maxMembers = options.maxMembers ?? DEFAULT_MAX_HOUSEHOLD_MEMBERS;

  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return {
      valid: false,
      issues: [issue('INVALID_INPUT', 'input', 'Household bundle must be an object')],
    };
  }
  const bundle = input as HouseholdBundleInput;
  if (typeof bundle.householdId !== 'string' || bundle.householdId.trim().length === 0) {
    issues.push(issue('MISSING_FIELD', 'householdId', 'householdId is required'));
  }
  if (typeof bundle.ownerId !== 'string' || bundle.ownerId.trim().length === 0) {
    issues.push(issue('MISSING_FIELD', 'ownerId', 'ownerId is required'));
  }
  if (!Array.isArray(bundle.members)) {
    issues.push(issue('INVALID_INPUT', 'members', 'members must be an array'));
  } else {
    validateMembers(bundle.members, bundle.ownerId, maxMembers, issues);
  }
  if (bundle.currency !== undefined && !/^[A-Z]{3}$/.test(bundle.currency)) {
    issues.push(issue('INVALID_CURRENCY', 'currency', 'currency must be a three-letter code'));
  }
  if (
    bundle.metadata !== undefined &&
    (typeof bundle.metadata !== 'object' || Array.isArray(bundle.metadata))
  ) {
    issues.push(issue('INVALID_INPUT', 'metadata', 'metadata must be an object'));
  }

  const declared = options.declaredContentLength;
  if (declared !== undefined) {
    if (declared === null || !Number.isSafeInteger(declared) || declared < 0) {
      issues.push(issue('CONTENT_LENGTH_INVALID', 'content-length', 'Content-Length is invalid'));
    } else if (declared > maxBytes) {
      issues.push(
        issue('CONTENT_LENGTH_EXCEEDED', 'content-length', `Bundle exceeds ${maxBytes} bytes`),
      );
    } else if (
      options.actualContentLength !== undefined &&
      options.actualContentLength !== declared
    ) {
      issues.push(
        issue('CONTENT_LENGTH_MISMATCH', 'content-length', 'Content-Length does not match body'),
      );
    }
  }

  if (issues.length > 0) {
    return { valid: false, issues };
  }

  const normalized: NormalizedHouseholdBundle = {
    version: HOUSEHOLD_BUNDLE_VERSION,
    householdId: bundle.householdId,
    ownerId: bundle.ownerId,
    members: [...bundle.members]
      .map((member) => ({
        ...member,
        ...(member.email ? { email: member.email.trim().toLowerCase() } : {}),
        subscriptions: [...new Set(member.subscriptions ?? [])].sort(),
      }))
      .sort((left, right) => left.id.localeCompare(right.id)),
    ...(bundle.currency ? { currency: bundle.currency } : {}),
    ...(bundle.metadata ? { metadata: { ...bundle.metadata } } : {}),
  };
  const byteLength = Buffer.byteLength(canonicalPayload(normalized), 'utf8');
  if (byteLength > maxBytes) {
    return {
      valid: false,
      issues: [issue('SIZE_EXCEEDED', 'input', `Bundle exceeds ${maxBytes} bytes`)],
      byteLength,
    };
  }
  return { valid: true, issues: [], bundle: normalized, byteLength };
}

export function assertHouseholdBundle(
  input: unknown,
  options: HouseholdBundleValidationOptions = {},
): { bundle: NormalizedHouseholdBundle; byteLength: number } {
  const result = validateHouseholdBundle(input, options);
  if (!result.valid || !result.bundle || result.byteLength === undefined) {
    throw new HouseholdBundleValidationError(result.issues);
  }
  return { bundle: result.bundle, byteLength: result.byteLength };
}
