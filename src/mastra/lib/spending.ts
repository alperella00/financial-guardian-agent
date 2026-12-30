import { z } from 'zod';
import { daysInMonth, forecastMonth } from './forecast';

// Deterministic spending math shared by the agent tools, the workflow steps and the scorers.
// All dates are handled as UTC calendar days ("YYYY-MM-DD") so results do not depend on the host timezone.

export const RECENT_WINDOW_DAYS = 2;
export const ANOMALY_THRESHOLD_PERCENT = 20;
export const CRITICAL_RUNWAY_DAYS = 5;
// A payment this large (vs. the monthly average) that also appeared last month is a bill, not a change in pace.
const BILL_SHARE = 0.25;
const BILL_TOLERANCE = 0.1;

// A real calendar day in YYYY-MM-DD form (rejects 31/10/2026, empty strings and 2026-02-30)
export const isoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected a date in YYYY-MM-DD format')
  .refine((d) => {
    const parsed = new Date(`${d}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === d;
  }, 'Not a valid calendar date');

export const transactionSchema = z.object({
  amount: z.number(),
  category: z.string(),
  date: isoDateSchema.describe('Transaction date, YYYY-MM-DD'),
  description: z.string().optional(),
});

export const spendingProfileSchema = z.object({
  userId: z.string(),
  monthlyBudget: z.number(),
  transactions: z.array(transactionSchema),
  historicalMonthlyAverage: z.number(),
  asOf: isoDateSchema.optional().describe('Evaluation date, YYYY-MM-DD. Defaults to today.'),
});

export const velocityResultSchema = z.object({
  currentVelocity: z.number().describe('Daily spending rate for the recent window (last 2 days)'),
  historicalVelocity: z.number().describe('Average daily spending rate from history'),
  velocityChangePercent: z.number().describe('Percentage change between current and historical velocity'),
  isAnomalous: z.boolean().describe('True if the recent rate, without recurring bills, is above the threshold'),
  recentWindowDays: z.number(),
  recentSpend: z.number(),
  totalMonthSpend: z.number(),
  dayOfMonth: z.number(),
});

export const runwayResultSchema = z.object({
  remainingBudget: z.number(),
  budgetUtilizationPercent: z.number(),
  daysLeftInMonth: z.number(),
  safeDailySpend: z.number().describe('Daily amount that keeps the month within budget; 0 once it is used up'),
  projectedMonthEndSpend: z.number(),
  willExceedBudget: z.boolean(),
  projectedDepletionDate: z.string().nullable().describe('Expected day the budget runs out; null when it should last the month'),
  daysUntilBudgetDepleted: z.number().nullable(),
  forecastMethod: z.enum(['history', 'average']).describe('history = compared with previous months; average = only the monthly average was known'),
  overspendRisk: z.number().nullable().describe('0-1 model score; null without enough history'),
  monthsOver: z.number().describe('How many of the compared previous months would push this month over budget'),
  monthsCompared: z.number(),
});

export const severitySchema = z.enum(['info', 'warning', 'critical']);

// The only part the LLM writes (structured output). Severity and metrics always come from the rules.
export const insightTextSchema = z.object({
  title: z.string(),
  message: z.string(),
  recommendations: z.array(z.string()),
});

export const insightSchema = insightTextSchema.extend({
  severity: severitySchema,
  metrics: z.object({
    velocityChangePercent: z.number(),
    projectedMonthEndSpend: z.number(),
    projectedDepletionDate: z.string().nullable(),
    remainingBudget: z.number(),
    dailyBurnRate: z.number().describe('Daily spend over the last 2 days'),
  }),
});

// Workflow output: the insight plus who wrote the text. Severity and metrics are always rule-based.
export const insightResultSchema = insightSchema.extend({
  source: z.enum(['llm', 'rules']).describe('Who wrote title/message/recommendations: llm = the agent, rules = deterministic fallback'),
});

export type Transaction = z.infer<typeof transactionSchema>;
export type SpendingProfile = z.infer<typeof spendingProfileSchema>;
export type VelocityResult = z.infer<typeof velocityResultSchema>;
export type RunwayResult = z.infer<typeof runwayResultSchema>;
export type Severity = z.infer<typeof severitySchema>;
export type InsightText = z.infer<typeof insightTextSchema>;
export type Insight = z.infer<typeof insightSchema>;
export type InsightResult = z.infer<typeof insightResultSchema>;

const round2 = (n: number) => Math.round(n * 100) / 100;

const DAY_MS = 24 * 60 * 60 * 1000;

function toDay(date: string): string {
  return date.slice(0, 10);
}

function parseDay(day: string): Date {
  return new Date(`${toDay(day)}T00:00:00Z`);
}

function formatDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function addDays(day: string, days: number): string {
  return formatDay(new Date(parseDay(day).getTime() + days * DAY_MS));
}

export function resolveAsOf(asOf?: string): string {
  return asOf ? toDay(asOf) : formatDay(new Date());
}

function isRecurringBill(t: Transaction, profile: SpendingProfile): boolean {
  if (t.amount < profile.historicalMonthlyAverage * BILL_SHARE) return false;
  const previousMonth = addDays(`${t.date.slice(0, 7)}-01`, -1).slice(0, 7);
  return profile.transactions.some(
    (p) => p.date.startsWith(previousMonth) && p.category === t.category && Math.abs(p.amount - t.amount) <= t.amount * BILL_TOLERANCE,
  );
}

export function computeVelocity(profile: SpendingProfile): VelocityResult {
  const asOf = resolveAsOf(profile.asOf);
  const monthStart = `${asOf.slice(0, 7)}-01`;
  // Recent window = the last RECENT_WINDOW_DAYS calendar days, including asOf
  const recentStart = addDays(asOf, -(RECENT_WINDOW_DAYS - 1));

  let totalMonthSpend = 0;
  let recentSpend = 0;
  let recentBills = 0;
  for (const t of profile.transactions) {
    const day = toDay(t.date);
    if (day > asOf) continue;
    if (day >= monthStart) totalMonthSpend += t.amount;
    if (day >= recentStart) {
      recentSpend += t.amount;
      if (isRecurringBill(t, profile)) recentBills += t.amount;
    }
  }

  const currentVelocity = recentSpend / RECENT_WINDOW_DAYS;
  const historicalVelocity = profile.historicalMonthlyAverage / 30;
  const velocityChangePercent = historicalVelocity > 0
    ? ((currentVelocity - historicalVelocity) / historicalVelocity) * 100
    : 0;
  const paceWithoutBills = (recentSpend - recentBills) / RECENT_WINDOW_DAYS;

  return {
    currentVelocity: round2(currentVelocity),
    historicalVelocity: round2(historicalVelocity),
    velocityChangePercent: round2(velocityChangePercent),
    isAnomalous: historicalVelocity > 0 && paceWithoutBills > historicalVelocity * (1 + ANOMALY_THRESHOLD_PERCENT / 100),
    recentWindowDays: RECENT_WINDOW_DAYS,
    recentSpend: round2(recentSpend),
    totalMonthSpend: round2(totalMonthSpend),
    dayOfMonth: parseDay(asOf).getUTCDate(),
  };
}

export function computeRunway(profile: SpendingProfile): RunwayResult {
  const asOf = resolveAsOf(profile.asOf);
  const today = Number(asOf.slice(8, 10));
  const monthSpend = profile.transactions.reduce(
    (sum, t) => (t.date.slice(0, 7) === asOf.slice(0, 7) && t.date <= asOf ? sum + t.amount : sum),
    0,
  );
  const remaining = profile.monthlyBudget - monthSpend;
  const daysLeft = daysInMonth(asOf) - today;
  const forecast = forecastMonth({ ...profile, asOf });
  const depletedIn = forecast.depletionDay === null ? null : forecast.depletionDay - today;

  return {
    remainingBudget: round2(remaining),
    budgetUtilizationPercent: profile.monthlyBudget > 0 ? round2((monthSpend / profile.monthlyBudget) * 100) : 0,
    daysLeftInMonth: daysLeft,
    safeDailySpend: round2(Math.max(0, remaining / Math.max(daysLeft, 1))),
    projectedMonthEndSpend: round2(forecast.projectedMonthEndSpend),
    willExceedBudget: forecast.willExceedBudget,
    projectedDepletionDate: depletedIn === null ? null : addDays(asOf, depletedIn),
    daysUntilBudgetDepleted: depletedIn,
    forecastMethod: forecast.method,
    overspendRisk: forecast.risk === null ? null : round2(forecast.risk),
    monthsOver: forecast.monthsOver,
    monthsCompared: forecast.monthsCompared,
  };
}

// info = nothing to send; warning = the month is heading over budget; critical = it is over, or will be within days.
// A jump in pace alone stays "info": on real accounts it says little about how the month ends (see the backtest).
export function classifySeverity(runway: RunwayResult): Severity {
  if (runway.remainingBudget <= 0) return 'critical';
  if (!runway.willExceedBudget) return 'info';
  return runway.daysUntilBudgetDepleted !== null && runway.daysUntilBudgetDepleted <= CRITICAL_RUNWAY_DAYS ? 'critical' : 'warning';
}

// Why the forecast says so, in words the user can check against their own months
export function explainForecast(runway: RunwayResult): string {
  return runway.forecastMethod === 'history'
    ? `In ${runway.monthsOver} of your last ${runway.monthsCompared} months, what you spent after this date would take you over budget.`
    : 'This uses your monthly average, because there are fewer than three previous months to compare with.';
}

// Rule-based insight: used by the insight tool and as the workflow fallback when the LLM is unavailable
export function buildDeterministicInsight(velocity: VelocityResult, runway: RunwayResult, monthlyBudget: number): Insight {
  const severity = classifySeverity(runway);
  const usd = (n: number) => `$${n.toFixed(0)}`;
  let title: string;
  let message: string;
  let recommendations: string[];

  if (runway.remainingBudget <= 0) {
    title = 'Budget Used Up';
    message = `You have spent ${runway.budgetUtilizationPercent.toFixed(0)}% of this month's budget, with ${runway.daysLeftInMonth} days left.`;
    recommendations = ['Hold non-essential spending until the month ends', 'Check which subscriptions or bills are still due this month'];
  } else if (severity !== 'info') {
    title = severity === 'critical' ? 'Budget Running Out' : 'Heading Over Budget';
    message = `This month is heading for ${usd(runway.projectedMonthEndSpend)} against a budget of ${usd(monthlyBudget)}. The budget is expected to run out around ${runway.projectedDepletionDate}. ${explainForecast(runway)}`;
    recommendations = [
      `Keep to ${usd(runway.safeDailySpend)}/day, bills included, to finish within budget`,
      'Move any large purchase to next month',
    ];
  } else if (velocity.isAnomalous) {
    title = 'Spending Spike, Still Within Budget';
    message = `The last 2 days ran at ${usd(velocity.currentVelocity)}/day, above your usual ${usd(velocity.historicalVelocity)}/day. The month is still expected to end at ${usd(runway.projectedMonthEndSpend)}, within your ${usd(monthlyBudget)} budget.`;
    recommendations = ['Check that the last 2 days were planned purchases'];
  } else {
    title = 'Spending On Track';
    message = `${usd(runway.remainingBudget)} left with ${runway.daysLeftInMonth} days to go (${usd(runway.safeDailySpend)}/day). The month is expected to end at ${usd(runway.projectedMonthEndSpend)}.`;
    recommendations = ['No change needed'];
  }

  return {
    severity,
    title,
    message,
    recommendations,
    metrics: {
      velocityChangePercent: velocity.velocityChangePercent,
      projectedMonthEndSpend: runway.projectedMonthEndSpend,
      projectedDepletionDate: runway.projectedDepletionDate,
      remainingBudget: runway.remainingBudget,
      dailyBurnRate: velocity.currentVelocity,
    },
  };
}

// Full deterministic pipeline for a profile; used as ground truth by the scorers
export function analyzeProfile(profile: SpendingProfile) {
  const velocity = computeVelocity(profile);
  const runway = computeRunway(profile);
  return { velocity, runway, insight: buildDeterministicInsight(velocity, runway, profile.monthlyBudget) };
}

// The rules decide severity and metrics; the LLM can only contribute wording.
export function composeInsight(rules: Insight, text: InsightText | undefined): InsightResult {
  if (!text) return { ...rules, source: 'rules' };
  return {
    ...rules,
    title: text.title,
    message: text.message,
    recommendations: text.recommendations,
    source: 'llm',
  };
}
