export interface IcalFeedCacheEntry {
  value: string;
  expiresAt: number;
}

export interface IcalFeedCacheLookup {
  value: string;
  hit: boolean;
}

export class TurboIcalFeedCache {
  private readonly entries = new Map<string, IcalFeedCacheEntry>();

  constructor(private readonly ttlMs: number = 5 * 60 * 1000, private readonly now: () => number = Date.now) {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new Error('ICal feed cache TTL must be positive');
    }
  }

  getOrCreate(key: string, create: () => string): IcalFeedCacheLookup {
    const now = this.now();
    const existing = this.entries.get(key);
    if (existing && existing.expiresAt > now) {
      return { value: existing.value, hit: true };
    }

    if (existing) {
      this.entries.delete(key);
    }

    const value = create();
    this.entries.set(key, { value, expiresAt: now + this.ttlMs });
    return { value, hit: false };
  }

  invalidate(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  size(): number {
    return this.entries.size;
  }
}
