/**
 * Prisma-facing trial activation boundary (issue #2509).
 *
 * A trial window is never activated from a raw payload. The store verifies the
 * signed grant, burns its nonce, and rejects a second active grant for the
 * same subscription. The in-process records are hash-chained so a later
 * migration to Prisma can keep the same audit guarantees.
 */

import { canonicalPayload, sha256Hex } from '../../../packages/subscriptions/ledger_entry';
import {
  TrialWindowError,
  TrialWindowGate,
  type SignedTrialWindow,
  type TrialWindowGateOptions,
  type TrialWindowMetrics,
} from '../../../packages/categorization/trial_window';

export * from '../../../packages/categorization/trial_window';

export const TRIAL_WINDOW_CHAIN_GENESIS_HASH = '0'.repeat(64);

export interface TrialWindowRecord {
  sequence: number;
  window: SignedTrialWindow;
  prevHash: string;
  hash: string;
  activatedAt: number;
  nonceHash: string;
}

export class TrialWindowStore {
  private readonly gate: TrialWindowGate;
  private readonly now: () => number;
  private readonly records: TrialWindowRecord[] = [];

  constructor(options: TrialWindowGateOptions) {
    this.gate = new TrialWindowGate(options);
    this.now = typeof options.now === 'function' ? options.now : () => options.now ?? Date.now();
  }

  /** Verify, burn the nonce and activate in one operation. */
  activate(
    window: SignedTrialWindow,
    context: Parameters<TrialWindowGate['activate']>[1] = {},
  ): TrialWindowRecord {
    const verified = this.gate.activate(window, context);
    if (!verified.ok) {
      throw verified.error;
    }
    const now = this.now();
    const active = this.records.some(
      (record) =>
        record.window.subscriptionId === verified.window.subscriptionId &&
        record.window.endsAt > now,
    );
    if (active) {
      throw new TrialWindowError('WINDOW_CONFLICT', 'Subscription already has an active trial');
    }
    const last = this.records[this.records.length - 1];
    const prevHash = last?.hash ?? TRIAL_WINDOW_CHAIN_GENESIS_HASH;
    const record: TrialWindowRecord = {
      sequence: this.records.length + 1,
      window: { ...verified.window },
      prevHash,
      hash: sha256Hex(`${prevHash}:${canonicalPayload(verified.window)}`),
      activatedAt: now,
      nonceHash: sha256Hex(verified.window.nonce),
    };
    this.records.push(record);
    return record;
  }

  getBySubscription(subscriptionId: string): TrialWindowRecord | undefined {
    return this.records.find((record) => record.window.subscriptionId === subscriptionId);
  }

  list(): TrialWindowRecord[] {
    return [...this.records];
  }

  verifyChain(): { valid: boolean; firstInvalidIndex: number | null } {
    let expectedPrev = TRIAL_WINDOW_CHAIN_GENESIS_HASH;
    for (let index = 0; index < this.records.length; index += 1) {
      const record = this.records[index];
      const expectedHash = sha256Hex(`${expectedPrev}:${canonicalPayload(record.window)}`);
      if (record.prevHash !== expectedPrev || record.hash !== expectedHash) {
        return { valid: false, firstInvalidIndex: index };
      }
      expectedPrev = record.hash;
    }
    return { valid: true, firstInvalidIndex: null };
  }

  getMetrics(): TrialWindowMetrics {
    return this.gate.getMetrics();
  }

  resetMetrics(): void {
    this.gate.resetMetrics();
  }

  get size(): number {
    return this.records.length;
  }
}

export function createTrialWindowStore(options: TrialWindowGateOptions): TrialWindowStore {
  return new TrialWindowStore(options);
}
