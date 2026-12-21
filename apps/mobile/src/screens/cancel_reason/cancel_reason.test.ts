import {
  CANCEL_REASON_CODES,
  CANCEL_REASON_SCHEMA_VERSION,
  CANCEL_REASON_TOKEN_BY_CODE,
  createInitialCancelReasonScreenState,
  decodeCancelReason,
  encodeCancelReason,
  formatCancelReasonLabel,
  reduceCancelReasonScreenState,
  validateCancelReasonPayload,
} from './index';

describe('cancel reason schema-aware encoding', () => {
  it('exposes a compact token for every schema reason code', () => {
    const tokens = Object.values(CANCEL_REASON_TOKEN_BY_CODE);
    expect(Object.keys(CANCEL_REASON_TOKEN_BY_CODE).sort()).toEqual([...CANCEL_REASON_CODES].sort());
    expect(new Set(tokens).size).toBe(tokens.length);
    tokens.forEach((token) => expect(token).toMatch(/^[a-z]{2}$/));
  });

  it('round-trips a full payload through the schema-aware codec', () => {
    const payload = {
      reason: 'too_expensive' as const,
      planId: 'pro_monthly',
      rating: 2,
      comment: 'Price went up after renewal.',
    };

    const encoded = encodeCancelReason(payload);
    expect(encoded).toBe(
      `v${CANCEL_REASON_SCHEMA_VERSION}:te;p=pro_monthly;r=2;c=${encoded.split(';c=')[1]}`,
    );
    expect(encoded.startsWith('v1:te;')).toBe(true);
    expect(decodeCancelReason(encoded)).toEqual(payload);
  });

  it('omits absent optional fields to keep the payload small', () => {
    const encoded = encodeCancelReason({ reason: 'not_using' });
    expect(encoded).toBe('v1:nu');
    expect(decodeCancelReason(encoded)).toEqual({ reason: 'not_using' });
  });

  it('rejects unknown reasons and invalid payloads', () => {
    expect(() => validateCancelReasonPayload({ reason: 'bogus' })).toThrow(
      /reason must be one of/,
    );
    expect(() => validateCancelReasonPayload({ reason: 'other', rating: 9 })).toThrow(
      /rating must be an integer/,
    );
    expect(() => validateCancelReasonPayload({ reason: 'other', planId: 'bad space' })).toThrow(
      /planId contains unsupported characters/,
    );
  });

  it('rejects malformed or unsupported encodings', () => {
    expect(() => decodeCancelReason('')).toThrow(/non-empty string/);
    expect(() => decodeCancelReason('v2:te')).toThrow(/unsupported cancel reason schema version/);
    expect(() => decodeCancelReason('v1:zz')).toThrow(/unknown cancel reason token/);
    expect(() => decodeCancelReason('v1:te;p=pro;p=pro')).toThrow(/duplicate encoded field/);
  });

  it('emits observability hooks for encode/decode', () => {
    const logger = { info: jest.fn(), warn: jest.fn() };
    const metrics = { increment: jest.fn() };

    encodeCancelReason({ reason: 'other' }, { logger, metrics });
    decodeCancelReason('v1:ot', { logger, metrics });

    expect(metrics.increment).toHaveBeenCalledWith('cancel_reason.encode_total', 1, {
      reason: 'other',
    });
    expect(metrics.increment).toHaveBeenCalledWith('cancel_reason.decode_total', 1, {
      reason: 'other',
    });
    expect(logger.info).toHaveBeenCalledWith(
      'cancel_reason.encoded',
      expect.objectContaining({ reason: 'other', version: 1 }),
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('reports failures to observability hooks', () => {
    const logger = { info: jest.fn(), warn: jest.fn() };
    const metrics = { increment: jest.fn() };

    expect(() => decodeCancelReason('v1:zz', { logger, metrics })).toThrow();
    expect(metrics.increment).toHaveBeenCalledWith('cancel_reason.decode_error_total', 1);
    expect(logger.warn).toHaveBeenCalledWith(
      'cancel_reason.decode_failed',
      expect.objectContaining({ error: expect.any(String) }),
    );
  });
});

describe('cancel reason screen state', () => {
  it('tracks selection, submit, success, and clear', () => {
    const selected = reduceCancelReasonScreenState(createInitialCancelReasonScreenState(), {
      type: 'select',
      payload: { reason: 'missing_features', comment: 'Need SSO' },
    });
    expect(selected.status).toBe('idle');
    expect(selected.payload?.reason).toBe('missing_features');

    const submitting = reduceCancelReasonScreenState(selected, { type: 'submit' });
    expect(submitting.status).toBe('submitting');

    const success = reduceCancelReasonScreenState(submitting, {
      type: 'success',
      encoded: 'v1:mf;c=TmVlZCBTU08',
    });
    expect(success.status).toBe('success');
    expect(success.encoded).toBe('v1:mf;c=TmVlZCBTU08');

    expect(reduceCancelReasonScreenState(success, { type: 'clear' })).toEqual(
      createInitialCancelReasonScreenState(),
    );
  });

  it('requires a selected reason before submit', () => {
    const failed = reduceCancelReasonScreenState(createInitialCancelReasonScreenState(), {
      type: 'submit',
    });
    expect(failed.status).toBe('error');
    expect(failed.error).toMatch(/Select a reason/);
  });

  it('formats labels for display', () => {
    expect(formatCancelReasonLabel('too_expensive')).toBe('too expensive');
  });
});
