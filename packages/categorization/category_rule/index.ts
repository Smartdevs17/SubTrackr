/**
 * Category rule rollout with deterministic replay (issue #2402).
 *
 * Evaluates staged-rollout categorization rules against subscription
 * transactions using a pure FNV-1a bucket hash and records canonical replay
 * snapshots so historical decisions can be replayed deterministically without
 * reading wall-clock state or external services.
 */

export const CATEGORY_RULE_SCHEMA_VERSION = 1 as const;
export type CategoryRuleSchemaVersion = typeof CATEGORY_RULE_SCHEMA_VERSION;

export type CategoryRuleErrorCode =
  | 'INVALID_CLOCK'
  | 'INVALID_INPUT'
  | 'INVALID_RULE'
  | 'INVALID_ROLLOUT'
  | 'INVALID_PREDICATE'
  | 'INVALID_SNAPSHOT';

export class CategoryRuleError extends Error {
  readonly code: CategoryRuleErrorCode;
  readonly field?: string;

  constructor(code: CategoryRuleErrorCode, message: string, field?: string) {
    super(message);
    this.name = 'CategoryRuleError';
    this.code = code;
    this.field = field;
  }
}

export interface CategoryRuleClock {
  now(): Date;
  toISOString(): string;
}

export function createCategoryRuleClock(
  source: () => Date | string | number = () => new Date()
): CategoryRuleClock {
  const now = (): Date => {
    const raw = source();
    const date =
      raw instanceof Date
        ? new Date(raw.getTime())
        : new Date(typeof raw === 'number' ? raw : String(raw));
    if (Number.isNaN(date.getTime())) {
      throw new CategoryRuleError('INVALID_CLOCK', 'category rule clock returned an invalid date');
    }
    return date;
  };
  return Object.freeze({
    now,
    toISOString: () => now().toISOString(),
  });
}

export type RolloutStage = 'disabled' | 'canary' | 'partial' | 'full';

export interface CategoryRulePredicate {
  readonly merchantExact?: string;
  readonly merchantContains?: string;
  readonly minAmountCents?: number;
  readonly maxAmountCents?: number;
  readonly currency?: string;
  readonly tagsAll?: readonly string[];
}

export interface CategoryRuleSpec {
  readonly id: string;
  readonly version: number;
  readonly category: string;
  readonly priority: number;
  readonly rolloutPercentage: number;
  readonly active: boolean;
  readonly predicate: CategoryRulePredicate;
  readonly description?: string;
}

export interface CategorizationCandidate {
  readonly transactionId: string;
  readonly subjectId: string;
  readonly merchant: string;
  readonly amountCents: number;
  readonly currency: string;
  readonly tags?: readonly string[];
  readonly fallbackCategory?: string;
}

export interface CategoryRuleDecision {
  readonly transactionId: string;
  readonly subjectId: string;
  readonly assignedCategory: string;
  readonly matchedRuleId: string | null;
  readonly matchedRuleVersion: number | null;
  readonly rolloutBucket: number | null;
  readonly rolloutStage: RolloutStage;
  readonly skippedByRolloutRuleIds: readonly string[];
}

export interface CategoryRuleReplaySnapshot {
  readonly schemaVersion: CategoryRuleSchemaVersion;
  readonly evaluatedAt: string;
  readonly rolloutSalt: string;
  readonly rules: readonly CategoryRuleSpec[];
  readonly candidates: readonly CategorizationCandidate[];
  readonly decisions: readonly CategoryRuleDecision[];
  readonly digest: string;
}

export interface CategoryRuleReplayDrift {
  readonly transactionId: string;
  readonly expectedCategory: string;
  readonly actualCategory: string;
  readonly expectedRuleId: string | null;
  readonly actualRuleId: string | null;
}

export interface CategoryRuleReplayReport {
  readonly matched: boolean;
  readonly expectedDigest: string;
  readonly actualDigest: string;
  readonly evaluatedAt: string;
  readonly decisions: readonly CategoryRuleDecision[];
  readonly drifts: readonly CategoryRuleReplayDrift[];
}

