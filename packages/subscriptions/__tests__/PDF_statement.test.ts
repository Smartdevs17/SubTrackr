import {
  calculatePdfStatementTotals,
  PdfStatementValidationError,
  validatePdfStatementRequest,
  type PdfStatementRequest,
} from '../PDF_statement';

const request: PdfStatementRequest = {
  requestId: 'req-1',
  userId: 'user-1',
  kind: 'monthly',
  period: {
    start: '2026-11-01T00:00:00.000Z',
    end: '2026-11-30T23:59:59.000Z',
  },
  lineItems: [
    {
      sourceId: 'sub-1',
      description: 'Streaming',
      amountMinor: 1299,
      currency: 'USD',
      occurredAt: '2026-11-02T00:00:00.000Z',
    },
    {
      sourceId: 'sub-2',
      description: 'Cloud',
      amountMinor: 500,
      currency: 'USD',
      occurredAt: '2026-11-03T00:00:00.000Z',
    },
  ],
};

describe('PDF statement typed boundary', () => {
  it('accepts a valid request and computes totals in minor units', () => {
    expect(validatePdfStatementRequest(request)).toBe(request);
    expect(calculatePdfStatementTotals(request)).toEqual({
      amountMinor: 1799,
      currency: 'USD',
      lineItemCount: 2,
    });
  });

  it.each([
    ['requestId', { ...request, requestId: '' }],
    ['userId', { ...request, userId: '' }],
    ['kind', { ...request, kind: 'weekly' }],
    [
      'period.start',
      { ...request, period: { ...request.period, start: 'not-a-date' } },
    ],
    [
      'period.end',
      { ...request, period: { ...request.period, start: request.period.end, end: request.period.start } },
    ],
    ['lineItems', { ...request, lineItems: [] }],
    [
      'lineItems[0].sourceId',
      { ...request, lineItems: [{ ...request.lineItems[0], sourceId: '' }] },
    ],
    [
      'lineItems[0].amountMinor',
      { ...request, lineItems: [{ ...request.lineItems[0], amountMinor: 1.5 }] },
    ],
    [
      'lineItems[1].currency',
      {
        ...request,
        lineItems: [
          request.lineItems[0],
          { ...request.lineItems[1], currency: 'EUR' },
        ],
      },
    ],
    [
      'lineItems[0].occurredAt',
      { ...request, lineItems: [{ ...request.lineItems[0], occurredAt: 'x' }] },
    ],
  ])('rejects an invalid %s', (field, badRequest) => {
    expect(() => validatePdfStatementRequest(badRequest as PdfStatementRequest)).toThrow(
      PdfStatementValidationError,
    );
    try {
      validatePdfStatementRequest(badRequest as PdfStatementRequest);
    } catch (error) {
      expect((error as PdfStatementValidationError).field).toBe(field);
      expect((error as PdfStatementValidationError).retryable).toBe(false);
    }
  });

  it('rejects duplicate source ids', () => {
    expect(() =>
      validatePdfStatementRequest({
        ...request,
        lineItems: [request.lineItems[0], request.lineItems[0]],
      }),
    ).toThrow(PdfStatementValidationError);
  });
});
