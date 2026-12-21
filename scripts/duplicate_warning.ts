import * as fs from 'node:fs';
import {
  createDuplicateWarningBoundary,
  DuplicateWarningError,
  type DuplicateWarningDecision,
  type DuplicateWarningPolicy,
  type SubscriptionCandidate,
} from '../backend/src/services/duplicate_warning';

export interface DuplicateWarningScriptPayload {
  candidate: SubscriptionCandidate;
  existing: SubscriptionCandidate[];
  policy?: Partial<DuplicateWarningPolicy>;
}

export interface DuplicateWarningCliOptions {
  inputPath?: string;
  format: 'json' | 'text';
  failOnHigh: boolean;
  amountToleranceRatio?: number;
}

export interface DuplicateWarningCliResult {
  exitCode: number;
  output: string;
  decision?: DuplicateWarningDecision;
}

export function parseDuplicateWarningArgs(argv: ReadonlyArray<string>): DuplicateWarningCliOptions {
  const options: DuplicateWarningCliOptions = {
    format: 'json',
    failOnHigh: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--input' && argv[i + 1]) {
      options.inputPath = argv[i + 1];
      i += 1;
    } else if (arg === '--format' && argv[i + 1]) {
      const fmt = argv[i + 1];
      if (fmt !== 'json' && fmt !== 'text') {
        throw new DuplicateWarningError('INVALID_INPUT', `Unsupported format: ${fmt}`);
      }
      options.format = fmt;
      i += 1;
    } else if (arg === '--tolerance' && argv[i + 1]) {
      options.amountToleranceRatio = Number(argv[i + 1]);
      i += 1;
    } else if (arg === '--fail-on-high') {
      options.failOnHigh = true;
    }
  }

  return options;
}

export function evaluateDuplicateWarningPayload(
  payload: DuplicateWarningScriptPayload,
  cliOptions: DuplicateWarningCliOptions
): DuplicateWarningCliResult {
  const boundary = createDuplicateWarningBoundary({
    policy: {
      ...(payload.policy ?? {}),
      ...(cliOptions.amountToleranceRatio !== undefined
        ? { amountToleranceRatio: cliOptions.amountToleranceRatio }
        : {}),
    },
  });

  const decision = boundary.evaluate(payload.candidate, payload.existing);
  const shouldFail = cliOptions.failOnHigh && decision.severity === 'high' && !decision.suppressed;
  const summary =
    `severity=${decision.severity} ` +
    `score=${decision.highestScore} matches=${decision.matches.length}`;
  const output = cliOptions.format === 'json' ? JSON.stringify(decision, null, 2) : summary;

  return {
    exitCode: shouldFail ? 2 : 0,
    output,
    decision,
  };
}

export function runDuplicateWarningCli(
  argv: ReadonlyArray<string>,
  readFile: (path: string) => string = (filePath) => fs.readFileSync(filePath, 'utf8')
): DuplicateWarningCliResult {
  try {
    const options = parseDuplicateWarningArgs(argv);
    if (!options.inputPath) {
      throw new DuplicateWarningError('INVALID_INPUT', '--input <file.json> is required');
    }
    const raw = readFile(options.inputPath);
    const payload = JSON.parse(raw) as DuplicateWarningScriptPayload;
    return evaluateDuplicateWarningPayload(payload, options);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      exitCode: 1,
      output: JSON.stringify({ error: message }),
    };
  }
}

if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
  const result = runDuplicateWarningCli(process.argv.slice(2));
  process.stdout.write(`${result.output}\n`);
  process.exitCode = result.exitCode;
}
