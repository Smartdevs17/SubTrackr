import { YearInReviewError, type YearInReviewJobPayload } from './types';

export function yearInReviewJobId(payload: YearInReviewJobPayload): string {
  return `year-in-review:${encodeURIComponent(payload.userId.trim())}:${payload.year}`;
}

export function validateYearInReviewPayload(
  payload: unknown
): asserts payload is YearInReviewJobPayload {
  if (!payload || typeof payload !== 'object') {
    throw new YearInReviewError('Job payload is required', 'INVALID_PAYLOAD', false);
  }
  if (
    !('userId' in payload) ||
    typeof payload.userId !== 'string' ||
    payload.userId.trim().length === 0
  ) {
    throw new YearInReviewError('userId must be a non-empty string', 'INVALID_PAYLOAD', false);
  }
  if (
    !('year' in payload) ||
    typeof payload.year !== 'number' ||
    !Number.isInteger(payload.year) ||
    payload.year < 1 ||
    payload.year > 9999
  ) {
    throw new YearInReviewError('year must be an integer from 1 to 9999', 'INVALID_PAYLOAD', false);
  }
  if (
    'attempt' in payload &&
    payload.attempt !== undefined &&
    (typeof payload.attempt !== 'number' ||
      !Number.isInteger(payload.attempt) ||
      payload.attempt < 0)
  ) {
    throw new YearInReviewError('attempt must be a non-negative integer', 'INVALID_PAYLOAD', false);
  }
}
