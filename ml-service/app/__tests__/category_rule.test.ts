import {
  CategoryRuleError,
  InMemoryCategoryRuleStore,
  computeCheckpointHash,
  createCategoryRuleService,
  evaluateCategoryRule,
} from '../category_rule';

describe('ml-service category_rule', () => {
  it('completes empty runs immediately and tracks metrics', () => {
    const service = createCategoryRuleService({
      store: new InMemoryCategoryRuleStore(),
      now: () => 1_700_000_000_000,
    });

    const rule = service.createRule({
      id: 'r1',
      workspaceId: 'w1',
      name: 'SaaS',
      targetCategory: 'software',
      conditions: [{ field: 'merchant', operator: 'starts_with', value: 'Git' }],
    });

    expect(evaluateCategoryRule(rule, { id: '1', merchant: 'GitHub' })).toBe(true);
    expect(evaluateCategoryRule(rule, { id: '2', merchant: 'Netflix' })).toBe(false);

    const run = service.startRun({ runId: 'empty', ruleId: 'r1', totalItems: 0 });
    expect(run.status).toBe('completed');
    expect(run.checkpointHash).toBe(computeCheckpointHash(run));

    const metrics = service.getMetrics();
    expect(metrics.rulesCreated).toBe(1);
    expect(metrics.runsStarted).toBe(1);
    expect(metrics.runsCompleted).toBe(1);
  });

  it('throws ALREADY_EXISTS on duplicate rule ids', () => {
    const service = createCategoryRuleService();
    service.createRule({
      id: 'dup',
      workspaceId: 'w1',
      name: 'Dup',
      targetCategory: 'other',
      conditions: [{ field: 'merchant', operator: 'equals', value: 'Acme' }],
    });

    expect(() =>
      service.createRule({
        id: 'dup',
        workspaceId: 'w1',
        name: 'Dup 2',
        targetCategory: 'other',
        conditions: [{ field: 'merchant', operator: 'equals', value: 'Acme' }],
      }),
    ).toThrow(CategoryRuleError);
  });
});
