/**
 * Compare ordinary batch JSON with the version 1 upgrade-proration batch
 * service. This is an in-process benchmark, not an HTTP/network benchmark.
 *
 * Run with:
 *   corepack pnpm@11.17.0 exec tsx backend/benchmark/upgradeProrationBatchBenchmark.ts
 */

import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import { ok } from '../services/shared/apiResponse';
import { calculateExactProration } from '../services/billing/prorationEngine';
import {
  assertFiniteProrationResult,
  assertUpgradeProrationResponseSize,
  encodeUpgradeProrationBatch,
  MAX_UPGRADE_PRORATION_REQUEST_BYTES,
  upgradeProrationUtf8ByteLength,
  validateUpgradeProrationBatch,
} from '../../src/types/upgradeProrationBatch';
import type { ProrationCalculationRequest, ProrationCalculationResult } from '../../src/types/prorationCalculator';
import { BillingCycle } from '../../src/types/subscription';
import { calculateUpgradeProrationBatch } from '../src/services/upgrade_prorate/batchPreviewService';

type Format = 'ordinary' | 'tuple';
type Percentiles = { p50: number; p95: number; p99: number };
const NOOP_METRICS: {
  increment?: (name: string, value?: number, tags?: Record<string, string>) => void;
  timing?: (name: string, milliseconds: number, tags?: Record<string, string>) => void;
} = {};

function makeRequest(index: number): ProrationCalculationRequest {
  const month = index % 12;
  const cycleStart = Date.UTC(2026, month, 1);
  const cycleEnd = Date.UTC(2026, month + 1, 1);
  const currentPrice = 20 + (index % 17) * 2.37;
  const newPrice = index % 5 === 0 ? currentPrice - 4.11 : currentPrice + 7.13;
  const request: ProrationCalculationRequest = {
    currentPlanId: `old-${index % 7}`,
    currentPlanName: `Plan ${String.fromCharCode(65 + (index % 26))} ${index % 9}`,
    currentPrice,
    currentCycle: index % 3 === 0 ? BillingCycle.ANNUAL : BillingCycle.MONTHLY,
    newPlanId: `new-${index % 11}`,
    newPlanName: `Upgrade ${index % 13}`,
    newPrice,
    newCycle: index % 4 === 0 ? BillingCycle.ANNUAL : BillingCycle.MONTHLY,
    cycleStartDate: new Date(cycleStart).toISOString(),
    cycleEndDate: new Date(cycleEnd).toISOString(),
    effectiveDate: cycleStart + Math.floor((cycleEnd - cycleStart) * (0.1 + (index % 8) * 0.1)),
    precision: index % 2 === 0 ? 'day' : 'hour',
  };
  if (index % 3 !== 0) request.subscriptionId = `sub-${index}`;
  if (index % 4 === 0) request.mode = newPrice < currentPrice ? 'downgrade' : 'upgrade';
  if (index % 2 === 0) {
    request.config = { includeTax: true, defaultTaxRate: 5 + (index % 4), currency: 'USD' };
  }
  return request;
}

function publicFinancialResult(result: ProrationCalculationResult): unknown {
  const { id: _id, createdAt: _createdAt, breakdown, ...fields } = result;
  return { ...fields, breakdown: breakdown.map(({ id: _lineId, ...line }) => line) };
}

function quantiles(samples: number[]): Percentiles {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (percentile: number): number =>
    sorted[Math.min(sorted.length - 1, Math.ceil(percentile * sorted.length) - 1)] ?? 0;
  return {
    p50: Number(at(0.5).toFixed(4)),
    p95: Number(at(0.95).toFixed(4)),
    p99: Number(at(0.99).toFixed(4)),
  };
}

function timed(fn: () => unknown): number {
  const started = performance.now();
  fn();
  return performance.now() - started;
}

function ordinaryEncode(requests: readonly ProrationCalculationRequest[]): string {
  validateUpgradeProrationBatch(requests);
  const encoded = JSON.stringify({ items: requests });
  if (upgradeProrationUtf8ByteLength(encoded) > MAX_UPGRADE_PRORATION_REQUEST_BYTES) {
    throw new Error('Ordinary request exceeds the batch request limit');
  }
  return encoded;
}

