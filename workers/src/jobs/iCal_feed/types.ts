import type {
  ICalFeedOptions,
  SubscriptionRenewal,
} from '../../../../packages/subscriptions/iCal_feed';

export interface FeedDefinition {
  id: string;
  calendarName?: string;
  subscriptionIds?: string[];
  statuses?: string[];
  feedOptions?: ICalFeedOptions;
}

export interface FeedSnapshot {
  etag: string;
  ical: string;
  eventCount: number;
  generatedAt: string;
  publishedAt: number;
}

export interface SubscriptionSource {
  list(feed: FeedDefinition): Promise<SubscriptionRenewal[]>;
}

export interface FeedStore {
  get(feedId: string): Promise<FeedSnapshot | null>;
  put(feedId: string, snapshot: FeedSnapshot): Promise<void>;
}

export type ICalFeedEventType = 'built' | 'unchanged' | 'published' | 'failed';

export interface ICalFeedEvent {
  type: ICalFeedEventType;
  feedId: string;
  at: string;
  durationMs: number;
  etag?: string;
  eventCount?: number;
  error?: string;
}

export interface ICalFeedMetrics {
  ticks: number;
  built: number;
  unchanged: number;
  published: number;
  failed: number;
  lastDurationMs: number;
}

export interface ICalFeedFailure {
  feedId: string;
  code: string;
  message: string;
}

export interface ICalFeedTickResult {
  feeds: number;
  published: number;
  unchanged: number;
  failures: ICalFeedFailure[];
}

export interface ICalFeedLogger {
  info?(message: string, meta?: Record<string, unknown>): void;
  warn?(message: string, meta?: Record<string, unknown>): void;
  error?(message: string, meta?: Record<string, unknown>): void;
}

export interface ICalFeedWorkerOptions {
  source: SubscriptionSource;
  store: FeedStore;
  feeds: readonly FeedDefinition[];
  pollIntervalMs?: number;
  onEvent?: (event: ICalFeedEvent) => void;
  onMetrics?: (metrics: ICalFeedMetrics) => void;
  logger?: ICalFeedLogger;
  now?: () => number;
}

export type ICalFeedErrorCode = 'SOURCE_FAILED' | 'STORE_FAILED' | 'INVALID_FEED' | 'UNEXPECTED';

export class ICalFeedError extends Error {
  readonly code: ICalFeedErrorCode;
  readonly retryable: boolean;

  constructor(message: string, code: ICalFeedErrorCode = 'UNEXPECTED', retryable = true) {
    super(message);
    this.name = 'ICalFeedError';
    this.code = code;
    this.retryable = retryable;
  }
}
