import type { YearInReviewReport } from '../../../../ml-service/app/year_in_review';
import type { YearInReviewStore } from './types';

function storeKey(userId: string, year: number): string {
  return `${userId}:${year}`;
}

export class InMemoryYearInReviewStore implements YearInReviewStore {
  private readonly reports = new Map<string, YearInReviewReport>();

  async get(userId: string, year: number): Promise<YearInReviewReport | null> {
    const report = this.reports.get(storeKey(userId, year));
    return report ? structuredClone(report) : null;
  }

  async put(report: YearInReviewReport): Promise<void> {
    this.reports.set(storeKey(report.userId, report.year), structuredClone(report));
  }
}
