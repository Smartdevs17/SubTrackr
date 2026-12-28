/**
 * Mobile category-rule rollout & deterministic replay adapter (issue #2402).
 *
 * Reuses `@subtrackr/categorization`'s deterministic rule engine so mobile
 * previews, staged rollout badges, draft validation and offline replay checks
 * never diverge from backend categorization decisions.
 */

import {
  CATEGORY_RULE_SCHEMA_VERSION,
  CategoryRuleError,
  classifyRolloutStage,
  computeRolloutBucket,
  createCategoryRuleClock,
  evaluateCategoryRules,
  matchesCategoryPredicate,
  replayCategoryRules,
  type CategorizationCandidate,
  type CategoryRuleClock,
  type CategoryRuleDecision,
  type CategoryRuleErrorCode,
  type CategoryRuleObservability,
  type CategoryRulePredicate,
  type CategoryRuleReplayReport,
  type CategoryRuleReplaySnapshot,
  type CategoryRuleSpec,
  type RolloutStage,
} from '../../../../packages/categorization/category_rule';

export {
  CATEGORY_RULE_SCHEMA_VERSION,
  CategoryRuleError,
  classifyRolloutStage,
  computeRolloutBucket,
  createCategoryRuleClock,
  evaluateCategoryRules,
  matchesCategoryPredicate,
  replayCategoryRules,
  type CategorizationCandidate,
  type CategoryRuleClock,
  type CategoryRuleDecision,
  type CategoryRuleErrorCode,
  type CategoryRuleObservability,
  type CategoryRulePredicate,
  type CategoryRuleReplayReport,
  type CategoryRuleReplaySnapshot,
  type CategoryRuleSpec,
  type RolloutStage,
};

export interface MobileCategoryRulePreviewItem {
  readonly transactionId: string;
  readonly assignedCategory: string;
  readonly matchedRuleId: string | null;
  readonly rolloutStageLabel: string;
  readonly skippedCount: number;
}

const STAGE_LABELS: Readonly<Record<RolloutStage, string>> = Object.freeze({
  disabled: 'Disabled (0%)',
  canary: 'Canary rollout',
  partial: 'Partial rollout',
  full: 'Full rollout (100%)',
});

export function describeRolloutStage(rolloutPercentage: number): string {
  return STAGE_LABELS[classifyRolloutStage(rolloutPercentage)];
}

export interface CategoryRuleDraftValidation {
  readonly valid: boolean;
  readonly code?: CategoryRuleErrorCode;
  readonly message?: string;
}

export function validateCategoryRuleDraft(rule: CategoryRuleSpec): CategoryRuleDraftValidation {
  try {
    evaluateCategoryRules({
      rules: [rule],
      candidates: [],
      evaluatedAt: '2026-01-01T00:00:00.000Z',
    });
    return { valid: true };
  } catch (error) {
    if (error instanceof CategoryRuleError) {
      return { valid: false, code: error.code, message: error.message };
    }
    return { valid: false, code: 'INVALID_RULE', message: String(error) };
  }
}

export function previewMobileCategoryRules(
  rules: readonly CategoryRuleSpec[],
  candidates: readonly CategorizationCandidate[],
  options: {
    readonly rolloutSalt?: string;
    readonly evaluatedAt?: string;
    readonly clock?: CategoryRuleClock;
    readonly observability?: CategoryRuleObservability;
  } = {}
): {
  readonly snapshot: CategoryRuleReplaySnapshot;
  readonly items: readonly MobileCategoryRulePreviewItem[];
} {
  const snapshot = evaluateCategoryRules(
    {
      rules,
      candidates,
      rolloutSalt: options.rolloutSalt,
      evaluatedAt: options.evaluatedAt,
    },
    options.clock,
    options.observability
  );
  const items: MobileCategoryRulePreviewItem[] = snapshot.decisions.map((decision) => ({
    transactionId: decision.transactionId,
    assignedCategory: decision.assignedCategory,
    matchedRuleId: decision.matchedRuleId,
    rolloutStageLabel: STAGE_LABELS[decision.rolloutStage],
    skippedCount: decision.skippedByRolloutRuleIds.length,
  }));
  return { snapshot, items };
}

export function verifyMobileCategoryReplay(
  snapshot: CategoryRuleReplaySnapshot,
  observability?: CategoryRuleObservability
): CategoryRuleReplayReport {
  return replayCategoryRules(snapshot, observability);
}
