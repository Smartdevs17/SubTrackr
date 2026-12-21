import {
  auditWeeklyDigest,
  createWeeklyDigestAuditor,
  DEFAULT_DIGEST_CEILINGS,
  enforceDigestCeilings,
  utf8ByteLength,
  type WeeklyDigestDraft,
} from '../index';

const NOW = 1_700_000_000_000;

const validDraft: WeeklyDigestDraft = {
  userId: 'user-1',
  weekStart: '2026-12-14',
  currency: 'USD',
  summary: 'Quiet week',
  sections: [
    {
      id: 'spend',
      title: 'Spend',
      body: 'You spent less this week.',
      items: [{ id: 'netflix', label: 'Netflix', amountCents: 1599 }],
    },
  ],
};

describe('weekly digest ceilings', () => {
  it('allows a compliant digest', () => {
    const decision = auditWeeklyDigest(validDraft, DEFAULT_DIGEST_CEILINGS, NOW);
    expect(decision).toMatchObject({
      allowed: true,
      code: 'ALLOWED',
      codes: [],
      truncatedSections: 0,
    });
    expect(decision.bodyBytes).toBeGreaterThan(0);
    expect(decision.evaluatedAt).toBe(NOW);
  });

  it('reports every applicable ceiling violation', () => {
    const huge = 'x'.repeat(DEFAULT_DIGEST_CEILINGS.maxSectionBytes + 8);
    const decision = auditWeeklyDigest(
      {
        ...validDraft,
        summary: huge,
        sections: [
          {
            id: 'a',
            title: 't'.repeat(DEFAULT_DIGEST_CEILINGS.maxTitleBytes + 4),
            body: huge,
            items: Array.from({ length: DEFAULT_DIGEST_CEILINGS.maxItemsPerSection + 1 }, (_, i) => ({
              id: `i-${i}`,
              label: `Item ${i}`,
            })),
          },
          ...Array.from({ length: DEFAULT_DIGEST_CEILINGS.maxSections }, (_, i) => ({
            id: `s-${i}`,
            title: `Section ${i}`,
            body: 'ok',
          })),
        ],
      },
      DEFAULT_DIGEST_CEILINGS,
      NOW,
    );
    expect(decision.allowed).toBe(false);
    expect(decision.codes).toEqual(
      expect.arrayContaining([
        'TOO_MANY_SECTIONS',
        'TITLE_TOO_LARGE',
        'SECTION_TOO_LARGE',
        'TOO_MANY_ITEMS',
        'SUMMARY_TOO_LARGE',
        'BODY_TOO_LARGE',
      ]),
    );
    expect(auditWeeklyDigest(null as never, undefined, NOW).codes).toContain('INVALID_INPUT');
  });

  it('truncates oversized digests until they fit', () => {
    const draft: WeeklyDigestDraft = {
      ...validDraft,
      sections: Array.from({ length: 20 }, (_, i) => ({
        id: `s-${i}`,
        title: `Section ${i}`,
        body: 'y'.repeat(3000),
        items: Array.from({ length: 50 }, (__, j) => ({ id: `${i}-${j}`, label: `L${j}` })),
      })),
    };
    const { draft: trimmed, decision } = enforceDigestCeilings(draft, DEFAULT_DIGEST_CEILINGS, 'truncate', NOW);
    expect(trimmed.sections.length).toBeLessThanOrEqual(DEFAULT_DIGEST_CEILINGS.maxSections);
    expect(trimmed.sections.every((s) => utf8ByteLength(s.body) <= DEFAULT_DIGEST_CEILINGS.maxSectionBytes)).toBe(
      true,
    );
    expect(decision.allowed).toBe(true);
    expect(decision.truncatedSections).toBeGreaterThan(0);
  });
});

describe('weekly digest auditor', () => {
  it('emits telemetry for allow, deny and truncate paths', () => {
    const events: Array<{ type: string }> = [];
    const auditor = createWeeklyDigestAuditor({
      now: () => NOW,
      onEvent: (event) => events.push(event),
    });

    expect(auditor.audit(validDraft).decision.allowed).toBe(true);
    expect(
      auditor.audit(
        { ...validDraft, sections: [{ id: 'x', title: 't', body: 'z'.repeat(60_000) }] },
        'reject',
      ).decision.allowed,
    ).toBe(false);
    expect(
      auditor.audit(
        {
          ...validDraft,
          sections: Array.from({ length: 16 }, (_, i) => ({
            id: `s-${i}`,
            title: `S${i}`,
            body: 'ok',
          })),
        },
        'truncate',
      ).decision.truncatedSections,
    ).toBeGreaterThan(0);

    expect(events.map((e) => e.type)).toEqual(['allowed', 'denied', 'truncated']);
    expect(auditor.getMetrics()).toMatchObject({ evaluated: 3, allowed: 1, denied: 1, truncated: 1 });
    auditor.resetMetrics();
    expect(auditor.getMetrics().evaluated).toBe(0);
  });
});
