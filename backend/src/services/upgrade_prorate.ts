import {
  calculateUpgradeProration,
  type UpgradeProratePolicy,
  type UpgradeProrateQuote,
  type UpgradeProrateResult,
  UpgradeProrateError,
} from '../../../packages/categorization/upgrade_prorate';

export interface UpgradeProrateLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface UpgradeProrateMetrics {
  increment(name: string, value?: number, tags?: Record<string, string>): void;
  observe?(name: string, value: number, tags?: Record<string, string>): void;
}

export interface UpgradeProrateServiceOptions {
  policy?: Partial<UpgradeProratePolicy>;
  now?: () => number;
  logger?: UpgradeProrateLogger;
  metrics?: UpgradeProrateMetrics;
}

export class UpgradeProrateService {
  private readonly policy?: Partial<UpgradeProratePolicy>;
  private readonly now: () => number;
  private readonly logger?: UpgradeProrateLogger;
  private readonly metrics?: UpgradeProrateMetrics;

  constructor(options: UpgradeProrateServiceOptions = {}) {
    this.policy = options.policy;
    this.now = options.now ?? (() => Date.now());
    this.logger = options.logger;
    this.metrics = options.metrics;
  }

  quote(input: unknown): UpgradeProrateResult {
    try {
      const result = calculateUpgradeProration(input as UpgradeProrateQuote, {
        now: this.now(),
        policy: this.policy,
      });
      this.metrics?.increment('upgrade_prorate.accepted_total', 1);
      this.metrics?.observe?.('upgrade_prorate.quote_age_ms', result.quoteAgeMs);
      this.logger?.info('upgrade_prorate.accepted', {
        quoteId: result.quoteId,
        subscriptionId: result.subscriptionId,
        quoteAgeMs: result.quoteAgeMs,
      });
      return result;
    } catch (error) {
      const code = error instanceof UpgradeProrateError ? error.code : 'INVALID_INPUT';
      this.metrics?.increment('upgrade_prorate.rejected_total', 1, { reason: code.toLowerCase() });
      this.logger?.warn('upgrade_prorate.rejected', {
        code,
        message: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }
}
