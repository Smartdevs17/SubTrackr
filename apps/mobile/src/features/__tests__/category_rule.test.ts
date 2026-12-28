import {
  describeRolloutStage,
  previewMobileCategoryRules,
  validateCategoryRuleDraft,
  verifyMobileCategoryReplay,
  type CategorizationCandidate,
  type CategoryRuleSpec,
} from '../category_rule';

const RULE: CategoryRuleSpec = {
  id: 'mobile-saas',
  version: 1,
  category: 'productivity',
  priority: 10,
  rolloutPercentage: 100,
  active: true,
  predicate: { merchantExact: 'Notion Labs', maxAmountCents: 5000 },
};

const CANDIDATES: CategorizationCandidate[] = [
  {
    transactionId: 'm-tx-1',
    subjectId: 'u-1',
    merchant: 'notion labs',
    amountCents: 1200,
    currency: 'USD',
  },
];

describe('mobile category_rule feature adapter', () => {
  it('describes staged rollout tiers accurately', () => {
    expect(describeRolloutStage(0)).toBe('Disabled (0%)');
    expect(describeRolloutStage(5)).toBe('Canary rollout');
    expect(describeRolloutStage(50)).toBe('Partial rollout');
    expect(describeRolloutStage(100)).toBe('Full rollout (100%)');
  });

  it('validates drafts and rejects out-of-range rollout or inverted bounds', () => {
    expect(validateCategoryRuleDraft(RULE)).toEqual({ valid: true });
    expect(validateCategoryRuleDraft({ ...RULE, rolloutPercentage: 120 })).toMatchObject({
      valid: false,
      code: 'INVALID_ROLLOUT',
    });
    expect(
      validateCategoryRuleDraft({
        ...RULE,
        predicate: { minAmountCents: 500, maxAmountCents: 100 },
      })
    ).toMatchObject({
      valid: false,
      code: 'INVALID_PREDICATE',
    });
  });

  it('previews rule assignments and replays snapshots identically offline', () => {
    const preview = previewMobileCategoryRules([RULE], CANDIDATES, {
      rolloutSalt: 'mobile-v1',
      evaluatedAt: '2026-12-24T12:00:00.000Z',
    });
    expect(preview.items).toEqual([
      {
        transactionId: 'm-tx-1',
        assignedCategory: 'productivity',
        matchedRuleId: 'mobile-saas',
        rolloutStageLabel: 'Full rollout (100%)',
        skippedCount: 0,
      },
    ]);

    const replay = verifyMobileCategoryReplay(preview.snapshot);
    expect(replay.matched).toBe(true);
    expect(replay.drifts).toEqual([]);
  });
});
