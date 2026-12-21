/**
 * Category rule engine with resumable progress tracking.
 *
 * Allows defining deterministic subscription categorization rules and running
 * them across batches of items with durable checkpoints so interrupted or
 * failed runs can safely resume from the last committed cursor without
 * re-applying work to already-processed items.
 */

import { createHash } from 'crypto';

// ─── Types ───────────────────────────────────────────────────────────────────

export type MatchOperator = 'equals' | 'contains' | 'starts_with' | 'regex';

export interface CategoryRuleCondition {
  field: 'merchant' | 'description' | 'memo' | 'amount';
  operator: MatchOperator;
  value: string;
  caseSensitive?: boolean;
}

export interface CategoryRule {
  id: string;
  workspaceId: string;
  name: string;
  targetCategory: string;
  priority: number;
  enabled: boolean;
  conditions: CategoryRuleCondition[];
  createdAt: number;
  updatedAt: number;
}

export interface CreateCategoryRuleInput {
  id: string;
  workspaceId: string;
  name: string;
  targetCategory: string;
  priority?: number;
  enabled?: boolean;
  conditions: CategoryRuleCondition[];
}

export interface CategorizableItem {
  id: string;
  merchant?: string;
  description?: string;
  memo?: string;
  amount?: string | number;
  category?: string;
}

export type CategoryRuleRunStatus =
  | 'pending'
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed';

export interface CategoryRuleRun {
  runId: string;
  ruleId: string;
  workspaceId: string;
  status: CategoryRuleRunStatus;
  totalItems: number;
  cursor: number;
  processedItems: number;
  matchedItems: number;
  failedItems: number;
  appliedIds: string[];
  lastError?: string;
  checkpointHash: string;
  startedAt: number;
  updatedAt: number;
  completedAt?: number;
}

export interface StartRunInput {
  runId: string;
  ruleId: string;
  totalItems: number;
}

export interface AdvanceRunOptions {
  batchSize?: number;
  onApply?: (item: CategorizableItem, targetCategory: string) => void;
  shouldPauseAfter?: (processedInBatch: number, item: CategorizableItem) => boolean;
}

export interface AdvanceRunResult {
  run: CategoryRuleRun;
  processedInBatch: number;
  matchedInBatch: number;
  skippedAlreadyApplied: number;
  paused: boolean;
  completed: boolean;
}

export type CategoryRuleErrorCode =
  | 'INVALID_INPUT'
  | 'RULE_NOT_FOUND'
  | 'RUN_NOT_FOUND'
  | 'ALREADY_EXISTS'
  | 'INVALID_STATE'
  | 'CONFLICT';

export class CategoryRuleError extends Error {
  readonly code: CategoryRuleErrorCode;

  constructor(code: CategoryRuleErrorCode, message: string) {
    super(message);
    this.name = 'CategoryRuleError';
    this.code = code;
  }
}

export interface CategoryRuleEvent {
  type:
    | 'rule_created'
    | 'run_started'
    | 'run_progressed'
    | 'run_paused'
    | 'run_resumed'
    | 'run_completed'
    | 'run_failed';
  ruleId: string;
  runId?: string;
  workspaceId: string;
  cursor?: number;
  totalItems?: number;
  matchedItems?: number;
  error?: string;
  at: string;
}

export interface CategoryRuleMetrics {
  rulesCreated: number;
  runsStarted: number;
  runsPaused: number;
  runsResumed: number;
  runsCompleted: number;
  runsFailed: number;
  itemsProcessed: number;
  itemsMatched: number;
  itemsSkipped: number;
}

export interface CategoryRuleLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

// ─── Storage ─────────────────────────────────────────────────────────────────

export interface CategoryRuleStore {
  getRule(ruleId: string): CategoryRule | undefined;
  saveRule(rule: CategoryRule): void;
  listRules(workspaceId?: string): CategoryRule[];
  getRun(runId: string): CategoryRuleRun | undefined;
  saveRun(run: CategoryRuleRun): void;
  listRuns(ruleId?: string): CategoryRuleRun[];
}

export class InMemoryCategoryRuleStore implements CategoryRuleStore {
  private readonly rules = new Map<string, CategoryRule>();
  private readonly runs = new Map<string, CategoryRuleRun>();

  getRule(ruleId: string): CategoryRule | undefined {
    const r = this.rules.get(ruleId);
    return r ? { ...r, conditions: r.conditions.map((c) => ({ ...c })) } : undefined;
  }

  saveRule(rule: CategoryRule): void {
    this.rules.set(rule.id, { ...rule, conditions: rule.conditions.map((c) => ({ ...c })) });
  }

