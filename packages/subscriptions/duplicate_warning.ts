/**
 * Duplicate warning loader (issue #2462).
 *
 * Request-scoped loader that unifies duplicate-subscription detection.
 * Each loader instance owns a small per-request cache/dedupe map so callers
 * can check the same fingerprint repeatedly without re-querying the source.
 */

export interface SubscriptionFingerprintInput {
  userId: string;
  name: string;
  amount: number;
  currency: string;
  billingCycle: string;
}

export interface SubscriptionFingerprint extends SubscriptionFingerprintInput {
  /** Stable normalized key used for request-scoped dedupe. */
  key: string;
}

export interface DuplicateCandidate {
  id: string;
  userId: string;
  name: string;
  amount: number;
  currency: string;
  billingCycle: string;
  status?: 'active' | 'paused' | 'cancelled' | 'trial';
}

export interface DuplicateWarning {
  fingerprint: string;
  duplicateOf: DuplicateCandidate;
  confidence: 'exact' | 'strong';
  message: string;
}

export interface DuplicateWarningSource {
  /** Return existing subscriptions that may duplicate the fingerprint. */
  findCandidates(fingerprint: SubscriptionFingerprint): Promise<readonly DuplicateCandidate[]>;
}

export interface DuplicateWarningLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface DuplicateWarningMetrics {
  increment(name: string, value?: number, tags?: Record<string, string>): void;
}

export interface DuplicateWarningLoaderOptions {
  logger?: DuplicateWarningLogger;
  metrics?: DuplicateWarningMetrics;
}

export interface DuplicateWarningLoader {
  /** Load (and cache) warnings for a fingerprint within this request scope. */
  load(input: SubscriptionFingerprintInput): Promise<readonly DuplicateWarning[]>;
  /** Load many fingerprints, reusing cached/in-flight work per key. */
  loadMany(inputs: readonly SubscriptionFingerprintInput[]): Promise<readonly (readonly DuplicateWarning[])[]>;
  /** Clear the request-scoped cache (for explicit lifecycle control). */
  clear(): void;
  /** Number of cached entries (for observability/tests). */
  size(): number;
}

function normalizeName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

function normalizeCurrency(currency: string): string {
  return currency.trim().toUpperCase();
}

function normalizeCycle(cycle: string): string {
  return cycle.trim().toLowerCase();
}

function assertFingerprintInput(input: SubscriptionFingerprintInput): void {
  if (!input.userId || !input.userId.trim()) throw new Error('userId is required');
  if (!input.name || !input.name.trim()) throw new Error('name is required');
  if (!Number.isFinite(input.amount) || input.amount < 0) {
    throw new Error('amount must be a non-negative finite number');
  }
  if (!input.currency || !input.currency.trim()) throw new Error('currency is required');
  if (!input.billingCycle || !input.billingCycle.trim()) throw new Error('billingCycle is required');
}

/** Build the canonical, normalized fingerprint for duplicate detection. */
export function buildSubscriptionFingerprint(
  input: SubscriptionFingerprintInput,
): SubscriptionFingerprint {
  assertFingerprintInput(input);
  const userId = input.userId.trim();
  const name = normalizeName(input.name);
  const amount = Number(input.amount.toFixed(2));
  const currency = normalizeCurrency(input.currency);
  const billingCycle = normalizeCycle(input.billingCycle);
  const key = [userId, name, amount.toFixed(2), currency, billingCycle].join('|');
  return { userId, name, amount, currency, billingCycle, key };
}

function confidenceFor(
  fingerprint: SubscriptionFingerprint,
  candidate: DuplicateCandidate,
): 'exact' | 'strong' | null {
  if (candidate.userId.trim() !== fingerprint.userId) return null;
  if (normalizeCurrency(candidate.currency) !== fingerprint.currency) return null;
  if (normalizeCycle(candidate.billingCycle) !== fingerprint.billingCycle) return null;
  if (Math.abs(candidate.amount - fingerprint.amount) > 0.01) return null;

  const candidateName = normalizeName(candidate.name);
  if (candidateName === fingerprint.name) return 'exact';
  if (candidateName.includes(fingerprint.name) || fingerprint.name.includes(candidateName)) {
    return 'strong';
  }
  return null;
}

/** Pure duplicate decision for a single candidate. */
export function detectDuplicateWarning(
  input: SubscriptionFingerprintInput,
  candidate: DuplicateCandidate,
): DuplicateWarning | null {
  const fingerprint = buildSubscriptionFingerprint(input);
  const confidence = confidenceFor(fingerprint, candidate);
  if (!confidence) return null;
  return {
    fingerprint: fingerprint.key,
    duplicateOf: candidate,
    confidence,
    message:
      confidence === 'exact'
        ? `Possible duplicate: "${candidate.name}" already exists with the same amount and billing cycle.`
        : `Possible duplicate: "${candidate.name}" looks similar to an existing subscription.`,
  };
}

/**
 * Create a request-scoped duplicate warning loader.
 *
 * The loader dedupes concurrent loads and caches results by fingerprint key.
 * A new loader should be created per request.
 */
export function createDuplicateWarningLoader(
  source: DuplicateWarningSource,
  options: DuplicateWarningLoaderOptions = {},
): DuplicateWarningLoader {
  const cache = new Map<string, Promise<readonly DuplicateWarning[]>>();
  const { logger, metrics } = options;

  function load(input: SubscriptionFingerprintInput): Promise<readonly DuplicateWarning[]> {
    const fingerprint = buildSubscriptionFingerprint(input);
    const existing = cache.get(fingerprint.key);
    if (existing) {
      metrics?.increment('duplicate_warning.cache_hit_total', 1);
      logger?.info('duplicate_warning.cache_hit', { fingerprint: fingerprint.key });
      return existing;
    }

    metrics?.increment('duplicate_warning.cache_miss_total', 1);
    logger?.info('duplicate_warning.load_started', { fingerprint: fingerprint.key });

    const promise = source
      .findCandidates(fingerprint)
      .then((candidates) => {
        const warnings = candidates
          .map((candidate) => detectDuplicateWarning(fingerprint, candidate))
          .filter((warning): warning is DuplicateWarning => warning !== null);
        metrics?.increment('duplicate_warning.loaded_total', 1, {
          duplicates: warnings.length > 0 ? 'true' : 'false',
        });
        logger?.info('duplicate_warning.load_completed', {
          fingerprint: fingerprint.key,
          candidates: candidates.length,
          warnings: warnings.length,
        });
        if (warnings.length > 0) {
          metrics?.increment('duplicate_warning.duplicate_detected_total', warnings.length);
          logger?.warn('duplicate_warning.detected', {
            fingerprint: fingerprint.key,
            count: warnings.length,
          });
        }
        return warnings;
      })
      .catch((error) => {
        cache.delete(fingerprint.key); // allow retry within the same request
        metrics?.increment('duplicate_warning.load_error_total', 1);
        logger?.warn('duplicate_warning.load_failed', {
          fingerprint: fingerprint.key,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      });

    cache.set(fingerprint.key, promise);
    return promise;
  }

  function loadMany(
    inputs: readonly SubscriptionFingerprintInput[],
  ): Promise<readonly (readonly DuplicateWarning[])[]> {
    return Promise.all(inputs.map((input) => load(input)));
  }

  return {
    load,
    loadMany,
    clear() {
      cache.clear();
    },
    size() {
      return cache.size;
    },
  };
}
