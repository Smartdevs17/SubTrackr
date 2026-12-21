import {
  computeFileHash,
  createCsvImportHandler,
  DEFAULT_INTENT_POLICY,
  ImportIntentError,
  InMemoryIntentStore,
  type CsvImportHandlerEvent,
} from '../CSV_importer';

const NOW = 1_700_000_000_000;
const SECRET = 'worker-signing-secret';
const CONTENT = 'name,amount\nNetflix,15.99\nSpotify,9.99\n';
const FILE_HASH = computeFileHash(CONTENT);

function makeHandler(nowFn?: () => number) {
  const store = new InMemoryIntentStore();
  const events: CsvImportHandlerEvent[] = [];
  const handler = createCsvImportHandler({
    store,
    secret: SECRET,
    now: nowFn ?? (() => NOW),
    onEvent: (e) => events.push(e),
  });
  return { store, events, handler };
}

describe('CSV importer worker handler', () => {
  it('accepts a valid import job', () => {
    const { handler } = makeHandler();
    const token = handler.issueIntent('intent-1', 'user-1', FILE_HASH, 2);

    const result = handler.handle({
      jobId: 'job-1',
      token,
      fileContent: CONTENT,
      rows: [{ name: 'Netflix', amount: '15.99' }, { name: 'Spotify', amount: '9.99' }],
    });

    expect(result.accepted).toBe(true);
    expect(result.userId).toBe('user-1');
    expect(result.rowCount).toBe(2);
  });

  it('rejects a replayed (already consumed) token', () => {
    const { handler } = makeHandler();
    const token = handler.issueIntent('intent-2', 'user-1', FILE_HASH, 2);
    const job = { jobId: 'job-2', token, fileContent: CONTENT, rows: [] };

    handler.handle(job); // first use — consumes it
    const second = handler.handle(job); // replay

    expect(second.accepted).toBe(false);
    expect(second.code).toBe('ALREADY_CONSUMED');
  });

  it('rejects an expired token', () => {
    let tick = NOW;
    const { handler } = makeHandler(() => tick);
    const token = handler.issueIntent('intent-3', 'user-1', FILE_HASH, 2);

    tick = NOW + 400_000; // past default 300 s ttl + skew
    const result = handler.handle({ jobId: 'job-3', token, fileContent: CONTENT, rows: [] });
    expect(result.accepted).toBe(false);
    expect(result.code).toBe('EXPIRED');
  });

  it('rejects when file content differs from committed hash', () => {
    const { handler } = makeHandler();
    const token = handler.issueIntent('intent-4', 'user-1', FILE_HASH, 2);
    const result = handler.handle({
      jobId: 'job-4',
      token,
      fileContent: 'tampered,csv\nrow,1\n',
      rows: [],
    });
    expect(result.accepted).toBe(false);
    expect(result.code).toBe('HASH_MISMATCH');
  });

  it('rejects a tampered signature', () => {
    const { handler } = makeHandler();
    const token = handler.issueIntent('intent-5', 'user-1', FILE_HASH, 2);
    const tampered = { ...token, sig: 'bad-sig' };
    const result = handler.handle({ jobId: 'job-5', token: tampered, fileContent: CONTENT, rows: [] });
    expect(result.accepted).toBe(false);
    expect(result.code).toBe('SIGNATURE_MISMATCH');
  });

  it('emits accepted/rejected events', () => {
    const { handler, events } = makeHandler();
    const token = handler.issueIntent('intent-6', 'user-1', FILE_HASH, 1);
    handler.handle({ jobId: 'job-6', token, fileContent: CONTENT, rows: [] });
    expect(events.map((e) => e.type)).toContain('accepted');
  });

  it('tracks metrics and allows reset', () => {
    const { handler } = makeHandler();
    const t1 = handler.issueIntent('i1', 'u', FILE_HASH, 1);
    handler.handle({ jobId: 'j1', token: t1, fileContent: CONTENT, rows: [] });
    handler.handle({ jobId: 'j2', token: t1, fileContent: CONTENT, rows: [] }); // replay → rejected
    expect(handler.getMetrics()).toMatchObject({ accepted: 1, rejected: 1 });
    handler.resetMetrics();
    expect(handler.getMetrics()).toEqual({ accepted: 0, rejected: 0 });
  });

  it('computeFileHash is exported and deterministic', () => {
    expect(computeFileHash(CONTENT)).toBe(FILE_HASH);
    expect(computeFileHash('other')).not.toBe(FILE_HASH);
  });
});