export interface CategoryRuleObservability {
  log?(entry: {
    readonly level: 'info' | 'warn' | 'error';
    readonly event:
      | 'category_rule.evaluated'
      | 'category_rule.replayed'
      | 'category_rule.drift_detected'
      | 'category_rule.rejected';
    readonly details: Readonly<Record<string, unknown>>;
  }): void;
  metric?(entry: {
    readonly name:
      | 'category_rule.evaluations'
      | 'category_rule.matches'
      | 'category_rule.rollout_skips'
      | 'category_rule.replays'
      | 'category_rule.replay_drifts'
      | 'category_rule.rejections';
    readonly value: number;
    readonly tags: Readonly<Record<string, string>>;
  }): void;
  trace?(entry: {
    readonly event: string;
    readonly at: string;
    readonly digest?: string;
    readonly reason?: string;
  }): void;
}

export interface EvaluateCategoryRulesInput {
  readonly rules: readonly CategoryRuleSpec[];
  readonly candidates: readonly CategorizationCandidate[];
  readonly rolloutSalt?: string;
  readonly evaluatedAt?: string;
}

const DEFAULT_FALLBACK_CATEGORY = 'uncategorized';

/** Pure FNV-1a 32-bit hash returning an unsigned 32-bit integer. */
export function fnv1a32(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Classify a 0-100 rollout percentage into its staged rollout tier. */
export function classifyRolloutStage(rolloutPercentage: number): RolloutStage {
  if (rolloutPercentage <= 0) return 'disabled';
  if (rolloutPercentage <= 10) return 'canary';
  if (rolloutPercentage < 100) return 'partial';
  return 'full';
}

/** Deterministically compute a 0..99 bucket for `(ruleId, subjectId, rolloutSalt)`. */
export function computeRolloutBucket(
  ruleId: string,
  subjectId: string,
  rolloutSalt = 'default'
): number {
  return fnv1a32(`${rolloutSalt}:${ruleId}:${subjectId}`) % 100;
}

function validateRule(rule: CategoryRuleSpec): CategoryRuleSpec {
  if (!rule || typeof rule !== 'object') {
    throw new CategoryRuleError('INVALID_RULE', 'rule must be an object');
  }
  if (typeof rule.id !== 'string' || rule.id.trim() === '') {
    throw new CategoryRuleError('INVALID_RULE', 'rule.id must be a non-empty string', 'id');
  }
  if (typeof rule.category !== 'string' || rule.category.trim() === '') {
    throw new CategoryRuleError('INVALID_RULE', 'rule.category must be non-empty', 'category');
  }
  if (!Number.isInteger(rule.version) || rule.version < 1) {
    throw new CategoryRuleError('INVALID_RULE', 'rule.version must be >= 1', 'version');
  }
  if (!Number.isFinite(rule.priority)) {
    throw new CategoryRuleError('INVALID_RULE', 'rule.priority must be finite', 'priority');
  }
  if (
    !Number.isInteger(rule.rolloutPercentage) ||
    rule.rolloutPercentage < 0 ||
    rule.rolloutPercentage > 100
  ) {
    throw new CategoryRuleError(
      'INVALID_ROLLOUT',
      'rolloutPercentage must be an integer from 0 to 100',
      'rolloutPercentage'
    );
  }
  if (!rule.predicate || typeof rule.predicate !== 'object') {
    throw new CategoryRuleError('INVALID_PREDICATE', 'rule.predicate is required', 'predicate');
  }
  const { minAmountCents, maxAmountCents } = rule.predicate;
  if (
    minAmountCents !== undefined &&
    maxAmountCents !== undefined &&
    minAmountCents > maxAmountCents
  ) {
    throw new CategoryRuleError(
      'INVALID_PREDICATE',
      'minAmountCents cannot exceed maxAmountCents',
      'predicate'
    );
  }
  return {
    ...rule,
    id: rule.id.trim(),
    category: rule.category.trim(),
    predicate: {
      ...rule.predicate,
      ...(rule.predicate.tagsAll ? { tagsAll: [...rule.predicate.tagsAll].sort() } : {}),
    },
  };
}

function validateCandidate(candidate: CategorizationCandidate): CategorizationCandidate {
  if (!candidate || typeof candidate !== 'object') {
    throw new CategoryRuleError('INVALID_INPUT', 'candidate must be an object');
  }
  if (typeof candidate.transactionId !== 'string' || candidate.transactionId.trim() === '') {
    throw new CategoryRuleError('INVALID_INPUT', 'transactionId is required', 'transactionId');
  }
  if (typeof candidate.subjectId !== 'string' || candidate.subjectId.trim() === '') {
    throw new CategoryRuleError('INVALID_INPUT', 'subjectId is required', 'subjectId');
  }
  if (typeof candidate.merchant !== 'string' || candidate.merchant.trim() === '') {
    throw new CategoryRuleError('INVALID_INPUT', 'merchant is required', 'merchant');
  }
  if (!Number.isInteger(candidate.amountCents) || candidate.amountCents < 0) {
    throw new CategoryRuleError('INVALID_INPUT', 'amountCents must be >= 0', 'amountCents');
  }
  if (typeof candidate.currency !== 'string' || candidate.currency.trim() === '') {
    throw new CategoryRuleError('INVALID_INPUT', 'currency is required', 'currency');
  }
  return {
    ...candidate,
    transactionId: candidate.transactionId.trim(),
    subjectId: candidate.subjectId.trim(),
    merchant: candidate.merchant.trim(),
    currency: candidate.currency.trim().toUpperCase(),
    ...(candidate.tags ? { tags: [...candidate.tags].sort() } : {}),
  };
}

export function matchesCategoryPredicate(
  predicate: CategoryRulePredicate,
  candidate: CategorizationCandidate
): boolean {
  const merchantLower = candidate.merchant.toLowerCase();
  if (
    predicate.merchantExact !== undefined &&
    merchantLower !== predicate.merchantExact.trim().toLowerCase()
  ) {
    return false;
  }
  if (
    predicate.merchantContains !== undefined &&
    !merchantLower.includes(predicate.merchantContains.trim().toLowerCase())
  ) {
    return false;
  }
  if (predicate.minAmountCents !== undefined && candidate.amountCents < predicate.minAmountCents) {
    return false;
  }
  if (predicate.maxAmountCents !== undefined && candidate.amountCents > predicate.maxAmountCents) {
    return false;
  }
  if (
    predicate.currency !== undefined &&
    candidate.currency.toUpperCase() !== predicate.currency.trim().toUpperCase()
  ) {
    return false;
  }
  if (predicate.tagsAll && predicate.tagsAll.length > 0) {
    const tagSet = new Set((candidate.tags ?? []).map((tag) => tag.toLowerCase()));
    if (!predicate.tagsAll.every((required) => tagSet.has(required.toLowerCase()))) {
      return false;
    }
  }
  return true;
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalStringify(record[key])}`).join(',')}}`;
}

