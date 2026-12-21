import { createCancelReasonController } from './cancel_reason';

describe('cancel reason web controller', () => {
  it('submits a valid reason and returns a compact encoded payload', () => {
    const controller = createCancelReasonController();
    const result = controller.submit({
      reason: 'too_expensive',
      planId: 'pro_monthly',
      rating: 2,
      comment: 'Price is high',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.payload.reason).toBe('too_expensive');
    expect(result.data.encoded).toMatch(/^v1:te;/);
    expect(result.data.encoded).toContain('p=pro_monthly');
    expect(result.data.encoded).toContain('r=2');
  });

  it('maps validation errors to field errors', () => {
    const controller = createCancelReasonController();

    const unknown = controller.submit({ reason: 'nope' });
    expect(unknown.ok).toBe(false);
    if (unknown.ok) return;
    expect(unknown.code).toBe('INVALID_REASON');
    expect(unknown.fieldErrors.reason).toMatch(/reason must be one of/);

    const badRating = controller.submit({ reason: 'other', rating: 99 });
    expect(badRating.ok).toBe(false);
    if (badRating.ok) return;
    expect(badRating.fieldErrors.rating).toMatch(/rating/);
  });

  it('reads an encoded reason and reports decode errors', () => {
    const controller = createCancelReasonController();
    const encoded = controller.submit({ reason: 'not_using' });
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;

    const decoded = controller.read(encoded.data.encoded);
    expect(decoded).toEqual({ ok: true, data: { reason: 'not_using' } });

    const bad = controller.read('v1:zz');
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.code).toBe('INVALID_ENCODING');
  });

  it('exposes schema options', () => {
    const controller = createCancelReasonController();
    expect(controller.options()).toContain('too_expensive');
    expect(controller.options()).toContain('other');
  });
});
