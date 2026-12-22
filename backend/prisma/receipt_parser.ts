/**
 * Receipt parser repository with staged rollout (issue #2406).
 * The parser is exposed only to cohorts enabled by a percentage rollout.
 */

export interface ParsedReceipt {
  readonly merchant: string;
  readonly total: number;
  readonly currency: string;
  readonly purchasedAt: string;
}

export interface ReceiptParser {
  parse(raw: string): Promise<ParsedReceipt>;
}

export interface RolloutConfig {
  readonly enabled: boolean;
  /** 0–100 percentage of cohort keys that see the parser. */
  readonly percentage: number;
  readonly allowlist?: readonly string[];
}

export interface RolloutDecision {
  readonly enabled: boolean;
  readonly reason: 'disabled' | 'allowlisted' | 'cohort' | 'excluded';
}

export function decideRollout(config: RolloutConfig, cohortKey: string): RolloutDecision {
  if (!config.enabled || config.percentage <= 0)
    return { enabled: false, reason: 'disabled' };
  if (config.allowlist?.includes(cohortKey)) return { enabled: true, reason: 'allowlisted' };
  if (config.percentage >= 100) return { enabled: true, reason: 'cohort' };
  let hash = 0x811c9dc5;
  for (let i = 0; i < cohortKey.length; i++) {
    hash ^= cohortKey.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  const bucket = hash % 100;
  return bucket < config.percentage
    ? { enabled: true, reason: 'cohort' }
    : { enabled: false, reason: 'excluded' };
}

export async function parseReceiptForCohort(
  parser: ReceiptParser,
  config: RolloutConfig,
  cohortKey: string,
  raw: string
): Promise<{ decision: RolloutDecision; receipt?: ParsedReceipt }> {
  const decision = decideRollout(config, cohortKey);
  if (!decision.enabled) return { decision };
  return { decision, receipt: await parser.parse(raw) };
}