function computeSnapshotDigest(payload: {
  schemaVersion: CategoryRuleSchemaVersion;
  evaluatedAt: string;
  rolloutSalt: string;
  rules: readonly CategoryRuleSpec[];
  candidates: readonly CategorizationCandidate[];
  decisions: readonly CategoryRuleDecision[];
}): string {
  const canonical = canonicalStringify(payload);
  const h1 = fnv1a32(`a:${canonical}`).toString(16).padStart(8, '0');
  const h2 = fnv1a32(`b:${canonical.length}:${canonical}`).toString(16).padStart(8, '0');
  return `fnv1a64:${h1}${h2}`;
}

function rejectWithTelemetry(
  observability: CategoryRuleObservability,
  at: string,
  error: unknown
): CategoryRuleError {
  const wrapped =
    error instanceof CategoryRuleError
      ? error
      : new CategoryRuleError(
          'INVALID_INPUT',
          error instanceof Error ? error.message : String(error)
        );
  observability.log?.({
    level: 'error',
    event: 'category_rule.rejected',
    details: { code: wrapped.code, field: wrapped.field ?? 'unknown' },
  });
  observability.metric?.({
    name: 'category_rule.rejections',
    value: 1,
    tags: { code: wrapped.code },
  });
  observability.trace?.({ event: 'category_rule.rejected', at, reason: wrapped.code });
  return wrapped;
}

