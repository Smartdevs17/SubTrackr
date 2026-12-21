/**
 * Backup code set middleware.
 *
 * Exposes a small HTTP handler for generating backup codes and an in-memory
 * memoized block-template cache so repeated requests with the same shape do not
 * recompute block scaffolding. This keeps the hot path bounded and observable.
 */

import type { Request, Response } from 'express';

export interface BackupCodeSetOptions {
  count: number;
  codeLength?: number;
  blockSize?: number;
  alphabet?: string;
  prefix?: string;
  rng?: () => number;
}

export interface BackupCodeBlock {
  index: number;
  codes: string[];
}

export interface BackupCodeSetResult {
  codes: string[];
  blocks: BackupCodeBlock[];
  meta: {
    count: number;
    codeLength: number;
    blockSize: number;
    alphabetSize: number;
    cacheKey: string;
    cacheHit: boolean;
  };
}

export interface BackupCodeSetMetrics {
  generatedSets: number;
  generatedCodes: number;
  blockCacheHits: number;
  blockCacheMisses: number;
  memoizedBlocks: number;
}

const DEFAULT_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const DEFAULT_CODE_LENGTH = 8;
const DEFAULT_BLOCK_SIZE = 5;
const MAX_CACHE_ENTRIES = 256;

type BlockTemplate = { blockSize: number; codeLength: number; alphabet: string; prefix: string };

const blockTemplateCache = new Map<string, { template: BlockTemplate; formattedShape: string[] }>();
let metrics: BackupCodeSetMetrics = {
  generatedSets: 0,
  generatedCodes: 0,
  blockCacheHits: 0,
  blockCacheMisses: 0,
  memoizedBlocks: 0,
};

function cacheKey(opts: Required<Pick<BackupCodeSetOptions, 'codeLength' | 'blockSize' | 'alphabet' | 'prefix'>>): string {
  return JSON.stringify([opts.blockSize, opts.codeLength, opts.alphabet, opts.prefix]);
}

function normalizeOptions(options: BackupCodeSetOptions): Required<Omit<BackupCodeSetOptions, 'rng'>> & { rng: () => number } {
  const count = options.count;
  if (!Number.isInteger(count) || count <= 0 || count > 1000) {
    throw new Error('count must be an integer between 1 and 1000');
  }
  const codeLength = options.codeLength ?? DEFAULT_CODE_LENGTH;
  if (!Number.isInteger(codeLength) || codeLength < 4 || codeLength > 64) {
    throw new Error('codeLength must be an integer between 4 and 64');
  }
  const blockSize = options.blockSize ?? DEFAULT_BLOCK_SIZE;
  if (!Number.isInteger(blockSize) || blockSize < 1 || blockSize > 100) {
    throw new Error('blockSize must be an integer between 1 and 100');
  }
  const alphabet = options.alphabet ?? DEFAULT_ALPHABET;
  if (typeof alphabet !== 'string' || alphabet.length < 2 || new Set(alphabet).size !== alphabet.length) {
    throw new Error('alphabet must contain at least 2 unique characters');
  }
  const prefix = options.prefix ?? '';
  if (typeof prefix !== 'string' || prefix.length > 32) {
    throw new Error('prefix must be a string of length <= 32');
  }
  const rng = options.rng ?? Math.random;
  if (typeof rng !== 'function') throw new Error('rng must be a function');
  return { count, codeLength, blockSize, alphabet, prefix, rng };
}

function getOrCreateBlockTemplate(key: string, template: BlockTemplate): { hit: boolean } {
  const existing = blockTemplateCache.get(key);
  if (existing) {
    blockTemplateCache.delete(key);
    blockTemplateCache.set(key, existing);
    metrics.blockCacheHits += 1;
    return { hit: true };
  }
  const formattedShape = Array.from({ length: template.blockSize }, () => `${template.prefix}${'X'.repeat(template.codeLength)}`);
  blockTemplateCache.set(key, { template, formattedShape });
  if (blockTemplateCache.size > MAX_CACHE_ENTRIES) {
    const oldest = blockTemplateCache.keys().next().value as string | undefined;
    if (oldest) blockTemplateCache.delete(oldest);
  }
  metrics.blockCacheMisses += 1;
  metrics.memoizedBlocks = blockTemplateCache.size;
  return { hit: false };
}

function generateCode(codeLength: number, alphabet: string, rng: () => number): string {
  let out = '';
  for (let i = 0; i < codeLength; i += 1) {
    const idx = Math.floor(rng() * alphabet.length);
    const safeIdx = idx >= 0 && idx < alphabet.length ? idx : 0;
    out += alphabet[safeIdx];
  }
  return out;
}

export function generateBackupCodeSet(options: BackupCodeSetOptions): BackupCodeSetResult {
  const opts = normalizeOptions(options);
  const key = cacheKey(opts);
  const { hit } = getOrCreateBlockTemplate(key, {
    blockSize: opts.blockSize,
    codeLength: opts.codeLength,
    alphabet: opts.alphabet,
    prefix: opts.prefix,
  });

  const codes: string[] = [];
  for (let i = 0; i < opts.count; i += 1) {
    codes.push(`${opts.prefix}${generateCode(opts.codeLength, opts.alphabet, opts.rng)}`);
  }

  const blocks: BackupCodeBlock[] = [];
  for (let i = 0; i < codes.length; i += opts.blockSize) {
    blocks.push({ index: blocks.length, codes: codes.slice(i, i + opts.blockSize) });
  }

  metrics.generatedSets += 1;
  metrics.generatedCodes += codes.length;

  return {
    codes,
    blocks,
    meta: {
      count: opts.count,
      codeLength: opts.codeLength,
      blockSize: opts.blockSize,
      alphabetSize: opts.alphabet.length,
      cacheKey: key,
      cacheHit: hit,
    },
  };
}

export function getBackupCodeSetMetrics(): BackupCodeSetMetrics {
  return { ...metrics };
}

export function resetBackupCodeSetState(): void {
  blockTemplateCache.clear();
  metrics = { generatedSets: 0, generatedCodes: 0, blockCacheHits: 0, blockCacheMisses: 0, memoizedBlocks: 0 };
}

/** Express handler: POST /backup-codes/generate */
export function createBackupCodeSetHandler() {
  return function handleGenerateBackupCodeSet(req: Request, res: Response): void {
    try {
      const body = (req.body ?? {}) as Partial<BackupCodeSetOptions>;
      const result = generateBackupCodeSet({
        count: typeof body.count === 'number' ? body.count : 10,
        codeLength: body.codeLength,
        blockSize: body.blockSize,
        alphabet: body.alphabet,
        prefix: body.prefix,
      });
      res.status(200).json({ ok: true, ...result, metrics: getBackupCodeSetMetrics() });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Invalid request';
      res.status(400).json({ ok: false, error: { code: 'INVALID_INPUT', message } });
    }
  };
}
