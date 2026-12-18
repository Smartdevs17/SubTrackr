import {
  buildSubscriptionFeed,
  ICalFeedError,
  type SubscriptionRenewal,
} from '../../../../packages/subscriptions/iCal_feed';
import {
  ICalFeedError as WorkerFeedError,
  type FeedDefinition,
  type FeedSnapshot,
  type ICalFeedEvent,
  type ICalFeedFailure,
  type ICalFeedMetrics,
  type ICalFeedTickResult,
  type ICalFeedWorkerOptions,
} from './types';

function freshMetrics(): ICalFeedMetrics {
  return { ticks: 0, built: 0, unchanged: 0, published: 0, failed: 0, lastDurationMs: 0 };
}

function selectSubscriptions(
  feed: FeedDefinition,
  subscriptions: readonly SubscriptionRenewal[]
): SubscriptionRenewal[] {
  return subscriptions.filter((subscription) => {
    if (feed.subscriptionIds && !feed.subscriptionIds.includes(subscription.id)) {
      return false;
    }
    if (feed.statuses && subscription.status && !feed.statuses.includes(subscription.status)) {
      return false;
    }
    return true;
  });
}

function errorCode(error: unknown): string {
  if (error instanceof ICalFeedError) {
    return error.code;
  }
  if (error instanceof WorkerFeedError) {
    return error.code;
  }
  return 'UNEXPECTED';
}

export class ICalFeedWorker {
  private readonly options: ICalFeedWorkerOptions;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private metrics = freshMetrics();

  constructor(options: ICalFeedWorkerOptions) {
    this.options = options;
  }

  start(): void {
    if (this.timer) {
      return;
    }
    const interval = this.options.pollIntervalMs ?? 60_000;
    this.timer = setInterval(() => {
      void this.tick();
    }, interval);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  getMetrics(): ICalFeedMetrics {
    return { ...this.metrics };
  }

  resetMetrics(): void {
    this.metrics = freshMetrics();
  }

  private emit(event: ICalFeedEvent): void {
    this.metrics[event.type] += 1;
    try {
      this.options.onEvent?.(event);
      this.options.onMetrics?.(this.getMetrics());
    } catch (error) {
      this.options.logger?.error?.('ical-feed telemetry failed', { error: String(error) });
    }
  }

  async tick(): Promise<ICalFeedTickResult> {
    if (this.ticking) {
      return { feeds: 0, published: 0, unchanged: 0, failures: [] };
    }
    this.ticking = true;
    const startedAt = this.options.now?.() ?? Date.now();
    const result: ICalFeedTickResult = { feeds: 0, published: 0, unchanged: 0, failures: [] };

    try {
      for (const feed of this.options.feeds) {
        result.feeds += 1;
        const feedStartedAt = this.options.now?.() ?? Date.now();
        try {
          if (!feed || typeof feed.id !== 'string' || feed.id.length === 0) {
            throw new WorkerFeedError('Feed id is required', 'INVALID_FEED', false);
          }
          let subscriptions: SubscriptionRenewal[];
          try {
            subscriptions = await this.options.source.list(feed);
          } catch (error) {
            throw new WorkerFeedError(
              error instanceof Error ? error.message : 'Subscription source failed',
              'SOURCE_FAILED'
            );
          }
          const built = buildSubscriptionFeed(selectSubscriptions(feed, subscriptions), {
            ...feed.feedOptions,
            calendarName:
              feed.calendarName ?? feed.feedOptions?.calendarName ?? 'SubTrackr renewals',
            now: new Date(startedAt),
          });
          const durationMs = (this.options.now?.() ?? Date.now()) - feedStartedAt;
          this.emit({
            type: 'built',
            feedId: feed.id,
            at: new Date(startedAt).toISOString(),
            durationMs,
            etag: built.etag,
            eventCount: built.eventCount,
          });

          const existing = await this.options.store.get(feed.id);
          if (existing?.etag === built.etag) {
            result.unchanged += 1;
            this.emit({
              type: 'unchanged',
              feedId: feed.id,
              at: new Date(startedAt).toISOString(),
              durationMs,
              etag: built.etag,
            });
            continue;
          }

          const snapshot: FeedSnapshot = {
            ...built,
            publishedAt: this.options.now?.() ?? Date.now(),
          };
          try {
            await this.options.store.put(feed.id, snapshot);
          } catch (error) {
            throw new WorkerFeedError(
              error instanceof Error ? error.message : 'Feed store failed',
              'STORE_FAILED'
            );
          }
          result.published += 1;
          this.emit({
            type: 'published',
            feedId: feed.id,
            at: new Date(startedAt).toISOString(),
            durationMs,
            etag: built.etag,
            eventCount: built.eventCount,
          });
        } catch (error) {
          const failure: ICalFeedFailure = {
            feedId: feed?.id ?? 'unknown',
            code: errorCode(error),
            message: error instanceof Error ? error.message : String(error),
          };
          result.failures.push(failure);
          this.emit({
            type: 'failed',
            feedId: failure.feedId,
            at: new Date(startedAt).toISOString(),
            durationMs: (this.options.now?.() ?? Date.now()) - feedStartedAt,
            error: failure.code,
          });
          this.options.logger?.error?.('ical-feed job failed', { ...failure });
        }
      }
    } finally {
      this.metrics.ticks += 1;
      this.metrics.lastDurationMs = (this.options.now?.() ?? Date.now()) - startedAt;
      this.options.onMetrics?.(this.getMetrics());
      this.ticking = false;
    }

    return result;
  }
}