/** Sort rules deterministically by priority DESC, id ASC, version DESC. */
export function sortCategoryRules(rules: readonly CategoryRuleSpec[]): CategoryRuleSpec[] {
  return [...rules].sort((left, right) => {
    if (right.priority !== left.priority) return right.priority - left.priority;
    if (left.id !== right.id) return left.id.localeCompare(right.id);
    return right.version - left.version;
  });
}

export function evaluateCategoryRules(
  input: EvaluateCategoryRulesInput,
  clock: CategoryRuleClock = createCategoryRuleClock(),
  observability: CategoryRuleObservability = {}
): CategoryRuleReplaySnapshot {
  if (!input || typeof input !== 'object') {
    throw rejectWithTelemetry(
      observability,
      'unknown',
      new CategoryRuleError('INVALID_INPUT', 'input is required')
    );
  }
  let evaluatedAt = input.evaluatedAt;
  if (evaluatedAt === undefined) {
    try {
      evaluatedAt = clock.toISOString();
    } catch (error) {
      throw rejectWithTelemetry(observability, 'unknown', error);
    }
  } else if (Number.isNaN(Date.parse(evaluatedAt))) {
    throw rejectWithTelemetry(
      observability,
      evaluatedAt,
      new CategoryRuleError(
        'INVALID_INPUT',
        'evaluatedAt must be an ISO-8601 timestamp',
        'evaluatedAt'
      )
    );
  }
  const rolloutSalt = (input.rolloutSalt ?? 'default').trim() || 'default';
  try {
    if (!Array.isArray(input.rules) || !Array.isArray(input.candidates)) {
      throw new CategoryRuleError('INVALID_INPUT', 'rules and candidates must be arrays');
    }
    const normalizedRules = sortCategoryRules(input.rules.map(validateRule));
    const normalizedCandidates = input.candidates.map(validateCandidate);
    let matchCount = 0;
    let skipCount = 0;

    const decisions: CategoryRuleDecision[] = normalizedCandidates.map((candidate) => {
      const skipped: string[] = [];
      for (const rule of normalizedRules) {
        if (!rule.active || !matchesCategoryPredicate(rule.predicate, candidate)) continue;
        const bucket = computeRolloutBucket(rule.id, candidate.subjectId, rolloutSalt);
        if (bucket < rule.rolloutPercentage) {
          matchCount += 1;
          return {
            transactionId: candidate.transactionId,
            subjectId: candidate.subjectId,
            assignedCategory: rule.category,
            matchedRuleId: rule.id,
            matchedRuleVersion: rule.version,
            rolloutBucket: bucket,
            rolloutStage: classifyRolloutStage(rule.rolloutPercentage),
            skippedByRolloutRuleIds: skipped,
          };
        }
        skipCount += 1;
        skipped.push(rule.id);
      }
      return {
        transactionId: candidate.transactionId,
        subjectId: candidate.subjectId,
        assignedCategory: candidate.fallbackCategory ?? DEFAULT_FALLBACK_CATEGORY,
        matchedRuleId: null,
        matchedRuleVersion: null,
        rolloutBucket: null,
        rolloutStage: 'disabled',
        skippedByRolloutRuleIds: skipped,
      };
    });

    const base = {
      schemaVersion: CATEGORY_RULE_SCHEMA_VERSION,
      evaluatedAt: new Date(Date.parse(evaluatedAt)).toISOString(),
      rolloutSalt,
      rules: normalizedRules,
      candidates: normalizedCandidates,
      decisions,
    };
    const digest = computeSnapshotDigest(base);
    observability.log?.({
      level: 'info',
      event: 'category_rule.evaluated',
      details: { total: decisions.length, matches: matchCount, rolloutSkips: skipCount, digest },
    });
    observability.metric?.({
      name: 'category_rule.evaluations',
      value: decisions.length,
      tags: { rolloutSalt },
    });
    if (matchCount > 0)
      observability.metric?.({
        name: 'category_rule.matches',
        value: matchCount,
        tags: { rolloutSalt },
      });
    if (skipCount > 0)
      observability.metric?.({
        name: 'category_rule.rollout_skips',
        value: skipCount,
        tags: { rolloutSalt },
      });
    observability.trace?.({ event: 'category_rule.evaluated', at: base.evaluatedAt, digest });
    return { ...base, digest };
  } catch (error) {
    throw rejectWithTelemetry(observability, evaluatedAt, error);
  }
}

