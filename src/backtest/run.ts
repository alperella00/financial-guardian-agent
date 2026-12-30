import { fork } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { parseArgs } from 'node:util';
import { addDays, classifySeverity, computeRunway, type SpendingProfile, type Transaction } from '../mastra/lib/spending';
import { loadBerka } from './berka';
import { originalRule } from './original-rule';

// Replays real account-months one day at a time and asks each method, every day: "warn now?"
//   caught      = months that went over budget and got a warning before the day it happened
//   false alarm = months that stayed within budget but got a warning anyway
// Settings are chosen on the tuning accounts (30%); the reported result uses the other 70%.
// Usage: npm run backtest -- [--split tune|test] [--budget 1.1] [--file data/berka/trans.csv]

const { values: args } = parseArgs({
  options: {
    split: { type: 'string', default: 'test' },
    budget: { type: 'string', default: '1.1' },
    file: { type: 'string', default: 'data/berka/trans.csv' },
    out: { type: 'string' },
  },
});
if (!existsSync(args.file)) {
  console.error(`${args.file} not found. See "Backtest" in the README for the download command.`);
  process.exit(1);
}
const BUDGET_FACTOR = Number(args.budget); // budget = this x the average of the three months before
const MIN_BUDGET = 1000; // CZK; skips nearly unused accounts

type Method = (p: SpendingProfile & { asOf: string }, spent: number) => boolean;

const methods: Record<string, Method> = {
  'Original rule (2-day pace)': originalRule,
  '80% of budget spent': (p, spent) => spent >= 0.8 * p.monthlyBudget,
  'New rule, first months of a user': (p) => alerts({ ...p, transactions: p.transactions.filter((t) => t.date.slice(0, 7) === p.asOf.slice(0, 7)) }),
  'New rule': (p) => alerts(p),
};

// The same functions the workflow uses: anything above "info" is a message to the user
function alerts(p: SpendingProfile): boolean {
  return classifySeverity(computeRunway(p)) !== 'info';
}

type Tally = { caught: number; missed: number; falseAlarms: number; quiet: number; lead: number[] };
const tallies = new Map<string, Tally>(
  Object.keys(methods).map((name) => [name, { caught: 0, missed: 0, falseAlarms: 0, quiet: 0, lead: [] }]),
);

const nextMonth = (month: string) => addDays(`${month}-28`, 4).slice(0, 7);
const lastDay = (month: string) => Number(addDays(`${nextMonth(month)}-01`, -1).slice(8, 10));

// The parent process splits the accounts over a few children and adds up their counts.
const shard = process.env.BACKTEST_SHARD?.split('/').map(Number);
const shards = Math.min(4, availableParallelism());
const inThisRun = (id: string) =>
  Number(id) % 10 < 3 === (args.split === 'tune') && (!shard || Math.floor(Number(id) / 10) % shard[1]! === shard[0]);

let months = 0;
let over = 0;
let usedAccounts = 0;
if (!shard) {
  await Promise.all(
    Array.from({ length: shards }, (_, i) => new Promise<void>((resolve, reject) => {
      const child = fork(process.argv[1]!, process.argv.slice(2), { env: { ...process.env, BACKTEST_SHARD: `${i}/${shards}` } });
      child.on('message', (part: { months: number; over: number; usedAccounts: number; tallies: [string, Tally][] }) => {
        months += part.months;
        over += part.over;
        usedAccounts += part.usedAccounts;
        for (const [name, t] of part.tallies) {
          const sum = tallies.get(name)!;
          for (const key of ['caught', 'missed', 'falseAlarms', 'quiet'] as const) sum[key] += t[key];
          sum.lead.push(...t.lead);
        }
      });
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`shard ${i} exited with code ${code}`))));
    })),
  );
}

for (const [id, transactions] of shard ? await loadBerka(args.file, inThisRun) : []) {
  transactions.sort((a, b) => (a.date < b.date ? -1 : 1));
  const byMonth = new Map<string, Transaction[]>();
  const last = transactions.at(-1)!.date.slice(0, 7);
  for (let m = transactions[0]!.date.slice(0, 7); m <= last; m = nextMonth(m)) byMonth.set(m, []);
  for (const t of transactions) byMonth.get(t.date.slice(0, 7))!.push(t);
  const keys = [...byMonth.keys()];
  const totals = keys.map((m) => byMonth.get(m)!.reduce((sum, t) => sum + t.amount, 0));

  let used = false;
  // The first month is partial and the last may be cut off, so neither is used.
  for (let i = 4; i < keys.length - 1; i++) {
    const average = (totals[i - 1]! + totals[i - 2]! + totals[i - 3]!) / 3;
    const budget = average * BUDGET_FACTOR;
    if (budget < MIN_BUDGET || [1, 2, 3].some((k) => totals[i - k] === 0)) continue;
    used = true;
    months++;
    const month = keys[i]!;
    const current = byMonth.get(month)!;
    const window = keys.slice(Math.max(1, i - 6), i + 1).flatMap((m) => byMonth.get(m)!);

    let crossed = Infinity;
    let sum = 0;
    for (const t of current) {
      sum += t.amount;
      if (sum > budget) {
        crossed = Number(t.date.slice(8, 10));
        break;
      }
    }
    if (crossed !== Infinity) over++;

    const waiting = new Set(Object.keys(methods));
    const end = Math.min(lastDay(month), crossed - 1); // a warning on or after the day it happens is too late
    let spent = 0;
    let next = 0;
    for (let d = 1; d <= end && waiting.size; d++) {
      const asOf = `${month}-${String(d).padStart(2, '0')}`;
      while (next < current.length && current[next]!.date <= asOf) spent += current[next++]!.amount;
      const profile = { userId: id, monthlyBudget: budget, historicalMonthlyAverage: average, transactions: window, asOf };
      for (const name of waiting) {
        if (!methods[name]!(profile, spent)) continue;
        waiting.delete(name);
        const tally = tallies.get(name)!;
        if (crossed === Infinity) tally.falseAlarms++;
        else {
          tally.caught++;
          tally.lead.push(crossed - d);
        }
      }
    }
    for (const name of waiting) tallies.get(name)![crossed === Infinity ? 'quiet' : 'missed']++;
  }
  if (used) usedAccounts++;
}

if (shard) {
  process.send!({ months, over, usedAccounts, tallies: [...tallies] }, () => process.exit(0));
} else report();

function report() {
  const pct = (a: number, b: number) => Math.round((1000 * a) / b) / 10;
  const rows = [...tallies].map(([method, t]) => {
    const precision = t.caught / (t.caught + t.falseAlarms);
    const recall = t.caught / (t.caught + t.missed);
    const lead = t.lead.sort((a, b) => a - b);
    return {
      method,
      'caught in time %': pct(t.caught, t.caught + t.missed),
      'false alarm %': pct(t.falseAlarms, t.falseAlarms + t.quiet),
      'warnings that were right %': pct(t.caught, t.caught + t.falseAlarms),
      'median days ahead': lead[lead.length >> 1] ?? 0,
      F1: Math.round((2000 * precision * recall) / (precision + recall)) / 1000,
    };
  });
  console.log(`${args.split} split: ${usedAccounts} accounts, ${months} account-months, ${over} over budget (${pct(over, months)}%)`);
  console.table(rows);
  if (args.out) writeFileSync(args.out, JSON.stringify({ split: args.split, budgetFactor: BUDGET_FACTOR, accounts: usedAccounts, months, over, rows }, null, 2));
}