function ordinaryDecode(encoded: string): ProrationCalculationRequest[] {
  if (upgradeProrationUtf8ByteLength(encoded) > MAX_UPGRADE_PRORATION_REQUEST_BYTES) {
    throw new Error('Ordinary request exceeds the batch request limit');
  }
  const frame: unknown = JSON.parse(encoded);
  if (
    frame === null ||
    typeof frame !== 'object' ||
    Array.isArray(frame) ||
    !('items' in frame) ||
    Object.keys(frame).length !== 1
  ) {
    throw new Error('Invalid ordinary batch envelope');
  }
  const items = frame.items;
  validateUpgradeProrationBatch(items);
  return Array.from(items);
}

function ordinaryProcess(requests: readonly ProrationCalculationRequest[]): string {
  const startedAt = performance.now();
  const encoded = ordinaryEncode(requests);
  const decoded = ordinaryDecode(encoded);
  const results = decoded.map(calculateExactProration);
  results.forEach(assertFiniteProrationResult);
  assertUpgradeProrationResponseSize(results);
  NOOP_METRICS.increment?.('subtrackr.upgradeProration.batch.success_total', 1);
  NOOP_METRICS.increment?.(
    'subtrackr.upgradeProration.batch.items_total',
    requests.length,
  );
  NOOP_METRICS.increment?.(
    'subtrackr.upgradeProration.batch.request_bytes_total',
    upgradeProrationUtf8ByteLength(encoded),
  );
  NOOP_METRICS.increment?.(
    'subtrackr.upgradeProration.batch.response_bytes_total',
    upgradeProrationUtf8ByteLength(JSON.stringify(results)),
  );
  NOOP_METRICS.timing?.(
    'subtrackr.upgradeProration.batch.duration_ms',
    performance.now() - startedAt,
  );
  return JSON.stringify(ok(results));
}

function tupleProcess(requests: readonly ProrationCalculationRequest[]): string {
  const encoded = encodeUpgradeProrationBatch(requests);
  const results = calculateUpgradeProrationBatch(encoded);
  return JSON.stringify(ok(results));
}

function run(): void {
  const results: Record<string, unknown>[] = [];
  for (const batchSize of [1, 10, 25, 50]) {
    const requests = Array.from({ length: batchSize }, (_, index) => makeRequest(index));
    const ordinaryRequest = ordinaryEncode(requests);
    const tupleRequest = encodeUpgradeProrationBatch(requests);
    const expected = requests.map(calculateExactProration).map(publicFinancialResult);
    const ordinaryResponse = ordinaryProcess(requests);
    const tupleResponse = tupleProcess(requests);

    if (
      !isDeepStrictEqual(
        JSON.parse(ordinaryResponse).data.map(publicFinancialResult),
        expected,
      ) ||
      !isDeepStrictEqual(JSON.parse(tupleResponse).data.map(publicFinancialResult), expected)
    ) {
      throw new Error(`Financial output mismatch for batch size ${batchSize}`);
    }

    const samples: Record<Format, number[]> = { ordinary: [], tuple: [] };
    for (let warmup = 0; warmup < 100; warmup += 1) {
      const order: Format[] = warmup % 2 === 0 ? ['ordinary', 'tuple'] : ['tuple', 'ordinary'];
      for (const format of order) {
        if (format === 'ordinary') ordinaryProcess(requests);
        else tupleProcess(requests);
      }
    }
    for (let iteration = 0; iteration < 400; iteration += 1) {
      const order: Format[] =
        iteration % 2 === 0 ? ['ordinary', 'tuple'] : ['tuple', 'ordinary'];
      for (const format of order) {
        samples[format].push(timed(() =>
          format === 'ordinary' ? ordinaryProcess(requests) : tupleProcess(requests),
        ));
      }
    }

    results.push({
      batchSize,
      requestBytes: {
        ordinary: Buffer.byteLength(ordinaryRequest),
        tuple: Buffer.byteLength(tupleRequest),
      },
      combinedRequestAndResponseBytes: {
        ordinary: Buffer.byteLength(ordinaryRequest) + Buffer.byteLength(ordinaryResponse),
        tuple: Buffer.byteLength(tupleRequest) + Buffer.byteLength(tupleResponse),
      },
      processingMs: {
        ordinary: quantiles(samples.ordinary),
        tuple: quantiles(samples.tuple),
      },
    });
  }

  process.stdout.write(
    `${JSON.stringify(
      {
        environment: {
          node: process.version,
          platform: process.platform,
          arch: process.arch,
        },
        warmupPerPath: 100,
        measuredSamplesPerPath: 400,
        order: 'alternating ordinary JSON and tuple service',
        observability: 'default service no-op metrics; success path emits no logs',
        results,
      },
      null,
      2,
    )}\n`,
  );
}

run();