/** Replay a recorded snapshot without reading the wall clock and detect any drift. */
export function replayCategoryRules(
  snapshot: CategoryRuleReplaySnapshot,
  observability: CategoryRuleObservability = {}
): CategoryRuleReplayReport {
  if (
    !snapshot ||
    typeof snapshot !== 'object' ||
    snapshot.schemaVersion !== CATEGORY_RULE_SCHEMA_VERSION ||
    typeof snapshot.digest !== 'string' ||
    !Array.isArray(snapshot.decisions)
  ) {
    throw rejectWithTelemetry(
      observability,
      snapshot?.evaluatedAt ?? 'unknown',
      new CategoryRuleError('INVALID_SNAPSHOT', 'invalid category rule replay snapshot', 'snapshot')
    );
  }
  const neverReadClock = createCategoryRuleClock(() => {
    throw new CategoryRuleError('INVALID_CLOCK', 'replay must not read live clock');
  });
  const replayed = evaluateCategoryRules(
    {
      rules: snapshot.rules,
      candidates: snapshot.candidates,
      rolloutSalt: snapshot.rolloutSalt,
      evaluatedAt: snapshot.evaluatedAt,
    },
    neverReadClock
  );

  const expectedByTx = new Map(snapshot.decisions.map((item) => [item.transactionId, item]));
  const drifts: CategoryRuleReplayDrift[] = [];
  for (const actual of replayed.decisions) {
    const expected = expectedByTx.get(actual.transactionId);
    if (
      !expected ||
      expected.assignedCategory !== actual.assignedCategory ||
      expected.matchedRuleId !== actual.matchedRuleId
    ) {
      drifts.push({
        transactionId: actual.transactionId,
        expectedCategory: expected?.assignedCategory ?? 'missing',
        actualCategory: actual.assignedCategory,
        expectedRuleId: expected?.matchedRuleId ?? null,
        actualRuleId: actual.matchedRuleId,
      });
    }
  }
  const matched = drifts.length === 0 && replayed.digest === snapshot.digest;
  observability.metric?.({
    name: 'category_rule.replays',
    value: 1,
    tags: { matched: String(matched) },
  });
  if (!matched) {
    observability.log?.({
      level: 'warn',
      event: 'category_rule.drift_detected',
      details: {
        expectedDigest: snapshot.digest,
        actualDigest: replayed.digest,
        driftCount: drifts.length,
      },
    });
    observability.metric?.({
      name: 'category_rule.replay_drifts',
      value: Math.max(1, drifts.length),
      tags: {},
    });
  } else {
    observability.log?.({
      level: 'info',
      event: 'category_rule.replayed',
      details: { digest: replayed.digest, total: replayed.decisions.length },
    });
  }
  observability.trace?.({
    event: matched ? 'category_rule.replayed' : 'category_rule.drift_detected',
    at: replayed.evaluatedAt,
    digest: replayed.digest,
  });
  return {
    matched,
    expectedDigest: snapshot.digest,
    actualDigest: replayed.digest,
    evaluatedAt: replayed.evaluatedAt,
    decisions: replayed.decisions,
    drifts,
  };
}
