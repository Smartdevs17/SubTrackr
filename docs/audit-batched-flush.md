# Append-Only Audit Writer & Batched Flush (`#2263`)

## Overview

`backend/src/services/audit.ts` provides a strictly append-only, tamper-evident audit log writer backed by `backend/src/lib/tamperChain.ts` (SHA-256 hash chaining). To eliminate synchronous per-event write bottlenecks while preserving hash-chain continuity, sealed entries buffer in an ordered in-memory queue and flush in bounded batches either automatically (`batchSize`) or via `workers/src/jobs/auditFlush.ts`.

## Architecture & Guarantees

1. **Zero Sequence Gaps on Backpressure**: Capacity (`maxBufferSize`), writer lifecycle (`close()`), and payload validation execute *before* `chain.append()` seals the next `seq` and `prevHash`. Rejected writes never create holes in the chain.
2. **Strict Single-Flight Ordering**: Concurrent calls to `record()`, `enqueue()`, `flush()`, `verifyIntegrity()`, and `close()` serialize through an internal promise queue so store writes always commit in monotonic `seq` order (`1, 2, ...`).
3. **Resilient Batch Persistence**:
   - Uses `store.appendBatch(entries)` when supported by the storage adapter, falling back to ordered `store.append(entry)` calls.
   - If a flush fails mid-flight, unpersisted entries remain at the head of the pending buffer in exact sequence order so subsequent `flush()` retries resume without duplicates or broken links.
4. **Backward-Compatible Defaults**: `batch.batchSize` defaults to `1` (write-through durability on every `record()`), while `batchSize > 1` or `enqueue()` enables coalesced batch flushing.

## Worker Job (`workers/src/jobs/auditFlush.ts`)

`createAuditFlushJob(writer, config, metrics, logger)` exposes a scheduled/triggered worker runner with:
- **Distributed Lease Guard**: Optional `leaseStore` (`acquire` / `release`) prevents concurrent worker instances from racing on the same flush target.
- **Bounded Drain Budget**: `maxBatchesPerRun` caps chunks per tick and returns `status: 'backlog_remaining'` when more buffered entries await the next run.
- **Deterministic Exponential Backoff & Dead-Letter Hook**: Retries transient store failures via `computeFlushBackoffMs(...)` and invokes `onDeadLetter` once `maxRetries` is exhausted.

## Observability Hooks

- **Writer Metrics**: `audit.record.total`, `audit.buffer.enqueued`, `audit.buffer.depth`, `audit.buffer.overflow`, `audit.flush.batch.total`, `audit.flush.batch.size`, `audit.flush.total`, `audit.flush.entries`, `audit.flush.duration_ms`, `audit.flush.failure`, `audit.integrity.issues`.
- **Worker Metrics**: `worker.audit_flush.run`, `worker.audit_flush.flushed_entries`, `worker.audit_flush.retry`, `worker.audit_flush.lease_skipped`, `worker.audit_flush.failed`.