  listRules(workspaceId?: string): CategoryRule[] {
    const all = Array.from(this.rules.values());
    return (workspaceId ? all.filter((r) => r.workspaceId === workspaceId) : all)
      .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id))
      .map((r) => ({ ...r, conditions: r.conditions.map((c) => ({ ...c })) }));
  }

  getRun(runId: string): CategoryRuleRun | undefined {
    const run = this.runs.get(runId);
    return run ? { ...run, appliedIds: [...run.appliedIds] } : undefined;
  }

  saveRun(run: CategoryRuleRun): void {
    this.runs.set(run.runId, { ...run, appliedIds: [...run.appliedIds] });
  }

  listRuns(ruleId?: string): CategoryRuleRun[] {
    const all = Array.from(this.runs.values());
    return (ruleId ? all.filter((r) => r.ruleId === ruleId) : all).map((r) => ({
      ...r,
      appliedIds: [...r.appliedIds],
    }));
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function assertNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new CategoryRuleError('INVALID_INPUT', `${field} must be a non-empty string`);
  }
  return value.trim();
}

function validateConditions(conditions: CategoryRuleCondition[]): CategoryRuleCondition[] {
  if (!Array.isArray(conditions) || conditions.length === 0) {
    throw new CategoryRuleError('INVALID_INPUT', 'conditions must be a non-empty array');
  }
  return conditions.map((c, idx) => {
    const value = assertNonEmpty(c.value, `conditions[${idx}].value`);
    if (c.operator === 'regex') {
      try {
        // Validate regex syntax eagerly so bad rules fail before starting a run.
        // eslint-disable-next-line no-new
        new RegExp(value, c.caseSensitive ? '' : 'i');
      } catch {
        throw new CategoryRuleError(
          'INVALID_INPUT',
          `conditions[${idx}].value is not a valid regular expression`,
        );
      }
    }
    return {
      field: c.field,
      operator: c.operator,
      value,
      caseSensitive: Boolean(c.caseSensitive),
    };
  });
}

export function computeCheckpointHash(run: Pick<CategoryRuleRun, 'runId' | 'ruleId' | 'cursor' | 'appliedIds'>): string {
  const payload = JSON.stringify({
    runId: run.runId,
    ruleId: run.ruleId,
    cursor: run.cursor,
    appliedIds: [...run.appliedIds].sort(),
  });
  return createHash('sha256').update(payload).digest('hex').slice(0, 32);
}

/**
 * Evaluates whether a single item matches all conditions of a category rule.
 */
export function evaluateCategoryRule(rule: CategoryRule, item: CategorizableItem): boolean {
  if (!rule.enabled) return false;
  return rule.conditions.every((cond) => {
    const raw = item[cond.field];
    if (raw === undefined || raw === null) return false;
    const candidate = String(raw);
    const left = cond.caseSensitive ? candidate : candidate.toLowerCase();
    const right = cond.caseSensitive ? cond.value : cond.value.toLowerCase();

    switch (cond.operator) {
      case 'equals':
        return left === right;
      case 'contains':
        return left.includes(right);
      case 'starts_with':
        return left.startsWith(right);
      case 'regex':
        return new RegExp(cond.value, cond.caseSensitive ? '' : 'i').test(candidate);
      default:
        return false;
    }
  });
}

// ─── Service ─────────────────────────────────────────────────────────────────

export interface CategoryRuleServiceOptions {
  store?: CategoryRuleStore;
  now?: () => number;
  logger?: CategoryRuleLogger;
  onEvent?: (event: CategoryRuleEvent) => void;
}

