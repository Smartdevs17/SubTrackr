export interface YearInReviewSubscription {
  id: string;
  name: string;
}

export interface YearInReviewCharge {
  subscriptionId: string;
  amountCents: number;
  currency: string;
  chargedAt: string;
}

export interface YearInReviewInput {
  userId: string;
  year: number;
  subscriptions: readonly YearInReviewSubscription[];
  charges: readonly YearInReviewCharge[];
}

export interface YearInReviewTopSubscription {
  subscriptionId: string;
  name: string;
  spendCents: number;
  chargeCount: number;
}

export interface YearInReviewCurrencySummary {
  currency: string;
  totalSpendCents: number;
  chargeCount: number;
  /** Index 0 is January and index 11 is December. */
  monthlySpendCents: number[];
  topSubscriptions: YearInReviewTopSubscription[];
}

export interface YearInReviewReport {
  userId: string;
  year: number;
  chargeCount: number;
  subscriptionCount: number;
  currencies: YearInReviewCurrencySummary[];
}

export type YearInReviewErrorCode = 'INVALID_INPUT';

export class YearInReviewError extends Error {
  readonly code: YearInReviewErrorCode;

  constructor(message: string) {
    super(message);
    this.name = 'YearInReviewError';
    this.code = 'INVALID_INPUT';
  }
}

function assertNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new YearInReviewError(`${field} must be a non-empty string`);
  }
  return value.trim();
}

function assertYear(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 9999) {
    throw new YearInReviewError('year must be an integer from 1 to 9999');
  }
  return value;
}

function assertPositiveCents(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new YearInReviewError('charge amountCents must be a positive safe integer');
  }
  return value;
}

function normalizeCurrency(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z]{3}$/.test(value.trim())) {
    throw new YearInReviewError('charge currency must be a 3-letter code');
  }
  return value.trim().toUpperCase();
}

function parseChargedAt(value: unknown): Date {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new YearInReviewError('charge chargedAt must be an ISO-8601 date');
  }
  const parts =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|([+-])(\d{2}):(\d{2}))$/i.exec(
      value
    );
  if (!parts) {
    throw new YearInReviewError('charge chargedAt must be an ISO-8601 date with a timezone');
  }

  const year = Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  const hour = Number(parts[4]);
  const minute = Number(parts[5]);
  const second = Number(parts[6]);
  const offsetHour = parts[9] ? Number(parts[9]) : 0;
  const offsetMinute = parts[10] ? Number(parts[10]) : 0;
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const maximumDay = daysInMonth[month - 1] ?? 0;
  if (
    year < 1 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > maximumDay ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHour > 23 ||
    offsetMinute > 59
  ) {
    throw new YearInReviewError('charge chargedAt must be a valid ISO-8601 date');
  }

  const timestamp = Date.parse(value);
  if (Number.isNaN(timestamp)) {
    throw new YearInReviewError('charge chargedAt must be a valid ISO-8601 date');
  }
  return new Date(timestamp);
}

type MutableSubscriptionSummary = YearInReviewTopSubscription;

interface MutableCurrencySummary {
  currency: string;
  totalSpendCents: number;
  chargeCount: number;
  monthlySpendCents: number[];
  subscriptions: Map<string, MutableSubscriptionSummary>;
}

function addCents(total: number, amount: number): number {
  const result = total + amount;
  if (!Number.isSafeInteger(result)) {
    throw new YearInReviewError('total charge amount exceeds the safe integer range');
  }
  return result;
}

export function buildYearInReview(input: YearInReviewInput): YearInReviewReport {
  if (!input || typeof input !== 'object') {
    throw new YearInReviewError('year-in-review input is required');
  }

  const userId = assertNonEmpty(input.userId, 'userId');
  const year = assertYear(input.year);
  if (!Array.isArray(input.subscriptions) || !Array.isArray(input.charges)) {
    throw new YearInReviewError('subscriptions and charges must be arrays');
  }

  const subscriptions = new Map<string, YearInReviewSubscription>();
  for (const subscription of input.subscriptions) {
    const id = assertNonEmpty(subscription?.id, 'subscription id');
    const name = assertNonEmpty(subscription?.name, 'subscription name');
    if (subscriptions.has(id)) {
      throw new YearInReviewError(`duplicate subscription id: ${id}`);
    }
    subscriptions.set(id, { id, name });
  }

  const currencies = new Map<string, MutableCurrencySummary>();
  const activeSubscriptionIds = new Set<string>();
  let chargeCount = 0;

  for (const charge of input.charges) {
    const subscriptionId = assertNonEmpty(charge?.subscriptionId, 'charge subscriptionId');
    const subscription = subscriptions.get(subscriptionId);
    if (!subscription) {
      throw new YearInReviewError(`charge references unknown subscription: ${subscriptionId}`);
    }

    const amountCents = assertPositiveCents(charge.amountCents);
    const currency = normalizeCurrency(charge.currency);
    const chargedAt = parseChargedAt(charge.chargedAt);
    if (chargedAt.getUTCFullYear() !== year) continue;

    let summary = currencies.get(currency);
    if (!summary) {
      summary = {
        currency,
        totalSpendCents: 0,
        chargeCount: 0,
        monthlySpendCents: Array.from({ length: 12 }, () => 0),
        subscriptions: new Map(),
      };
      currencies.set(currency, summary);
    }

    const monthIndex = chargedAt.getUTCMonth();
    summary.totalSpendCents = addCents(summary.totalSpendCents, amountCents);
    summary.monthlySpendCents[monthIndex] = addCents(
      summary.monthlySpendCents[monthIndex],
      amountCents
    );
    summary.chargeCount += 1;
    chargeCount += 1;
    activeSubscriptionIds.add(subscriptionId);

    let subscriptionSummary = summary.subscriptions.get(subscriptionId);
    if (!subscriptionSummary) {
      subscriptionSummary = {
        subscriptionId,
        name: subscription.name,
        spendCents: 0,
        chargeCount: 0,
      };
      summary.subscriptions.set(subscriptionId, subscriptionSummary);
    }
    subscriptionSummary.spendCents = addCents(subscriptionSummary.spendCents, amountCents);
    subscriptionSummary.chargeCount += 1;
  }

  return {
    userId,
    year,
    chargeCount,
    subscriptionCount: activeSubscriptionIds.size,
    currencies: [...currencies.values()]
      .sort((left, right) => left.currency.localeCompare(right.currency))
      .map(
        ({
          currency,
          totalSpendCents,
          chargeCount: count,
          monthlySpendCents,
          subscriptions: subs,
        }) => ({
          currency,
          totalSpendCents,
          chargeCount: count,
          monthlySpendCents,
          topSubscriptions: [...subs.values()]
            .sort(
              (left, right) =>
                right.spendCents - left.spendCents ||
                left.name.localeCompare(right.name) ||
                left.subscriptionId.localeCompare(right.subscriptionId)
            )
            .slice(0, 3),
        })
      ),
  };
}
