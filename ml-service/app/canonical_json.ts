import { createHash } from 'crypto';

export function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    const source = value as Record<string, unknown>;
    for (const key of Object.keys(source).sort()) {
      sorted[key] = canonicalizeValue(source[key]);
    }
    return sorted;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

export function sha256Hex(value: string | Uint8Array): string {
  const input = typeof value === 'string' ? value : Buffer.from(value);
  return createHash('sha256').update(input).digest('hex');
}
