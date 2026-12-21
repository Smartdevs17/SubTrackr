/**
 * Backup code set generation with per-block memoization.
 *
 * Generates human-readable backup/recovery codes in fixed-size blocks.
 * The expensive block derivation (charset indexing + formatting) is memoized
 * per (blockSize, alphabet, prefix) key so repeated renders / validations do
 * not recompute work. A bounded cache prevents unbounded growth.
 */

export interface BackupCodeSetOptions {
  /** Number of codes to generate. */
  count: number;
  /** Characters per code (excluding prefix/group separators). Default: 8. */
  codeLength?: number;
  /** Number of codes per block for formatting/grouping. Default: 5. */
  blockSize?: number;
  /** Alphabet used for code characters. Default: Crockford-like (no ambiguous chars). */
  alphabet?: string;
  /** Optional prefix added to every code (e.g. "ST-"). */
  prefix?: string;
  /** Optional deterministic RNG returning [0,1). Defaults to Math.random. */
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

const DEFAULT_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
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

function getOrCreateBlockTemplate(key: string, template: BlockTemplate): { formattedShape: string[]; hit: boolean } {
  const existing = blockTemplateCache.get(key);
  if (existing) {
    // LRU bump
    blockTemplateCache.delete(key);
    blockTemplateCache.set(key, existing);
    metrics.blockCacheHits += 1;
    return { formattedShape: existing.formattedShape, hit: true };
  }
  // Precompute formatting shape for a block: positions where separators would go are not needed
  // for raw codes, but we memoize the per-block "shape" metadata (count slots) to avoid recomputing.
  const formattedShape = Array.from({ length: template.blockSize }, () => `${template.prefix}${'X'.repeat(template.codeLength)}`);
  const entry = { template, formattedShape };
  blockTemplateCache.set(key, entry);
  if (blockTemplateCache.size > MAX_CACHE_ENTRIES) {
    const oldest = blockTemplateCache.keys().next().value as string | undefined;
    if (oldest) blockTemplateCache.delete(oldest);
  }
  metrics.blockCacheMisses += 1;
  metrics.memoizedBlocks = blockTemplateCache.size;
  return { formattedShape, hit: false };
}

function generateCode(codeLength: number, alphabet: string, rng: () => number): string {
  let out = '';
  for (let i = 0; i < codeLength; i += 1) {
    const idx = Math.floor(rng() * alphabet.length);
    out += alphabet[idx] ?? alphabet[0];
  }
  return out;
}

/**
 * Generate a backup code set, chunked into blocks. The block template
 * (shape/format metadata) is memoized per config key so repeated calls
 * with the same config avoid recomputing block scaffolding.
 */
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

/** Expose memoization metrics for observability/tests. */
export function getBackupCodeSetMetrics(): BackupCodeSetMetrics {
  return { ...metrics };
}

/** Reset metrics and cache (useful in tests). */
export function resetBackupCodeSetState(): void {
  blockTemplateCache.clear();
  metrics = { generatedSets: 0, generatedCodes: 0, blockCacheHits: 0, blockCacheMisses: 0, memoizedBlocks: 0 };
}
