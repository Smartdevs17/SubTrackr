import {
  bootRenewalNoticeWorker,
  createRenewalNoticeWorkerHandler,
  RenewalNoticeHandlerError,
  type RenewalNoticeDeliverySink,
  type RenewalNoticeJob,
  type RenewalNoticeRecord,
  type RenewalNoticeSource,
} from '../renewal_notice';

const BASE_NOW = 1_750_000_000_000;

function makeNotice(overrides: Partial<RenewalNoticeRecord> = {}): RenewalNoticeRecord {
  return {
    subscriptionId: 'sub-100',
    userId: 'user-100',
    kind: 'upcoming',
    renewalDate: '2026-06-20T00:00:00.000Z',
    templateId: 'tpl-upcoming-v1',
    subject: 'Upcoming renewal',
    body: 'Your subscription renews on 2026-06-20.',
    amountMinor: 1299,
    currency: 'USD',
    revision: 1,
    updatedAt: '2026-06-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeJob(overrides: Partial<RenewalNoticeJob> = {}): RenewalNoticeJob {
  return {
    jobId: 'job-1',
    subscriptionId: 'sub-100',
    kind: 'upcoming',
    renewalDate: '2026-06-20',
    recipientEmail: 'alice@example.com',
    ...overrides,
  };
}

describe('workers/src/handlers/renewal_notice', () => {
  it('warms cache at worker boot and serves jobs without round-trips', async () => {
    const notice = makeNotice();
    let loadOneCalls = 0;
    const source: RenewalNoticeSource = {
      async loadBootBatch() {
        return { items: [notice] };
      },
      async loadOne() {
        loadOneCalls += 1;
        return notice;
      },
    };

    const sent: { subscriptionId: string; recipient: string }[] = [];
    const delivery: RenewalNoticeDeliverySink = {
      async send(record, job) {
        sent.push({ subscriptionId: record.subscriptionId, recipient: job.recipientEmail });
        return { messageId: 'msg-1' };
      },
    };

    const spans: string[] = [];
    const { handler, bootReport } = await bootRenewalNoticeWorker({
      source,
      delivery,
      now: () => BASE_NOW,
      tracer: {
        startSpan(name) {
          spans.push(name);
          return { end: () => {} };
        },
      },
    });

    expect(bootReport.ok).toBe(true);
    expect(bootReport.loaded).toBe(1);

    const result = await handler.process(makeJob());
    expect(result).toMatchObject({
      jobId: 'job-1',
      status: 'delivered',
      cacheHit: true,
      delivered: true,
      messageId: 'msg-1',
    });
    expect(loadOneCalls).toBe(0);
    expect(sent).toEqual([{ subscriptionId: 'sub-100', recipient: 'alice@example.com' }]);
    expect(spans).toEqual(['renewal_notice.cache.boot_warmup', 'renewal_notice.worker.process']);
  });

  it('falls back to source.loadOne on cache miss and caches subsequent calls', async () => {
    const coldNotice = makeNotice({ subscriptionId: 'sub-cold' });
    let loadOneCalls = 0;
    const source: RenewalNoticeSource = {
      async loadBootBatch() {
        return { items: [] };
      },
      async loadOne() {
        loadOneCalls += 1;
        return coldNotice;
      },
    };
    const delivery: RenewalNoticeDeliverySink = {
      async send() {
        return { messageId: 'msg-cold' };
      },
    };

    const { handler } = await bootRenewalNoticeWorker({
      source,
      delivery,
      now: () => BASE_NOW,
    });

    const first = await handler.process(makeJob({ jobId: 'j1', subscriptionId: 'sub-cold' }));
    const second = await handler.process(makeJob({ jobId: 'j2', subscriptionId: 'sub-cold' }));

    expect(first.cacheHit).toBe(false);
    expect(second.cacheHit).toBe(true);
    expect(loadOneCalls).toBe(1);
  });

  it('skips delivery when notice does not exist and supports dryRun', async () => {
    const notice = makeNotice({ subscriptionId: 'sub-dry' });
    const source: RenewalNoticeSource = {
      async loadBootBatch() {
        return { items: [notice] };
      },
      async loadOne() {
        return undefined;
      },
    };
    let sendCalls = 0;
    const delivery: RenewalNoticeDeliverySink = {
      async send() {
        sendCalls += 1;
      },
    };

    const { handler } = await bootRenewalNoticeWorker({
      source,
      delivery,
      now: () => BASE_NOW,
    });

    const dry = await handler.process(
      makeJob({ jobId: 'j-dry', subscriptionId: 'sub-dry', dryRun: true })
    );
    expect(dry.status).toBe('dry_run');
    expect(dry.delivered).toBe(false);
    expect(dry.cacheHit).toBe(true);

    const missing = await handler.process(
      makeJob({ jobId: 'j-miss', subscriptionId: 'sub-unknown' })
    );
    expect(missing.status).toBe('skipped');
    expect(missing.reason).toBe('not_found');
    expect(sendCalls).toBe(0);
  });

  it('validates jobs and wraps delivery errors as retryable handler errors', async () => {
    const source: RenewalNoticeSource = {
      async loadBootBatch() {
        return { items: [makeNotice()] };
      },
      async loadOne() {
        return undefined;
      },
    };
    const delivery: RenewalNoticeDeliverySink = {
      async send() {
        throw new Error('SMTP timeout');
      },
    };

    const handler = createRenewalNoticeWorkerHandler({
      source,
      delivery,
      now: () => BASE_NOW,
    });
    await handler.boot();

    await expect(handler.process(makeJob({ recipientEmail: 'not-an-email' }))).rejects.toThrow(
      RenewalNoticeHandlerError
    );

    await expect(handler.process(makeJob())).rejects.toMatchObject({
      name: 'RenewalNoticeHandlerError',
      code: 'DELIVERY_FAILED',
      retryable: true,
    });
  });

  it('supports invalidation when a subscription changes', async () => {
    let version = 1;
    const source: RenewalNoticeSource = {
      async loadBootBatch() {
        return { items: [makeNotice({ revision: 1, subject: 'v1' })] };
      },
      async loadOne() {
        version += 1;
        return makeNotice({ revision: version, subject: `v${version}` });
      },
    };
    const subjects: string[] = [];
    const delivery: RenewalNoticeDeliverySink = {
      async send(record) {
        subjects.push(record.subject);
      },
    };

    const { handler } = await bootRenewalNoticeWorker({
      source,
      delivery,
      now: () => BASE_NOW,
    });

    await handler.process(makeJob({ jobId: 'j1' }));
    expect(handler.invalidateSubscription('sub-100')).toBe(1);
    await handler.process(makeJob({ jobId: 'j2' }));

    expect(subjects).toEqual(['v1', 'v2']);
  });
});
