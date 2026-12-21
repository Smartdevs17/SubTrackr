/**
 * Category rule web-app adapter with resumable progress snapshots.
 *
 * Wraps the ml-service category rule engine in discriminated results with
 * form-friendly field errors so UI surfaces never need to catch raw errors.
 */

import {
  CategoryRuleError,
  InMemoryCategoryRuleStore,
  computeCheckpointHash,
  createCategoryRuleService,
  evaluateCategoryRule,
  type AdvanceRunOptions,
  type AdvanceRunResult,
  type CategorizableItem,
  type CategoryRule,
  type CategoryRuleCondition,
  type CategoryRuleErrorCode,
  type CategoryRuleEvent,
  type CategoryRuleLogger,
  type CategoryRuleMetrics,
  type CategoryRuleRun,
  type CategoryRuleRunStatus,
  type CategoryRuleServiceOptions,
  type CategoryRuleStore,
  type CreateCategoryRuleInput,
  type MatchOperator,
  type StartRunInput,
} from '../../../../ml-service/app/category_rule';

export type {
  AdvanceRunOptions,
  AdvanceRunResult,
  CategorizableItem,
  CategoryRule,
  CategoryRuleCondition,
  CategoryRuleErrorCode,
  CategoryRuleEvent,
  CategoryRuleLogger,
  CategoryRuleMetrics,
  CategoryRuleRun,
  CategoryRuleRunStatus,
  CategoryRuleServiceOptions,
  CategoryRuleStore,
  CreateCategoryRuleInput,
  MatchOperator,
  StartRunInput,
};

export {
  CategoryRuleError,
  InMemoryCategoryRuleStore,
  computeCheckpointHash,
  evaluateCategoryRule,
};

// ─── Field mapping ────────────────────────────────────────────────────────────

const FIELD_BY_CODE: Record<CategoryRuleErrorCode, string> = {
  INVALID_INPUT: 'form',
  RULE_NOT_FOUND: 'ruleId',
  RUN_NOT_FOUND: 'runId',
  ALREADY_EXISTS: 'id',
  INVALID_STATE: 'status',
  CONFLICT: 'cursor',
};

export interface CategoryRuleFormResult<T> {
  ok: true;
  data: T;
}

export interface CategoryRuleFormError {
  ok: false;
  fieldErrors: Record<string, string>;
  code: CategoryRuleErrorCode;
}

export type CategoryRuleActionResult<T> =
  | CategoryRuleFormResult<T>
  | CategoryRuleFormError;

function wrapError(error: unknown): CategoryRuleFormError {
  if (error instanceof CategoryRuleError) {
    return {
      ok: false,
      fieldErrors: { [FIELD_BY_CODE[error.code] ?? 'form']: error.message },
      code: error.code,
    };
  }
  return {
    ok: false,
    fieldErrors: { form: error instanceof Error ? error.message : String(error) },
    code: 'INVALID_INPUT',
  };
}

// ─── Progress Snapshot ────────────────────────────────────────────────────────

export interface CategoryRuleProgressSnapshot {
  runId: string;
  ruleId: string;
  status: CategoryRuleRunStatus;
  cursor: number;
  totalItems: number;
  remainingItems: number;
  matchedItems: number;
  failedItems: number;
  percentComplete: number;
  canResume: boolean;
  checkpointHash: string;
  lastError?: string;
}

export function buildProgressSnapshot(run: CategoryRuleRun): CategoryRuleProgressSnapshot {
  const remainingItems = Math.max(0, run.totalItems - run.cursor);
  const percentComplete =
    run.totalItems === 0 ? 100 : Math.min(100, Math.round((run.cursor / run.totalItems) * 100));
  return {
    runId: run.runId,
    ruleId: run.ruleId,
    status: run.status,
    cursor: run.cursor,
    totalItems: run.totalItems,
    remainingItems,
    matchedItems: run.matchedItems,
    failedItems: run.failedItems,
    percentComplete,
    canResume: run.status === 'paused' || run.status === 'failed',
    checkpointHash: run.checkpointHash,
    ...(run.lastError ? { lastError: run.lastError } : {}),
  };
}

// ─── Controller ───────────────────────────────────────────────────────────────

export type CategoryRuleControllerOptions = CategoryRuleServiceOptions;

/**
 * Creates a page-level controller for managing category rules and resumable
 * execution runs.
 */
export function createCategoryRuleController(options: CategoryRuleControllerOptions = {}) {
  const service = createCategoryRuleService(options);

  return {
    createRule(input: CreateCategoryRuleInput): CategoryRuleActionResult<CategoryRule> {
      try {
        return { ok: true, data: service.createRule(input) };
      } catch (error) {
        return wrapError(error);
      }
    },

    getRule(ruleId: string): CategoryRuleActionResult<CategoryRule> {
      try {
        return { ok: true, data: service.getRule(ruleId) };
      } catch (error) {
        return wrapError(error);
      }
    },

    listRules(workspaceId?: string): CategoryRule[] {
      return service.listRules(workspaceId);
    },

    startRun(input: StartRunInput): CategoryRuleActionResult<CategoryRuleRun> {
      try {
        return { ok: true, data: service.startRun(input) };
      } catch (error) {
        return wrapError(error);
      }
    },

    advanceRun(
      runId: string,
      items: CategorizableItem[],
      advOptions?: AdvanceRunOptions,
    ): CategoryRuleActionResult<AdvanceRunResult> {
      try {
        return { ok: true, data: service.advanceRun(runId, items, advOptions) };
      } catch (error) {
        return wrapError(error);
      }
    },

    pauseRun(runId: string): CategoryRuleActionResult<CategoryRuleRun> {
      try {
        return { ok: true, data: service.pauseRun(runId) };
      } catch (error) {
        return wrapError(error);
      }
    },

    resumeRun(runId: string): CategoryRuleActionResult<CategoryRuleRun> {
      try {
        return { ok: true, data: service.resumeRun(runId) };
      } catch (error) {
        return wrapError(error);
      }
    },

    getRun(runId: string): CategoryRuleActionResult<CategoryRuleRun> {
      try {
        return { ok: true, data: service.getRun(runId) };
      } catch (error) {
        return wrapError(error);
      }
    },

    listRuns(ruleId?: string): CategoryRuleRun[] {
      return service.listRuns(ruleId);
    },

    getProgressSnapshot(runId: string): CategoryRuleActionResult<CategoryRuleProgressSnapshot> {
      try {
        return { ok: true, data: buildProgressSnapshot(service.getRun(runId)) };
      } catch (error) {
        return wrapError(error);
      }
    },

    getMetrics(): CategoryRuleMetrics {
      return service.getMetrics();
    },
  };
}
