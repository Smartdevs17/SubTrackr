import * as fs from 'node:fs';
import {
  buildDeviceTrustScreenModel,
  DeviceTrustGuardError,
  normalizeDeviceTrustRecord,
  transitionDeviceTrustRecord,
  type DeviceTrustAction,
  type DeviceTrustActorRole,
  type DeviceTrustRecord,
  type RawDeviceTrustInput,
} from '../apps/mobile/src/screens/device_trust_record';

export interface DeviceTrustCliOptions {
  inputPath?: string;
  action?: DeviceTrustAction;
  actorId: string;
  actorRole: DeviceTrustActorRole;
  reason?: string;
  challengePassed?: boolean;
  dryRun: boolean;
}

export interface DeviceTrustCliResult {
  exitCode: number;
  output: string;
  records?: DeviceTrustRecord[];
}

export function parseDeviceTrustCliArgs(argv: ReadonlyArray<string>): DeviceTrustCliOptions {
  const options: DeviceTrustCliOptions = {
    actorId: 'system_cli',
    actorRole: 'admin',
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--input' && argv[i + 1]) {
      options.inputPath = argv[i + 1];
      i += 1;
    } else if (arg === '--action' && argv[i + 1]) {
      options.action = argv[i + 1] as DeviceTrustAction;
      i += 1;
    } else if (arg === '--actor' && argv[i + 1]) {
      options.actorId = argv[i + 1];
      i += 1;
    } else if (arg === '--role' && argv[i + 1]) {
      options.actorRole = argv[i + 1] as DeviceTrustActorRole;
      i += 1;
    } else if (arg === '--reason' && argv[i + 1]) {
      options.reason = argv[i + 1];
      i += 1;
    } else if (arg === '--challenge-passed') {
      options.challengePassed = true;
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    }
  }

  return options;
}

export function processDeviceTrustInputs(
  inputs: ReadonlyArray<RawDeviceTrustInput>,
  options: DeviceTrustCliOptions,
  nowMs: number = Date.now()
): { records: DeviceTrustRecord[]; summary: ReturnType<typeof buildDeviceTrustScreenModel> } {
  const normalized = inputs.map((raw) => normalizeDeviceTrustRecord(raw, nowMs));
  const records = options.action
    ? normalized.map((record) =>
        transitionDeviceTrustRecord(record, options.action as DeviceTrustAction, {
          actorId: options.actorId,
          actorRole: options.actorRole,
          reason: options.reason,
          challengePassed: options.challengePassed,
          nowMs,
        })
      )
    : normalized;

  const summary = buildDeviceTrustScreenModel(records, options.actorRole, nowMs);
  return { records, summary };
}

export function runDeviceTrustCli(
  argv: ReadonlyArray<string>,
  readFile: (path: string) => string = (filePath) => fs.readFileSync(filePath, 'utf8')
): DeviceTrustCliResult {
  try {
    const options = parseDeviceTrustCliArgs(argv);
    if (!options.inputPath) {
      throw new DeviceTrustGuardError('INVALID_RECORD', '--input <file.json> is required');
    }
    const parsed = JSON.parse(readFile(options.inputPath)) as RawDeviceTrustInput[];
    if (!Array.isArray(parsed)) {
      throw new DeviceTrustGuardError('INVALID_RECORD', 'Input JSON must be an array');
    }
    const result = processDeviceTrustInputs(parsed, options);
    return {
      exitCode: 0,
      output: JSON.stringify(result, null, 2),
      records: result.records,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      exitCode: 1,
      output: JSON.stringify({ error: message }),
    };
  }
}

if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
  const res = runDeviceTrustCli(process.argv.slice(2));
  process.stdout.write(`${res.output}\n`);
  process.exitCode = res.exitCode;
}
