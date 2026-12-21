/**
 * Receipt parser with schema-aware encoding and memoized parse cache.
 *
 * Hot path: parsing receipt text/JSON payloads. We compute a schema-aware
 * cache key (schema version + normalized field projection) so equivalent
 * receipts hit cache even when insignificant formatting differs. Results are
 * memoized per key with a bounded LRU to cap memory.
 */

export type ReceiptSchemaVersion = 'v1';

export interface ReceiptLineItem {
  description: string;
  amountMinor: number;
  quantity: number;
}

export interface ParsedReceipt {
  schemaVersion: ReceiptSchemaVersion;
  merchant: string;
  currency: string;
  totalMinor: number;
  issuedAt: string | null;
  lineItems: ReceiptLineItem[];
}

export interface ReceiptParseInput {
  schemaVersion?: ReceiptSchemaVersion;
  merchant?: unknown;
  currency?: unknown;
  totalMinor?: unknown;
  total?: unknown;
  issuedAt?: unknown;
  date?: unknown;
  lineItems?: unknown;
}

export interface ReceiptParserMetrics {
  parses: number;
  cacheHits: number;
  cacheMisses: number;
  evictions: number;
  errors: number;
}

export interface ReceiptParserOptions {
  maxCacheEntries?: number;
  now?: () => number;
  logger?: { debug?: (m: string, meta?: Record<string, unknown>) => void; warn?: (m: string, meta?: Record<string, unknown>) => void };
  onMetrics?: (m: ReceiptParserMetrics) => void;
}

const DEFAULT_MAX = 256;

function asString(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function asMinor(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.round(v);
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) {
    // accept decimal major like "12.34"
    const n = Number(v);
    return Math.round(n * 100);
  }
  return 0;
}

function normalizeLineItems(v: unknown): ReceiptLineItem[] {
  if (!Array.isArray(v)) return [];
  return v
    .map((item) => {
      const obj = (item ?? {}) as Record<string, unknown>;
      const description = asString(obj.description ?? obj.name);
      const quantityRaw = obj.quantity;
      const quantity = typeof quantityRaw === 'number' && Number.isFinite(quantityRaw) && quantityRaw > 0 ? quantityRaw : 1;
      const amountMinor = asMinor(obj.amountMinor ?? obj.amount ?? obj.total);
      return { description, amountMinor, quantity };
    })
    .filter((li) => li.description || li.amountMinor !== 0);
}

function schemaAwareEncode(input: ReceiptParseInput): string {
  // Canonical projection: only schema-relevant fields, normalized.
  const canonical = {
    v: input.schemaVersion ?? 'v1',
    m: asString(input.merchant).toLowerCase(),
    c: asString(input.currency).toUpperCase() || 'USD',
    t: asMinor(input.totalMinor ?? input.total),
    d: asString(input.issuedAt ?? input.date) || null,
    li: normalizeLineItems(input.lineItems).map((li) => [li.description.toLowerCase(), li.amountMinor, li.quantity]),
  };
  return JSON.stringify(canonical);
}

export function parseReceipt(input: ReceiptParseInput): ParsedReceipt {
  const schemaVersion: ReceiptSchemaVersion = input.schemaVersion ?? 'v1';
  if (schemaVersion !== 'v1') {
    throw new Error(`Unsupported receipt schema version: ${String(schemaVersion)}`);
  }
  const merchant = asString(input.merchant);
  if (!merchant) throw new Error('merchant is required');
  const currency = (asString(input.currency).toUpperCase() || 'USD').slice(0, 3);
  const lineItems = normalizeLineItems(input.lineItems);
  const totalMinor = asMinor(input.totalMinor ?? input.total) || lineItems.reduce((s, li) => s + li.amountMinor * li.quantity, 0);
  const issuedAt = asString(input.issuedAt ?? input.date) || null;
  return { schemaVersion, merchant, currency, totalMinor, issuedAt, lineItems };
}

export function createReceiptParser(options: ReceiptParserOptions = {}) {
  const max = options.maxCacheEntries ?? DEFAULT_MAX;
  const cache = new Map<string, ParsedReceipt>();
  let metrics: ReceiptParserMetrics = { parses: 0, cacheHits: 0, cacheMisses: 0, evictions: 0, errors: 0 };

  function emit() { options.onMetrics?.({ ...metrics }); }

  function get(key: string): ParsedReceipt | undefined {
    const v = cache.get(key);
    if (!v) return undefined;
    // LRU bump
    cache.delete(key);
    cache.set(key, v);
    return v;
  }

  function set(key: string, value: ParsedReceipt): void {
    if (cache.has(key)) cache.delete(key);
    cache.set(key, value);
    while (cache.size > max) {
      const oldest = cache.keys().next().value as string | undefined;
      if (!oldest) break;
      cache.delete(oldest);
      metrics.evictions += 1;
    }
  }

  return {
    parse(input: ReceiptParseInput): ParsedReceipt {
      const key = schemaAwareEncode(input);
      const cached = get(key);
      if (cached) {
        metrics.cacheHits += 1;
        metrics.parses += 1;
        emit();
        options.logger?.debug?.('receipt_parser.cache_hit', { keyLen: key.length });
        return cached;
      }
      try {
        const parsed = parseReceipt(input);
        set(key, parsed);
        metrics.cacheMisses += 1;
        metrics.parses += 1;
        emit();
        options.logger?.debug?.('receipt_parser.parsed', { merchant: parsed.merchant, totalMinor: parsed.totalMinor });
        return parsed;
      } catch (err) {
        metrics.errors += 1;
        metrics.parses += 1;
        emit();
        options.logger?.warn?.('receipt_parser.error', { message: err instanceof Error ? err.message : String(err) });
        throw err;
      }
    },

    /** Expose the schema-aware key for observability/testing. */
    encodeKey(input: ReceiptParseInput): string {
      return schemaAwareEncode(input);
    },

    getMetrics(): ReceiptParserMetrics { return { ...metrics }; },
    resetMetrics(): void { metrics = { parses: 0, cacheHits: 0, cacheMisses: 0, evictions: 0, errors: 0 }; },
    clear(): void { cache.clear(); },
    size(): number { return cache.size; },
  };
}
