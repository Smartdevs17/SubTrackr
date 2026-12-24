import {
  CATEGORY_RULE_SCHEMA_VERSION,
  CategoryRuleError,
  classifyRolloutStage,
  computeRolloutBucket,
  createCategoryRuleClock,
  evaluateCategoryRules,
  replayCategoryRules,
  type CategorizationCandidate,
  type CategoryRuleSpec,
} from '../index';

const FIXED_AT = '2026-12-24T12:00:00.000Z';

const SAMPLE_RULES: CategoryRuleSpec[] = [
  {
    id: 'rule-streaming-full',
    version: 2,
    category: 'entertainment',
    priority: 50,
    rolloutPercentage: 100,
    active: true,
    predicate: { merchantContains: 'stream', minAmountCents: 500, currency: 'USD' },
  },
  {
    id: 'rule-cloud-canary',
    version: 1,
    category: 'cloud_infrastructure',
    priority: 100,
    rolloutPercentage: 10,
    active: true,
    predicate: { merchantContains: 'cloud', tagsAll: ['work', 'infra'] },
  },
];

const SAMPLE_CANDIDATES: CategorizationCandidate[] = [
  {
    transactionId: 'tx-1',
    subjectId: 'user-alpha',
    merchant: 'StreamBox Plus',
    amountCents: 1499,
    currency: 'usd',
  },
  {
    transactionId: 'tx-2',
    subjectId: 'user-beta',
    merchant: 'Local Bakery',
    amountCents: 450,
    currency: 'USD',
    fallbackCategory: 'food',
  },
];

describe('category_rule rollout & deterministic replay', () => {
  it('evaluates rules deterministically independent of input rule ordering', () => {
    const logs: unknown[] = [];
    const metrics: { name: string; value: number }[] = [];
    const traces: unknown[] = [];
    const clock = createCategoryRuleClock(() => new Date(FIXED_AT));

    const forward = evaluateCategoryRules(
      { rules: SAMPLE_RULES, candidates: SAMPLE_CANDIDATES, rolloutSalt: 'wave-12' },
      clock,
      {
        log: (e) => logs.push(e),
        metric: (m) => metrics.push(m),
        trace: (t) => traces.push(t),
      }
    );
    const reversed = evaluateCategoryRules(
      { rules: [...SAMPLE_RULES].reverse(), candidates: SAMPLE_CANDIDATES, rolloutSalt: 'wave-12' },
      clock
    );

    expect(forward.schemaVersion).toBe(CATEGORY_RULE_SCHEMA_VERSION);
    expect(forward.digest).toBe(reversed.digest);
    expect(forward.decisions).toEqual(reversed.decisions);
    expect(forward.decisions[0]).toMatchObject({
      transactionId: 'tx-1',
      assignedCategory: 'entertainment',
      matchedRuleId: 'rule-streaming-full',
      rolloutStage: 'full',
    });
    expect(forward.decisions[1]).toMatchObject({
      transactionId: 'tx-2',
      assignedCategory: 'food',
      matchedRuleId: null,
    });
    expect(logs).toHaveLength(1);
    expect(metrics.some((m) => m.name === 'category_rule.evaluations' && m.value === 2)).toBe(true);
    expect(traces).toHaveLength(1);
  });

  it('enforces staged rollout buckets and falls through to lower-priority active rules', () => {
    let skippedSubject = '';
    let includedSubject = '';
    for (let i = 0; i < 500; i += 1) {
      const candidateId = `subject-${i}`;
      const bucket = computeRolloutBucket('rule-cloud-canary', candidateId, 'salt-1');
      if (bucket < 10 && !includedSubject) includedSubject = candidateId;
      if (bucket >= 10 && !skippedSubject) skippedSubject = candidateId;
      if (includedSubject && skippedSubject) break;
    }

    const fallbackRule: CategoryRuleSpec = {
      id: 'rule-cloud-general',
      version: 1,
      category: 'software_general',
      priority: 10,
      rolloutPercentage: 100,
      active: true,
      predicate: { merchantContains: 'cloud' },
    };

    const snap = evaluateCategoryRules({
      rules: [...SAMPLE_RULES, fallbackRule],
      candidates: [
        {
          transactionId: 'tx-inc',
          subjectId: includedSubject,
          merchant: 'CloudHost Pro',
          amountCents: 2900,
          currency: 'USD',
          tags: ['infra', 'work'],
        },
        {
          transactionId: 'tx-skip',
          subjectId: skippedSubject,
          merchant: 'CloudHost Pro',
          amountCents: 2900,
          currency: 'USD',
          tags: ['infra', 'work'],
        },
      ],
      rolloutSalt: 'salt-1',
      evaluatedAt: FIXED_AT,
    });

    expect(snap.decisions[0]).toMatchObject({
      assignedCategory: 'cloud_infrastructure',
      matchedRuleId: 'rule-cloud-canary',
      rolloutStage: 'canary',
      skippedByRolloutRuleIds: [],
    });
    expect(snap.decisions[1]).toMatchObject({
      assignedCategory: 'software_general',
      matchedRuleId: 'rule-cloud-general',
      skippedByRolloutRuleIds: ['rule-cloud-canary'],
    });
    expect(classifyRolloutStage(0)).toBe('disabled');
    expect(classifyRolloutStage(50)).toBe('partial');
  });

  it('replays snapshots without reading live clock and detects tampered decisions or digests', () => {
    const snap = evaluateCategoryRules({
      rules: SAMPLE_RULES,
      candidates: SAMPLE_CANDIDATES,
      rolloutSalt: 'replay-salt',
      evaluatedAt: FIXED_AT,
    });

    const cleanReport = replayCategoryRules(snap);
    expect(cleanReport.matched).toBe(true);
    expect(cleanReport.drifts).toEqual([]);

    const tampered: typeof snap = {
      ...snap,
      decisions: [
        { ...snap.decisions[0], assignedCategory: 'tampered', matchedRuleId: 'fake-rule' },
        snap.decisions[1],
      ],
    };
    const driftLogs: unknown[] = [];
    const driftReport = replayCategoryRules(tampered, { log: (e) => driftLogs.push(e) });
    expect(driftReport.matched).toBe(false);
    expect(driftReport.drifts).toEqual([
      {
        transactionId: 'tx-1',
        expectedCategory: 'tampered',
        actualCategory: 'entertainment',
        expectedRuleId: 'fake-rule',
        actualRuleId: 'rule-streaming-full',
      },
    ]);
    expect(driftLogs).toHaveLength(1);
  });

  it('rejects invalid clocks, rules, candidates and snapshots with typed CategoryRuleError', () => {
    const brokenClock = createCategoryRuleClock(() => 'not-a-timestamp');
    expect(() => evaluateCategoryRules({ rules: [], candidates: [] }, brokenClock)).toThrow(
      CategoryRuleError
    );
    expect(() =>
      evaluateCategoryRules({
        rules: [{ ...SAMPLE_RULES[0], id: '' }],
        candidates: [],
        evaluatedAt: FIXED_AT,
      })
    ).toThrow(new CategoryRuleError('INVALID_RULE', 'rule.id must be a non-empty string', 'id'));
    expect(() =>
      evaluateCategoryRules({
        rules: [],
        candidates: [{ ...SAMPLE_CANDIDATES[0], amountCents: -1 }],
        evaluatedAt: FIXED_AT,
      })
    ).toThrow(new CategoryRuleError('INVALID_INPUT', 'amountCents must be >= 0', 'amountCents'));
    expect(() => replayCategoryRules({} as never)).toThrow(CategoryRuleError);
  });
});
