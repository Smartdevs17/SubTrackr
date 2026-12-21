/**
 * Prisma-facing ledger append boundary (issue #2510).
 *
 * The store never accepts a raw entry: it must be signed by the caller's
 * scoped key, carry a fresh nonce, and pass the replay guard before it becomes
 * an immutable, hash-chained record. The in-process store is deliberately
 * small; replacing it with a Prisma transaction keeps the same guard semantics
 * because nonce consumption and insert happen in one operation.
 */

import { sha256Hex } from '../../../ml-service/app/canonical_json';
import {
  canonicalPayload,
  LedgerEntryError,
  LedgerEntryGate,
  type LedgerEntryGateOptions,
  type LedgerEntryMetrics,
  type SignedLedgerEntry,
} from '../../../packages/subscriptions/ledger_entry';

export * from '../../../packages/subscriptions/ledger_entry';

export const LEDGER_CHAIN_GENESIS_HASH = '0'.repeat(64);

export interface LedgerRecord {
  sequence: number;
  entry: SignedLedgerEntry;
  prevHash: string;
  hash: string;
  acceptedAt: number;
  nonceHash: string;
}

export interface LedgerAppendContext {
  expectedAccountId?: string;
  expectedActorId?: string;
  expectedScope?: string;
}

export class LedgerEntryStore {
  private readonly gate: LedgerEntryGate;
  private readonly now: () => number;
  private readonly records: LedgerRecord[] = [];
  private readonly ids = new Set<string>();

  constructor(options: LedgerEntryGateOptions) {
    this.gate = new LedgerEntryGate(options);
    this.now = typeof options.now === 'function' ? options.now : () => options.now ?? Date.now();
  }

  /** Verify, burn the nonce and append atomically. */
  append(entry: SignedLedgerEntry, context: LedgerAppendContext = {}): LedgerRecord {
    const verified = this.gate.accept(entry, context);
    if (!verified.ok) {
      throw verified.error;
    }
    if (this.ids.has(entry.id)) {
      throw new LedgerEntryError('STORE_CONFLICT', `Ledger entry ${entry.id} already exists`);
    }
    const last = this.records[this.records.length - 1];
    const prevHash = last?.hash ?? LEDGER_CHAIN_GENESIS_HASH;
    const acceptedAt = this.now();
    const record: LedgerRecord = {
      sequence: this.records.length + 1,
      entry: { ...verified.entry },
      prevHash,
      hash: sha256Hex(`${prevHash}:${canonicalPayload(verified.entry)}`),
      acceptedAt,
      nonceHash: sha256Hex(verified.entry.nonce),
    };
    this.ids.add(entry.id);
    this.records.push(record);
    return record;
  }

  getById(id: string): LedgerRecord | undefined {
    return this.records.find((record) => record.entry.id === id);
  }

  list(accountId?: string): LedgerRecord[] {
    return accountId === undefined
      ? [...this.records]
      : this.records.filter((record) => record.entry.accountId === accountId);
  }

  verifyChain(): { valid: boolean; firstInvalidIndex: number | null } {
    let expectedPrev = LEDGER_CHAIN_GENESIS_HASH;
    for (let index = 0; index < this.records.length; index += 1) {
      const record = this.records[index];
      const expectedHash = sha256Hex(`${expectedPrev}:${canonicalPayload(record.entry)}`);
      if (record.prevHash !== expectedPrev || record.hash !== expectedHash) {
        return { valid: false, firstInvalidIndex: index };
      }
      expectedPrev = record.hash;
    }
    return { valid: true, firstInvalidIndex: null };
  }

  getMetrics(): LedgerEntryMetrics {
    return this.gate.getMetrics();
  }

  resetMetrics(): void {
    this.gate.resetMetrics();
  }

  get size(): number {
    return this.records.length;
  }
}

export function createLedgerEntryStore(options: LedgerEntryGateOptions): LedgerEntryStore {
  return new LedgerEntryStore(options);
}
