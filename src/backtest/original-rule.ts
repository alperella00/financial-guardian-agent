import type { SpendingProfile } from '../mastra/lib/spending';
import { addDays } from '../mastra/lib/spending';

// The rule this project started with, frozen here as a baseline for the backtest. It projects the last two days'
// pace to the end of the month, and also warns whenever that pace is 20% above the monthly average.
export function originalRule(p: SpendingProfile & { asOf: string }): boolean {
  const recentStart = addDays(p.asOf, -1);
  let recent = 0;
  let spent = 0;
  for (const t of p.transactions) {
    if (t.date > p.asOf) continue;
    if (t.date.slice(0, 7) === p.asOf.slice(0, 7)) spent += t.amount;
    if (t.date >= recentStart) recent += t.amount;
  }
  const pace = recent / 2;
  const usual = p.historicalMonthlyAverage / 30;
  if (usual > 0 && (pace - usual) / usual > 0.2) return true;
  const remaining = p.monthlyBudget - spent;
  if (remaining <= 0) return true;
  const [year, month, day] = p.asOf.split('-').map(Number) as [number, number, number];
  const daysLeft = new Date(Date.UTC(year, month, 0)).getUTCDate() - day;
  return spent + pace * daysLeft > p.monthlyBudget && Math.floor(remaining / pace) <= 5;
}
