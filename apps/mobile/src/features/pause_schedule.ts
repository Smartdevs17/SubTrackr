import {
  createPauseScheduleService,
  DEFAULT_PAUSE_LIMITS,
  evaluatePauseSchedule,
  PAUSE_DENIAL_MESSAGES,
  PauseDecisionLog,
  type PauseDecision,
  type PauseDenialCode,
  type PauseLimits,
  type PauseLogEntry,
  type PauseScheduleRequest,
} from '../../../../ml-service/app/pause_schedule';

export {
  createPauseScheduleService,
  DEFAULT_PAUSE_LIMITS,
  evaluatePauseSchedule,
  PAUSE_DENIAL_MESSAGES,
  PauseDecisionLog,
  type PauseDecision,
  type PauseDenialCode,
  type PauseLimits,
  type PauseLogEntry,
  type PauseScheduleRequest,
};

export interface PauseScheduleFormValues {
  subscriptionId: string;
  days: number;
  startAt: Date | string | number;
  reason: string;
  role: string;
  nextRenewalAt?: Date | string | number;
  pausesUsedThisYear?: number;
  activePauses?: number;
  overlappingPause?: boolean;
}

export interface PauseScheduleValidation {
  allowed: boolean;
  codes: string[];
  message?: string;
}

export function buildPauseScheduleRequest(
  values: PauseScheduleFormValues,
  userId: string
): PauseScheduleRequest {
  return {
    subscriptionId: values.subscriptionId,
    userId,
    role: values.role,
    startAt: values.startAt,
    days: values.days,
    reason: values.reason,
    pausesUsedThisYear: values.pausesUsedThisYear ?? 0,
    activePauses: values.activePauses ?? 0,
    ...(values.nextRenewalAt === undefined ? {} : { nextRenewalAt: values.nextRenewalAt }),
    ...(values.overlappingPause === undefined ? {} : { overlappingPause: values.overlappingPause }),
  };
}

export function validatePauseScheduleInput(
  request: PauseScheduleRequest,
  now: number = Date.now()
): PauseScheduleValidation {
  const decision: PauseDecision = evaluatePauseSchedule(request, undefined, now);
  return {
    allowed: decision.allowed,
    codes: decision.codes,
    ...(decision.allowed ? {} : { message: PAUSE_DENIAL_MESSAGES[decision.code] }),
  };
}
