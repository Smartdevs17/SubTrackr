import type {
  YearInReviewEnqueueOptions,
  YearInReviewJobHandle,
  YearInReviewJobPayload,
  YearInReviewQueue,
} from './types';
import { YEAR_IN_REVIEW_JOB_NAME } from './types';
import { validateYearInReviewPayload, yearInReviewJobId } from './keys';

interface InMemoryJob extends YearInReviewJobHandle {
  id: string;
  enqueuedAt: number;
  runAt: number;
}

export class InMemoryYearInReviewQueue implements YearInReviewQueue {
  private readonly jobs: InMemoryJob[] = [];
  private sequence = 0;
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  async add(
    name: string,
    data: YearInReviewJobPayload,
    options: YearInReviewEnqueueOptions = {}
  ): Promise<YearInReviewJobHandle> {
    const now = this.now();
    const id = options.jobId ?? `${name}-${(this.sequence += 1)}-${now}`;
    const job: InMemoryJob = {
      id,
      data,
      enqueuedAt: now,
      runAt: now + Math.max(0, options.delay ?? 0),
    };
    const existing = this.jobs.findIndex((candidate) => candidate.id === id);
    if (existing >= 0) this.jobs[existing] = job;
    else this.jobs.push(job);
    return job;
  }

  async dequeue(): Promise<YearInReviewJobHandle | undefined> {
    const index = this.jobs.findIndex((job) => job.runAt <= this.now());
    if (index < 0) return undefined;
    const [job] = this.jobs.splice(index, 1);
    return { id: job.id, data: job.data };
  }

  stats(): { depth: number; ids: string[] } {
    return { depth: this.jobs.length, ids: this.jobs.map((job) => job.id) };
  }
}

export async function enqueueYearInReview(
  queue: YearInReviewQueue,
  payload: YearInReviewJobPayload,
  options: YearInReviewEnqueueOptions = {}
): Promise<YearInReviewJobHandle | void> {
  validateYearInReviewPayload(payload);
  if (options.delay !== undefined && (!Number.isFinite(options.delay) || options.delay < 0)) {
    throw new Error('delay must be a non-negative finite number');
  }
  return queue.add(
    YEAR_IN_REVIEW_JOB_NAME,
    { ...payload, userId: payload.userId.trim(), attempt: payload.attempt ?? 0 },
    {
      jobId: options.jobId ?? yearInReviewJobId(payload),
      delay: options.delay,
    }
  );
}
