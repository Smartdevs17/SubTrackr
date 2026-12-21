#!/usr/bin/env node
/**
 * Goal tracker CLI (issue #2448).
 *
 * The CLI owns only argument parsing and process output. Every state change
 * goes through `GoalPersistenceTracker` and its injected `GoalBoundary`.
 */
import {
  GOAL_PERSISTENCE_SCHEMA_VERSION,
  GOAL_TRACKER_SCHEMA_VERSION,
  createGoalClock,
  createGoalPersistenceTracker,
  createInMemoryGoalBoundary,
  type GoalLogEntry,
  type GoalMetricEntry,
  type GoalTraceEntry,
} from './index';

export interface GoalTrackerCliOptions {
  readonly check: boolean;
  readonly json: boolean;
  readonly help: boolean;
}

export function parseArgs(args: readonly string[]): GoalTrackerCliOptions {
  const options = { check: false, json: false, help: false };
  for (const arg of args) {
    if (arg === '--check') options.check = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

export interface GoalTrackerCheckResult {
  readonly ok: boolean;
  readonly errors: string[];
  readonly output: string;
  readonly events: {
    readonly logs: number;
    readonly metrics: number;
    readonly traces: number;
  };
}

/** Exercise the boundary end-to-end without touching production storage. */
export async function runGoalTrackerCheck(json = false): Promise<GoalTrackerCheckResult> {
  const errors: string[] = [];
  const logs: GoalLogEntry[] = [];
  const metrics: GoalMetricEntry[] = [];
  const traces: GoalTraceEntry[] = [];
  const boundary = createInMemoryGoalBoundary();
  const tracker = createGoalPersistenceTracker({
    boundary,
    clock: createGoalClock(() => new Date('2026-01-01T00:00:00.000Z')),
    telemetry: {
      log: (entry) => logs.push(entry),
      metric: (entry) => metrics.push(entry),
      trace: (entry) => traces.push(entry),
    },
  });

  const create = await tracker.create({
    commandId: 'check-create',
    id: 'check-goal',
    userId: 'check-user',
    name: 'Check goal',
    targetAmountCents: 100,
    strategy: 'capped',
  });
  if (!create.ok) errors.push(`create failed: ${create.error?.code ?? 'unknown'}`);

  const contribute = await tracker.contribute({
    commandId: 'check-contribute',
    goalId: 'check-goal',
    amountCents: 250,
  });
  if (!contribute.ok) errors.push(`contribute failed: ${contribute.error?.code ?? 'unknown'}`);
  else if (
    contribute.value?.currentAmountCents !== 100 ||
    contribute.value.status !== 'completed'
  ) {
    errors.push('capped contribution did not complete at the target');
  }

  const replay = await tracker.contribute({
    commandId: 'check-contribute',
    goalId: 'check-goal',
    amountCents: 250,
  });
  if (!replay.ok || !replay.replayed) errors.push('command replay was not idempotent');

  const progress = await tracker.progress('check-goal');
  if (!progress.ok || progress.value?.percentComplete !== 100) errors.push('progress failed');

  const archive = await tracker.archive({ commandId: 'check-archive', goalId: 'check-goal' });
  if (!archive.ok || archive.value?.status !== 'archived') errors.push('archive failed');

  const invalid = await tracker.create({
    commandId: 'check-invalid',
    id: 'invalid-goal',
    userId: 'check-user',
    name: 'Invalid',
    targetAmountCents: 100,
    strategy: 'unknown' as any,
  });
  if (invalid.ok || invalid.error?.code !== 'UNSUPPORTED_STRATEGY') {
    errors.push('unsupported strategy was not rejected');
  }

  const ok = errors.length === 0;
  const summary = {
    ok,
    errors,
    strategySchemaVersion: GOAL_TRACKER_SCHEMA_VERSION,
    persistenceSchemaVersion: GOAL_PERSISTENCE_SCHEMA_VERSION,
    events: { logs: logs.length, metrics: metrics.length, traces: traces.length },
  };
  const output = json
    ? JSON.stringify(summary, null, 2)
    : ok
      ? `Goal tracker boundary is valid (${GOAL_PERSISTENCE_SCHEMA_VERSION} schemas, ${logs.length} events).`
      : `Goal tracker boundary is invalid:\n${errors.map((error) => `- ${error}`).join('\n')}`;

  return { ok, errors, output, events: summary.events };
}

export async function main(args: readonly string[] = process.argv.slice(2)): Promise<number> {
  try {
    const options = parseArgs(args);
    if (options.help) {
      process.stdout.write('Usage: npm run goal-tracker:check -- [--json]\n');
      return 0;
    }
    if (!options.check) {
      process.stderr.write('Use --check to exercise the goal tracker boundary.\n');
      return 2;
    }
    const result = await runGoalTrackerCheck(options.json);
    (result.ok ? process.stdout : process.stderr).write(`${result.output}\n`);
    return result.ok ? 0 : 1;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

if (require.main === module) {
  void main().then((code) => {
    process.exitCode = code;
  });
}
