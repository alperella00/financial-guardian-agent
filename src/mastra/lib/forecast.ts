import { overrunModel as model } from './overrun-model';
import type { SpendingProfile } from './spending';

// Will this month end over budget?
//
// With at least three previous months of transactions, each of them gives one possible ending:
//   spent so far + what the user spent in that month after today's date
// Rent paid on the 1st is therefore never projected forward, and rent due on the 25th is not forgotten.
// A small logistic model turns those endings into one risk score. Its seven weights and its threshold come from
// analysis/train_overrun_model.py and are checked on other accounts by `npm run backtest`.
//
// Without that history, the monthly average is used instead (averageForecast below).

export const HISTORY_MONTHS = 6;
export const MIN_HISTORY_MONTHS = 3;
// Without history, warn once this share of the budget is spent and the usual pace would go over it.
export const SPENT_WARNING_SHARE = 0.8;

export type DatedProfile = SpendingProfile & { asOf: string };

export type Forecast = {
  method: 'history' | 'average';
  projectedMonthEndSpend: number;
  willExceedBudget: boolean;
  /** Day of this month on which the budget is expected to run out; null when it is expected to last. */
  depletionDay: number | null;
  /** 0-1 score from the model; null when there is not enough history to use it. */
  risk: number | null;
  /** How many of the compared past months would push this month over budget. */
  monthsOver: number;
  monthsCompared: number;
};

const monthIndex = (day: string) => Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7)) - 1;
const dayOfMonth = (day: string) => Number(day.slice(8, 10));
export const daysInMonth = (day: string) => new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)), 0)).getUTCDate();

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

// Keeps the margin finite when every previous month is the same. Same value as in the training script.
const MIN_SPREAD = 0.05;

function meanAndDeviation(xs: number[]): [number, number] {
  const mean = xs.reduce((sum, x) => sum + x, 0) / xs.length;
  return [mean, Math.sqrt(xs.reduce((sum, x) => sum + (x - mean) ** 2, 0) / xs.length)];
}

const clip = (x: number) => Math.max(-5, Math.min(5, x));

export function overspendRisk(features: Record<keyof typeof model.weights, number>): number {
  let z = model.intercept;
  for (const name of Object.keys(model.weights) as (keyof typeof model.weights)[]) z += model.weights[name] * clip(features[name]);
  return 1 / (1 + Math.exp(-z));
}

export function forecastMonth(profile: DatedProfile): Forecast {
  const { asOf, monthlyBudget: budget } = profile;
  const month = monthIndex(asOf);
  const today = dayOfMonth(asOf);
  const lastDay = daysInMonth(asOf);

  let spent = 0;
  const past = Array.from({ length: HISTORY_MONTHS }, () => ({ total: 0, afterToday: new Array<number>(32).fill(0) }));
  for (const t of profile.transactions) {
    const back = month - monthIndex(t.date);
    if (back === 0) {
      if (t.date <= asOf) spent += t.amount;
    } else if (back > 0 && back <= HISTORY_MONTHS) {
      const m = past[back - 1];
      m.total += t.amount;
      const day = dayOfMonth(t.date);
      if (day > today) m.afterToday[day] += t.amount;
    }
  }
  const history = past.filter((m) => m.total > 0);
  if (history.length < MIN_HISTORY_MONTHS || budget <= 0) return averageForecast(profile, spent);

  const crossings: number[] = [];
  const endings = history.map((m) => {
    let sum = spent;
    let crossed = false;
    for (let day = today + 1; day <= 31; day++) {
      sum += m.afterToday[day];
      if (!crossed && sum > budget) {
        crossed = true;
        crossings.push(Math.min(day, lastDay));
      }
    }
    return sum;
  });
  const monthsOver = endings.filter((e) => e > budget).length;
  const [, deviation] = meanAndDeviation(history.map((m) => m.total));
  const [meanEnding, spread] = meanAndDeviation(endings);
  const projected = median(endings);
  const risk = overspendRisk({
    spentShare: spent / budget,
    monthElapsed: today / lastDay,
    shareOver: monthsOver / endings.length,
    medianEnding: projected / budget,
    lowestEnding: Math.min(...endings) / budget,
    volatility: deviation / budget,
    margin: (meanEnding / budget - 1) / (spread / budget + MIN_SPREAD),
  });
  const willExceedBudget = spent > budget || risk >= model.threshold;
  return {
    method: 'history',
    projectedMonthEndSpend: projected,
    willExceedBudget,
    depletionDay: !willExceedBudget ? null : spent > budget ? today : crossings.length ? Math.round(median(crossings)) : lastDay,
    risk,
    monthsOver,
    monthsCompared: endings.length,
  };
}

// Fewer than three months of history. Projecting from the monthly average alone was no better than chance on real
// accounts, so the projection is only shown, and a warning waits until most of the budget is actually spent.
function averageForecast(profile: DatedProfile, spent: number): Forecast {
  const { asOf, historicalMonthlyAverage: average, monthlyBudget: budget } = profile;
  const today = dayOfMonth(asOf);
  const usualDaily = Math.max(0, average) / 30;
  const projected = spent + usualDaily * (daysInMonth(asOf) - today);
  const willExceedBudget = spent > budget || (spent >= SPENT_WARNING_SHARE * budget && projected > budget);
  return {
    method: 'average',
    projectedMonthEndSpend: projected,
    willExceedBudget,
    depletionDay: !willExceedBudget ? null : spent > budget ? today : Math.min(daysInMonth(asOf), today + Math.floor((budget - spent) / usualDaily)),
    risk: null,
    monthsOver: 0,
    monthsCompared: 0,
  };
}
