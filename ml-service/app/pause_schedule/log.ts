import { randomUUID } from 'crypto';
import { canonicalJson, sha256Hex } from '../canonical_json';

export const PAUSE_LOG_GENESIS_HASH = '0'.repeat(64);

export interface PauseDecisionEvent {
  id: string;
  type: 'evaluated' | 'allowed' | 'denied';
  subscriptionId: string;
  userId: string;
  decision: 'allow' | 'deny';
  codes: string[];
  timestamp: number;
}

export interface PauseLogEntry extends PauseDecisionEvent {
  prevHash: string;
  hash: string;
}

export interface PauseLogVerifyResult {
  valid: boolean;
  firstInvalidIndex: number | null;
}

export function computePauseLogHash(entry: Omit<PauseLogEntry, 'hash'>): string {
  const withoutHash: Record<string, unknown> = { ...entry };
  delete withoutHash.hash;
  return sha256Hex(canonicalJson(withoutHash));
}

export class PauseDecisionLog {
  private entries: PauseLogEntry[] = [];

  append(
    event: Omit<PauseDecisionEvent, 'id' | 'timestamp'> &
      Partial<Pick<PauseDecisionEvent, 'id' | 'timestamp'>>,
    options: { now?: number; id?: string } = {},
  ): PauseLogEntry {
    const timestamp = options.now ?? event.timestamp ?? Date.now();
    const prevHash =
      this.entries.length === 0 ? PAUSE_LOG_GENESIS_HASH : this.entries[this.entries.length - 1].hash;
    const base: Omit<PauseLogEntry, 'hash'> = {
      id: options.id ?? event.id ?? randomUUID(),
      type: event.type,
      subscriptionId: event.subscriptionId,
      userId: event.userId,
      decision: event.decision,
      codes: [...event.codes],
      timestamp,
      prevHash,
    };
    const entry: PauseLogEntry = { ...base, hash: computePauseLogHash(base) };
    this.entries.push(entry);
    return entry;
  }

  verify(): PauseLogVerifyResult {
    let previous = PAUSE_LOG_GENESIS_HASH;
    for (let index = 0; index < this.entries.length; index += 1) {
      const entry = this.entries[index];
      if (entry.prevHash !== previous || computePauseLogHash(entry) !== entry.hash) {
        return { valid: false, firstInvalidIndex: index };
      }
      previous = entry.hash;
    }
    return { valid: true, firstInvalidIndex: null };
  }

  getChain(): readonly PauseLogEntry[] {
    return this.entries;
  }

  getHead(): PauseLogEntry | null {
    return this.entries[this.entries.length - 1] ?? null;
  }

  toJSON(): PauseLogEntry[] {
    return this.entries.map((entry) => ({ ...entry, codes: [...entry.codes] }));
  }
}