export function createCategoryRuleService(options: CategoryRuleServiceOptions = {}) {
  const store = options.store ?? new InMemoryCategoryRuleStore();
  const now = options.now ?? (() => Date.now());
  const logger = options.logger;
  const onEvent = options.onEvent;

  const metrics: CategoryRuleMetrics = {
    rulesCreated: 0,
    runsStarted: 0,
    runsPaused: 0,
    runsResumed: 0,
    runsCompleted: 0,
    runsFailed: 0,
    itemsProcessed: 0,
    itemsMatched: 0,
    itemsSkipped: 0,
  };

  function emit(event: Omit<CategoryRuleEvent, 'at'>): void {
    const full: CategoryRuleEvent = { ...event, at: new Date(now()).toISOString() };
    onEvent?.(full);
    if (event.type === 'run_failed') {
      logger?.warn(`category_rule:${event.type}`, full as unknown as Record<string, unknown>);
    } else {
      logger?.info(`category_rule:${event.type}`, full as unknown as Record<string, unknown>);
    }
  }

  function requireRule(ruleId: string): CategoryRule {
    const id = assertNonEmpty(ruleId, 'ruleId');
    const rule = store.getRule(id);
    if (!rule) {
      throw new CategoryRuleError('RULE_NOT_FOUND', `Category rule '${id}' not found`);
    }
    return rule;
  }

  function requireRun(runId: string): CategoryRuleRun {
    const id = assertNonEmpty(runId, 'runId');
    const run = store.getRun(id);
    if (!run) {
      throw new CategoryRuleError('RUN_NOT_FOUND', `Category rule run '${id}' not found`);
    }
    return run;
  }

  return {
    createRule(input: CreateCategoryRuleInput): CategoryRule {
      const id = assertNonEmpty(input.id, 'id');
      const workspaceId = assertNonEmpty(input.workspaceId, 'workspaceId');
      const name = assertNonEmpty(input.name, 'name');
      const targetCategory = assertNonEmpty(input.targetCategory, 'targetCategory');
      const conditions = validateConditions(input.conditions);

      if (store.getRule(id)) {
        throw new CategoryRuleError('ALREADY_EXISTS', `Category rule '${id}' already exists`);
      }

      const timestamp = now();
      const rule: CategoryRule = {
        id,
        workspaceId,
        name,
        targetCategory,
        priority: input.priority ?? 100,
        enabled: input.enabled ?? true,
        conditions,
        createdAt: timestamp,
        updatedAt: timestamp,
      };

      store.saveRule(rule);
      metrics.rulesCreated += 1;
      emit({ type: 'rule_created', ruleId: rule.id, workspaceId: rule.workspaceId });
      return rule;
    },

    getRule(ruleId: string): CategoryRule {
      return requireRule(ruleId);
    },

    listRules(workspaceId?: string): CategoryRule[] {
      return store.listRules(workspaceId);
    },

    startRun(input: StartRunInput): CategoryRuleRun {
      const runId = assertNonEmpty(input.runId, 'runId');
      const rule = requireRule(input.ruleId);

      if (!Number.isInteger(input.totalItems) || input.totalItems < 0) {
        throw new CategoryRuleError('INVALID_INPUT', 'totalItems must be a non-negative integer');
      }
      if (store.getRun(runId)) {
        throw new CategoryRuleError('ALREADY_EXISTS', `Category rule run '${runId}' already exists`);
      }

      const timestamp = now();
      const base: CategoryRuleRun = {
        runId,
        ruleId: rule.id,
        workspaceId: rule.workspaceId,
        status: input.totalItems === 0 ? 'completed' : 'pending',
        totalItems: input.totalItems,
        cursor: 0,
        processedItems: 0,
        matchedItems: 0,
        failedItems: 0,
        appliedIds: [],
        checkpointHash: '',
        startedAt: timestamp,
        updatedAt: timestamp,
        ...(input.totalItems === 0 ? { completedAt: timestamp } : {}),
      };
      base.checkpointHash = computeCheckpointHash(base);

      store.saveRun(base);
      metrics.runsStarted += 1;
      emit({
        type: 'run_started',
        ruleId: rule.id,
        runId,
        workspaceId: rule.workspaceId,
        cursor: 0,
        totalItems: input.totalItems,
      });

      if (input.totalItems === 0) {
        metrics.runsCompleted += 1;
        emit({
          type: 'run_completed',
          ruleId: rule.id,
          runId,
          workspaceId: rule.workspaceId,
          cursor: 0,
          totalItems: 0,
          matchedItems: 0,
        });
      }

      return base;
    },

    advanceRun(
      runId: string,
      items: CategorizableItem[],
      advOptions: AdvanceRunOptions = {},
    ): AdvanceRunResult {
      const run = requireRun(runId);
      const rule = requireRule(run.ruleId);

      if (run.status === 'completed') {
        throw new CategoryRuleError('INVALID_STATE', `Run '${runId}' is already completed`);
      }
      if (run.status === 'paused') {
        throw new CategoryRuleError(
          'INVALID_STATE',
          `Run '${runId}' is paused; resume it before advancing`,
        );
      }
      if (run.status === 'failed') {
        throw new CategoryRuleError(
          'INVALID_STATE',
          `Run '${runId}' is in failed state; resume it before advancing`,
        );
      }

      const batchSize = advOptions.batchSize ?? items.length;
      if (!Number.isInteger(batchSize) || batchSize <= 0) {
        throw new CategoryRuleError('INVALID_INPUT', 'batchSize must be a positive integer');
      }

      run.status = 'running';
      run.totalItems = Math.max(run.totalItems, items.length);
      run.updatedAt = now();
      store.saveRun(run);

      const appliedSet = new Set(run.appliedIds);
      let processedInBatch = 0;
      let matchedInBatch = 0;
      let skippedAlreadyApplied = 0;
      let paused = false;

      while (run.cursor < items.length && processedInBatch < batchSize) {
        const item = items[run.cursor];

        try {
          if (appliedSet.has(item.id)) {
            skippedAlreadyApplied += 1;
            metrics.itemsSkipped += 1;
          } else {
            const matched = evaluateCategoryRule(rule, item);
            if (matched) {
              advOptions.onApply?.(item, rule.targetCategory);
              appliedSet.add(item.id);
              run.appliedIds.push(item.id);
              run.matchedItems += 1;
              matchedInBatch += 1;
              metrics.itemsMatched += 1;
            }
          }

          run.cursor += 1;
          run.processedItems += 1;
          processedInBatch += 1;
          metrics.itemsProcessed += 1;
          run.updatedAt = now();
          run.checkpointHash = computeCheckpointHash(run);
          store.saveRun(run);

          if (advOptions.shouldPauseAfter?.(processedInBatch, item) && run.cursor < items.length) {
            run.status = 'paused';
            paused = true;
            metrics.runsPaused += 1;
            run.updatedAt = now();
            run.checkpointHash = computeCheckpointHash(run);
            store.saveRun(run);
            emit({
              type: 'run_paused',
              ruleId: rule.id,
              runId: run.runId,
              workspaceId: run.workspaceId,
              cursor: run.cursor,
              totalItems: run.totalItems,
              matchedItems: run.matchedItems,
            });
            break;
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          run.status = 'failed';
          run.failedItems += 1;
          run.lastError = message;
          run.updatedAt = now();
          run.checkpointHash = computeCheckpointHash(run);
          store.saveRun(run);
          metrics.runsFailed += 1;
          emit({
            type: 'run_failed',
            ruleId: rule.id,
            runId: run.runId,
            workspaceId: run.workspaceId,
            cursor: run.cursor,
            totalItems: run.totalItems,
            matchedItems: run.matchedItems,
            error: message,
          });
          throw err;
        }
      }

      const completed = !paused && run.cursor >= run.totalItems;
      if (completed) {
        run.status = 'completed';
        run.lastError = undefined;
        run.completedAt = now();
        run.updatedAt = run.completedAt;
        run.checkpointHash = computeCheckpointHash(run);
        store.saveRun(run);
        metrics.runsCompleted += 1;
        emit({
          type: 'run_completed',
          ruleId: rule.id,
          runId: run.runId,
          workspaceId: run.workspaceId,
          cursor: run.cursor,
          totalItems: run.totalItems,
          matchedItems: run.matchedItems,
        });
      } else if (!paused) {
        emit({
          type: 'run_progressed',
          ruleId: rule.id,
          runId: run.runId,
          workspaceId: run.workspaceId,
          cursor: run.cursor,
          totalItems: run.totalItems,
          matchedItems: run.matchedItems,
        });
      }

      return {
        run: store.getRun(run.runId)!,
        processedInBatch,
        matchedInBatch,
        skippedAlreadyApplied,
        paused,
        completed,
      };
    },

    pauseRun(runId: string): CategoryRuleRun {
      const run = requireRun(runId);
      if (run.status !== 'pending' && run.status !== 'running') {
        throw new CategoryRuleError(
          'INVALID_STATE',
          `Cannot pause run '${runId}' in status '${run.status}'`,
        );
      }
      run.status = 'paused';
      run.updatedAt = now();
      run.checkpointHash = computeCheckpointHash(run);
      store.saveRun(run);
      metrics.runsPaused += 1;
      emit({
        type: 'run_paused',
        ruleId: run.ruleId,
        runId: run.runId,
        workspaceId: run.workspaceId,
        cursor: run.cursor,
        totalItems: run.totalItems,
        matchedItems: run.matchedItems,
      });
      return run;
    },

    resumeRun(runId: string): CategoryRuleRun {
      const run = requireRun(runId);
      if (run.status !== 'paused' && run.status !== 'failed') {
        throw new CategoryRuleError(
          'INVALID_STATE',
          `Cannot resume run '${runId}' in status '${run.status}'`,
        );
      }
      run.status = 'running';
      run.lastError = undefined;
      run.updatedAt = now();
      run.checkpointHash = computeCheckpointHash(run);
      store.saveRun(run);
      metrics.runsResumed += 1;
      emit({
        type: 'run_resumed',
        ruleId: run.ruleId,
        runId: run.runId,
        workspaceId: run.workspaceId,
        cursor: run.cursor,
        totalItems: run.totalItems,
        matchedItems: run.matchedItems,
      });
      return run;
    },

    getRun(runId: string): CategoryRuleRun {
      return requireRun(runId);
    },

    listRuns(ruleId?: string): CategoryRuleRun[] {
      return store.listRuns(ruleId);
    },

    getMetrics(): CategoryRuleMetrics {
      return { ...metrics };
    },
  };
}
