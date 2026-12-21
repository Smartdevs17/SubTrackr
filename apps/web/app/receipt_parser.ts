/**
 * Receipt parse endpoint-style handler (framework-agnostic).
 * Uses schema-aware encoded cache so repeated equivalent payloads are served from memory.
 */
import { createReceiptParser, type ReceiptParseInput } from '../components/receipt_parser';

const parser = createReceiptParser({ maxCacheEntries: 512 });

export interface ReceiptParseRequest {
  method?: string;
  body?: unknown;
}

export interface ReceiptParseResponse {
  status(code: number): ReceiptParseResponse;
  json(body: unknown): void;
}

export function handleReceiptParse(req: ReceiptParseRequest, res: ReceiptParseResponse): void {
  if ((req.method ?? 'POST').toUpperCase() !== 'POST') {
    res.status(405).json({ ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'POST only' } });
    return;
  }
  try {
    const parsed = parser.parse((req.body ?? {}) as ReceiptParseInput);
    res.status(200).json({ ok: true, receipt: parsed, metrics: parser.getMetrics() });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid receipt';
    res.status(400).json({ ok: false, error: { code: 'INVALID_RECEIPT', message } });
  }
}

export const receiptParser = parser;
