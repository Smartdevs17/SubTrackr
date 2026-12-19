import type { FeedSnapshot, FeedStore } from './types';

export class InMemoryFeedStore implements FeedStore {
  private readonly entries = new Map<string, FeedSnapshot>();

  async get(feedId: string): Promise<FeedSnapshot | null> {
    return this.entries.get(feedId) ?? null;
  }

  async put(feedId: string, snapshot: FeedSnapshot): Promise<void> {
    this.entries.set(feedId, snapshot);
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }

  snapshot(feedId: string): FeedSnapshot | null {
    return this.entries.get(feedId) ?? null;
  }
}
