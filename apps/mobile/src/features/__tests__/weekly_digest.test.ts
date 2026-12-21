import {
  buildWeeklyDigestDraft,
  DEFAULT_DIGEST_CEILINGS,
  validateWeeklyDigestInput,
  type WeeklyDigestFormValues,
} from '../weekly_digest';

const values: WeeklyDigestFormValues = {
  weekStart: '2026-12-14',
  currency: 'USD',
  summary: 'Quiet week',
  sections: [{ id: 'spend', title: 'Spend', body: 'Under budget.' }],
};

describe('mobile weekly digest helper', () => {
  it('builds a draft and validates compliant input', () => {
    const draft = buildWeeklyDigestDraft(values, 'user-1');
    expect(draft).toEqual({
      userId: 'user-1',
      weekStart: '2026-12-14',
      currency: 'USD',
      summary: 'Quiet week',
      sections: values.sections,
    });
    expect(validateWeeklyDigestInput(draft)).toMatchObject({
      allowed: true,
      codes: [],
    });
    expect(DEFAULT_DIGEST_CEILINGS.maxSections).toBe(12);
  });

  it('returns a user-facing message when ceilings are exceeded', () => {
    const draft = buildWeeklyDigestDraft(
      {
        ...values,
        sections: [
          {
            id: 'huge',
            title: 'Huge',
            body: 'x'.repeat(DEFAULT_DIGEST_CEILINGS.maxSectionBytes + 10),
          },
        ],
      },
      'user-1',
    );
    const denied = validateWeeklyDigestInput(draft);
    expect(denied.allowed).toBe(false);
    expect(denied.codes).toContain('SECTION_TOO_LARGE');
    expect(denied.message).toContain('section body');
  });
});
