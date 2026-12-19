import { PauseDecisionLog, type PauseLogEntry } from './log';

export const DAY_MS = 24 * 60 * 60 * 1000;

export const PAUSE_DENIAL_MESSAGES: Record<string, string> = {
  INVALID_INPUT: 'The pause request is incomplete or contains an invalid date',
  INVALID_DURATION: 'Pause duration must be a whole number of days within the allowed range',
  INVALID_ROLE: 'Only an owner or admin may schedule a pause',
  INVALID_REASON: 'That pause reason is not allowed',
  PAST_START: 'The pause must start in the future',
  TOO_CLOSE_TO_RENEWAL: 'The pause starts too close to the next renewal date',
  PAUSE_LIMIT_REACHED: 'The yearly pause limit has been reached',
  OVERLAPPING_PAUSE: 'A pause is already active for this subscription',
};

export interface PauseLimits {
  minDays: number;
  maxDays: number;
  maxPausesPerYear: number;
  minNoticeDays: number;
  allowedRoles: readonly string[];
  allowedReasons: readonly string[];
}

export const DEFAULT_PAUSE_LIMITS: PauseLimits = {
  minDays: 7,
  maxDays: 90,
  maxPausesPerYear: 2,
  minNoticeDays: 7,
  allowedRoles: ['owner', 'admin'],
  allowedReasons: ['financial', 'travel', 'temporary'],
};

export interface PauseScheduleRequest {
  subscriptionId: string;
  userId: string;
  role: string;
  startAt: Date | string | number;
  days: number;
  reason: string;
  pausesUsedThisYear: number;
  activePauses: number;
  nextRenewalAt?: Date | string | number;
  overlappingPause?: boolean;
}

export type PauseDenialCode = keyof typeof PAUSE_DENIAL_MESSAGES | 'ALLOWED';

export interface PauseDecision {
  allowed: boolean;
  code: PauseDenialCode;
  codes: PauseDenialCode[];
  messages: string[];
  evaluatedAt: number;
}

export interface PauseScheduleEvent {
  type: 'allowed' | 'denied';
  subscriptionId: string;
  userId: string;
  codes: PauseDenialCode[];
  at: string;
  durationMs: number;
}

export interface PauseScheduleMetrics {
  evaluated: number;
  allowed: number;
  denied: number;
}

export interface PauseScheduleServiceOptions {
  limits?: PauseLimits;
  log?: PauseDecisionLog;
  now?: () => number;
  onEvent?: (event: PauseScheduleEvent) => void;
  onMetrics?: (metrics: PauseScheduleMetrics) => void;
}

function toDate(value: Date | string | number): Date | null {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function evaluatePauseSchedule(
  request: PauseScheduleRequest,
  limits: PauseLimits = DEFAULT_PAUSE_LIMITS,
  now: number = Date.now(),
): PauseDecision {
  const codes: PauseDenialCode[] = [];
  let start: Date | null = null;

  if (
    request === null ||
    typeof request !== 'object' ||
    typeof request.subscriptionId !== 'string' ||
    request.subscriptionId.length === 0 ||
    typeof request.userId !== 'string' ||
    request.userId.length === 0 ||
    typeof request.role !== 'string' ||
    typeof request.reason !== 'string'
  ) {
    codes.push('INVALID_INPUT');
  } else {
    start = toDate(request.startAt);
    const renewal =
      request.nextRenewalAt === undefined ? null : toDate(request.nextRenewalAt);
    if (!start || (request.nextRenewalAt !== undefined && !renewal)) {
      codes.push('INVALID_INPUT');
    }

    if (
      !Number.isInteger(request.days) ||
      request.days < limits.minDays ||
      request.days > limits.maxDays
    ) {
      codes.push('INVALID_DURATION');
    }
    if (!limits.allowedRoles.includes(request.role)) {
      codes.push('INVALID_ROLE');
    }
    if (!limits.allowedReasons.includes(request.reason)) {
      codes.push('INVALID_REASON');
    }
    if (start && start.getTime() < now) {
      codes.push('PAST_START');
    }
    if (
      start &&
      renewal &&
      renewal.getTime() - start.getTime() < limits.minNoticeDays * DAY_MS
    ) {
      codes.push('TOO_CLOSE_TO_RENEWAL');
    }
    if (
      !Number.isFinite(request.pausesUsedThisYear) ||
      !Number.isFinite(request.activePauses) ||
      request.pausesUsedThisYear + request.activePauses >= limits.maxPausesPerYear
    ) {
      codes.push('PAUSE_LIMIT_REACHED');
    }
    if (request.overlappingPause === true) {
      codes.push('OVERLAPPING_PAUSE');
    }
  }

  return {
    allowed: codes.length === 0,
    code: codes[0] ?? 'ALLOWED',
    codes,
    messages: codes.map((code) => PAUSE_DENIAL_MESSAGES[code] ?? 'Pause request rejected'),
    evaluatedAt: now,
  };
}

export function createPauseScheduleService(options: PauseScheduleServiceOptions = {}) {
  const limits = options.limits ?? DEFAULT_PAUSE_LIMITS;
  const log = options.log ?? new PauseDecisionLog();
  const now = options.now ?? Date.now;
  let metrics: PauseScheduleMetrics = { evaluated: 0, allowed: 0, denied: 0 };

  return {
    evaluate(request: PauseScheduleRequest): PauseDecision {
      return evaluatePauseSchedule(request, limits, now());
    },
    evaluateAndRecord(
      request: PauseScheduleRequest,
    ): { decision: PauseDecision; entry: PauseLogEntry } {
      const startedAt = now();
      const decision = evaluatePauseSchedule(request, limits, startedAt);
      const entry = log.append(
        {
          type: decision.allowed ? 'allowed' : 'denied',
          subscriptionId: request?.subscriptionId ?? 'unknown',
          userId: request?.userId ?? 'unknown',
          decision: decision.allowed ? 'allow' : 'deny',
          codes: decision.codes,
        },
        { now: startedAt },
      );
      metrics = {
        evaluated: metrics.evaluated + 1,
        allowed: metrics.allowed + (decision.allowed ? 1 : 0),
        denied: metrics.denied + (decision.allowed ? 0 : 1),
      };
      options.onEvent?.({
        type: decision.allowed ? 'allowed' : 'denied',
        subscriptionId: request?.subscriptionId ?? 'unknown',
        userId: request?.userId ?? 'unknown',
        codes: decision.codes,
        at: new Date(startedAt).toISOString(),
        durationMs: now() - startedAt,
      });
      options.onMetrics?.({ ...metrics });
      return { decision, entry };
    },
    getLog(): PauseDecisionLog {
      return log;
    },
    getMetrics(): PauseScheduleMetrics {
      return { ...metrics };
    },
    resetMetrics(): void {
      metrics = { evaluated: 0, allowed: 0, denied: 0 };
    },
  };
}
