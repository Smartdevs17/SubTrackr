/**
 * Typed architecture decision record for `workers/src/jobs/iOS_widget_data`.
 * Kept as a TS module so the decision can be imported by the runner and checked
 * by the repository type checker, mirroring the ADR convention in docs/adr/.
 */

export interface AdrRecord {
  readonly number: number;
  readonly slug: string;
  readonly title: string;
  readonly status: 'Proposed' | 'Accepted' | 'Superseded';
  readonly date: string;
  readonly deciders: readonly string[];
  readonly context: readonly string[];
  readonly decision: readonly string[];
  readonly consequences: readonly string[];
  readonly alternatives: readonly string[];
  readonly links: readonly string[];
}

export const IOS_WIDGET_DATA_ADR: AdrRecord = {
  number: 3,
  slug: 'ios-widget-data-migrations',
  title: 'Typed migration runner for iOS widget data',
  status: 'Accepted',
  date: '2026-12-19',
  deciders: ['SubTrackr maintainers'],
  context: [
    'iOS widget snapshots are cached by the OS and outlive app releases.',
    'Payload shapes v1 (dollars, renewalDate), v2 (cents, renewsAt) and v3 (status, generatedAt) coexist in the wild.',
    'Ad-hoc converters duplicated validation and clock reads across the worker and the app.',
  ],
  decision: [
    'One discriminated union of widget snapshots defines every supported schema version.',
    'A single ordered migration chain upgrades v1 -> v2 -> v3; each migration has a typed input and output.',
    'The runner validates a payload before migrating, is idempotent for current payloads, and fails closed for unknown versions.',
    'All timestamps come from one injected clock; the job persists only when the schema actually changed.',
    'Every rejection, failure and completed job emits a structured log and a metric counter.',
  ],
  consequences: [
    'Adding a widget field means adding one migration and one type, not editing the job or the UI.',
    'Tests pin every version transition and every failure mode without a simulator.',
    'Old snapshots are migrated in memory, so migration must stay pure and cheap.',
  ],
  alternatives: [
    'Migrate in the widget extension: rejected because it duplicates logic and cannot be tested outside iOS.',
    'Accept only the current schema and drop older snapshots: rejected because users would lose widget data after an update.',
    'Store untyped JSON and branch on fields at read time: rejected because invalid payloads would fail deep in rendering.',
  ],
  links: [
    'workers/src/jobs/iOS_widget_data/index.ts',
    'workers/src/jobs/iOS_widget_data/__tests__/index.test.ts',
  ],
};

export function renderAdrMarkdown(record: AdrRecord = IOS_WIDGET_DATA_ADR): string {
  const list = (items: readonly string[]): string => items.map((item) => `- ${item}`).join('\n');
  return [
    `# ${String(record.number).padStart(4, '0')}: ${record.title}`,
    '',
    `- Status: ${record.status}`,
    `- Date: ${record.date}`,
    `- Deciders: ${record.deciders.join(', ')}`,
    '',
    '## Context',
    '',
    list(record.context),
    '',
    '## Decision',
    '',
    list(record.decision),
    '',
    '## Consequences',
    '',
    list(record.consequences),
    '',
    '## Alternatives considered',
    '',
    list(record.alternatives),
    '',
    '## Links',
    '',
    list(record.links),
    '',
  ].join('\n');
}
