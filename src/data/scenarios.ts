import type { InsightGroundTruth } from '../mastra/scorers/insight-scorers';
import type { SpendingProfile, Transaction } from '../mastra/lib/spending';

// Labeled spending scenarios used by the example runner and the eval suite.
// Every scenario has a fixed asOf date so results are reproducible.

const CATEGORIES = ['groceries', 'dining', 'transport', 'shopping', 'entertainment'];

// One transaction per day: `baseDaily` from the 1st up to two days before asOf, then `lastTwoDays`
function buildMonth(asOf: string, baseDaily: number, lastTwoDays: [number, number]): Transaction[] {
  const [year, month, day] = asOf.split('-').map(Number);
  const tx: Transaction[] = [];
  for (let d = 1; d <= day; d++) {
    const amount = d === day - 1 ? lastTwoDays[0] : d === day ? lastTwoDays[1] : baseDaily;
    tx.push({
      amount,
      category: CATEGORIES[d % CATEGORIES.length],
      date: `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
    });
  }
  return tx;
}

// `months` earlier months of `daily` spending plus fixed bills, so the forecast has something to compare with
function buildHistory(asOf: string, months: number, daily: number, bills: { day: number; amount: number; category: string }[] = []): Transaction[] {
  const [year, month] = asOf.split('-').map(Number);
  return Array.from({ length: months }, (_, i) => {
    const prefix = new Date(Date.UTC(year, month - 2 - i, 1)).toISOString().slice(0, 7);
    return [
      ...Array.from({ length: 28 }, (_, d) => ({
        amount: daily,
        category: CATEGORIES[d % CATEGORIES.length],
        date: `${prefix}-${String(d + 1).padStart(2, '0')}`,
      })),
      ...bills.map((b) => ({ amount: b.amount, category: b.category, date: `${prefix}-${String(b.day).padStart(2, '0')}` })),
    ];
  }).flat();
}

export type Scenario = {
  name: string;
  description: string;
  input: SpendingProfile;
  groundTruth: InsightGroundTruth;
};

const base = { monthlyBudget: 3000, historicalMonthlyAverage: 3000 };

export const scenarios: Scenario[] = [
  {
    name: 'on-track',
    description: 'Steady spending slightly below the usual rate',
    input: {
      ...base,
      userId: 'user-on-track',
      asOf: '2026-03-20',
      transactions: [
        // Previous-month spend must be ignored
        { amount: 900, category: 'rent', date: '2026-02-28' },
        ...buildMonth('2026-03-20', 90, [90, 80]),
      ],
    },
    groundTruth: { expectedSeverity: 'info' },
  },
  {
    name: 'spike-within-budget',
    description: '+30% jump in pace, but the month still ends under budget',
    input: { ...base, userId: 'user-spike', asOf: '2026-03-20', transactions: buildMonth('2026-03-20', 50, [120, 140]) },
    groundTruth: { expectedSeverity: 'info' },
  },
  {
    name: 'two-fast-days',
    description: 'Two days at +70%: over budget only if that pace lasted for the rest of the month',
    input: { ...base, userId: 'user-accel', asOf: '2026-03-20', transactions: buildMonth('2026-03-20', 70, [160, 180]) },
    groundTruth: { expectedSeverity: 'info' },
  },
  {
    name: 'runway-critical',
    description: 'About one day of budget left at the current rate',
    input: { ...base, userId: 'user-runway', asOf: '2026-03-20', transactions: buildMonth('2026-03-20', 130, [200, 240]) },
    groundTruth: { expectedSeverity: 'critical' },
  },
  {
    name: 'budget-depleted',
    description: 'Budget already exceeded before month end',
    input: { ...base, userId: 'user-depleted', asOf: '2026-03-20', transactions: buildMonth('2026-03-20', 170, [100, 100]) },
    groundTruth: { expectedSeverity: 'critical' },
  },
  {
    name: 'last-day-of-month',
    description: 'Edge case: zero days left in the month',
    input: { ...base, userId: 'user-month-end', asOf: '2026-03-31', transactions: buildMonth('2026-03-31', 95, [60, 60]) },
    groundTruth: { expectedSeverity: 'info' },
  },
  {
    name: 'steady-overspend',
    description: 'No spike at all: the usual pace has simply been above the budget for months',
    input: {
      userId: 'user-steady',
      monthlyBudget: 2000,
      historicalMonthlyAverage: 2800,
      asOf: '2026-03-12',
      transactions: [...buildHistory('2026-03-12', 6, 100), ...buildMonth('2026-03-12', 100, [100, 100])],
    },
    groundTruth: { expectedSeverity: 'warning' },
  },
  {
    name: 'rent-just-paid',
    description: 'Rent went out yesterday, as it does every month; the rest of the month is normal',
    input: {
      userId: 'user-rent',
      monthlyBudget: 3000,
      historicalMonthlyAverage: 2600,
      asOf: '2026-03-02',
      transactions: [
        ...buildHistory('2026-03-02', 6, 50, [{ day: 1, amount: 1200, category: 'rent' }]),
        { amount: 1200, category: 'rent', date: '2026-03-01' },
        ...buildMonth('2026-03-02', 50, [50, 50]),
      ],
    },
    groundTruth: { expectedSeverity: 'info' },
  },
  {
    name: 'bill-still-due',
    description: 'Looks fine today, but the 1200 bill that comes every 25th does not fit in what is left',
    input: {
      userId: 'user-bill',
      monthlyBudget: 3000,
      historicalMonthlyAverage: 2900,
      asOf: '2026-03-18',
      transactions: [
        ...buildHistory('2026-03-18', 6, 60, [{ day: 25, amount: 1200, category: 'tuition' }]),
        ...buildMonth('2026-03-18', 80, [80, 80]),
      ],
    },
    groundTruth: { expectedSeverity: 'warning' },
  },
];
