import {
  buildProgressSnapshot,
  createCategoryRuleController,
  InMemoryCategoryRuleStore,
  type CategorizableItem,
  type CategoryRuleEvent,
} from '../index';

const NOW = 1_700_000_000_000;

function makeController() {
  const store = new InMemoryCategoryRuleStore();
  const events: CategoryRuleEvent[] = [];
  let tick = NOW;
  const controller = createCategoryRuleController({
    store,
    now: () => (tick += 1_000),
    onEvent: (e) => events.push(e),
  });
  return { store, events, controller };
}

const ITEMS: CategorizableItem[] = [
  { id: 'tx-1', merchant: 'Netflix', description: 'Monthly streaming' },
  { id: 'tx-2', merchant: 'AWS', description: 'Cloud hosting' },
  { id: 'tx-3', merchant: 'Spotify', description: 'Music streaming' },
  { id: 'tx-4', merchant: 'GitHub', description: 'Developer tools' },
];

describe('category rule controller (resumable progress)', () => {
  it('runs a rule to completion across multiple batches', () => {
    const { controller, events } = makeController();
    const created = controller.createRule({
      id: 'rule-stream',
      workspaceId: 'ws-1',
      name: 'Streaming',
      targetCategory: 'entertainment',
      conditions: [{ field: 'description', operator: 'contains', value: 'streaming' }],
    });
    expect(created.ok).toBe(true);

    const started = controller.startRun({
      runId: 'run-1',
      ruleId: 'rule-stream',
      totalItems: ITEMS.length,
    });
    expect(started.ok).toBe(true);

    const applied: string[] = [];
    const batch1 = controller.advanceRun('run-1', ITEMS, {
      batchSize: 2,
      onApply: (item) => applied.push(item.id),
    });
    expect(batch1.ok).toBe(true);
    if (!batch1.ok) return;
    expect(batch1.data.completed).toBe(false);
    expect(batch1.data.run.cursor).toBe(2);
    expect(applied).toEqual(['tx-1']);

    const snap = controller.getProgressSnapshot('run-1');
    expect(snap.ok).toBe(true);
    if (snap.ok) {
      expect(snap.data.percentComplete).toBe(50);
      expect(snap.data.remainingItems).toBe(2);
    }

    const batch2 = controller.advanceRun('run-1', ITEMS, {
      batchSize: 2,
      onApply: (item) => applied.push(item.id),
    });
    expect(batch2.ok).toBe(true);
    if (!batch2.ok) return;
    expect(batch2.data.completed).toBe(true);
    expect(batch2.data.run.status).toBe('completed');
    expect(batch2.data.run.matchedItems).toBe(2);
    expect(applied).toEqual(['tx-1', 'tx-3']);
    expect(events.map((e) => e.type)).toEqual([
      'rule_created',
      'run_started',
      'run_progressed',
      'run_completed',
    ]);
  });

  it('pauses mid-run and resumes cleanly from the saved checkpoint', () => {
    const { controller } = makeController();
    controller.createRule({
      id: 'rule-all',
      workspaceId: 'ws-1',
      name: 'Cloud',
      targetCategory: 'infra',
      conditions: [{ field: 'merchant', operator: 'equals', value: 'AWS' }],
    });
    controller.startRun({ runId: 'run-p', ruleId: 'rule-all', totalItems: ITEMS.length });

    const paused = controller.advanceRun('run-p', ITEMS, {
      shouldPauseAfter: (count) => count === 1,
    });
    expect(paused.ok).toBe(true);
    if (!paused.ok) return;
    expect(paused.data.paused).toBe(true);
    expect(paused.data.run.status).toBe('paused');
    expect(paused.data.run.cursor).toBe(1);

    const blocked = controller.advanceRun('run-p', ITEMS);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.code).toBe('INVALID_STATE');

    const resumed = controller.resumeRun('run-p');
    expect(resumed.ok).toBe(true);

    const finished = controller.advanceRun('run-p', ITEMS);
    expect(finished.ok).toBe(true);
    if (!finished.ok) return;
    expect(finished.data.completed).toBe(true);
    expect(finished.data.run.matchedItems).toBe(1);
    expect(buildProgressSnapshot(finished.data.run).percentComplete).toBe(100);
  });

  it('recovers from a mid-run failure without duplicating already-applied items', () => {
    const { controller } = makeController();
    controller.createRule({
      id: 'rule-rec',
      workspaceId: 'ws-1',
      name: 'All stream',
      targetCategory: 'media',
      conditions: [{ field: 'description', operator: 'contains', value: 'streaming' }],
    });
    controller.startRun({ runId: 'run-fail', ruleId: 'rule-rec', totalItems: ITEMS.length });

    const applied: string[] = [];
    const failed = controller.advanceRun('run-fail', ITEMS, {
      onApply: (item) => {
        if (item.id === 'tx-3') throw new Error('downstream timeout');
        applied.push(item.id);
      },
    });
    expect(failed.ok).toBe(false);

    const snap = controller.getProgressSnapshot('run-fail');
    expect(snap.ok).toBe(true);
    if (snap.ok) {
      expect(snap.data.status).toBe('failed');
      expect(snap.data.canResume).toBe(true);
      expect(snap.data.cursor).toBe(2);
      expect(snap.data.lastError).toBe('downstream timeout');
    }

    expect(controller.resumeRun('run-fail').ok).toBe(true);

    const retried = controller.advanceRun('run-fail', ITEMS, {
      onApply: (item) => applied.push(item.id),
    });
    expect(retried.ok).toBe(true);
    if (!retried.ok) return;
    expect(retried.data.completed).toBe(true);
    expect(applied).toEqual(['tx-1', 'tx-3']);
  });

  it('rejects invalid regex rules and missing runs with field errors', () => {
    const { controller } = makeController();
    const badRule = controller.createRule({
      id: 'bad',
      workspaceId: 'ws-1',
      name: 'Bad regex',
      targetCategory: 'x',
      conditions: [{ field: 'merchant', operator: 'regex', value: '[unclosed' }],
    });
    expect(badRule.ok).toBe(false);
    if (!badRule.ok) {
      expect(badRule.code).toBe('INVALID_INPUT');
      expect(badRule.fieldErrors.form).toContain('regular expression');
    }

    const missing = controller.getRun('does-not-exist');
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.code).toBe('RUN_NOT_FOUND');
      expect(missing.fieldErrors.runId).toContain('not found');
    }
  });
});
