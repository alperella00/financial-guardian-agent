import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mastra } from '../src/mastra';
import { scenarios } from '../src/data/scenarios';
import {
  analyzeProfile,
  composeInsight,
  spendingProfileSchema,
  type InsightText,
} from '../src/mastra/lib/spending';
import { forecastMonth } from '../src/mastra/lib/forecast';
import { checkFigures, extractFigures, isSupported, referenceFigures, writeGroundedText } from '../src/mastra/lib/grounding';
import { shouldSend } from '../src/mastra/lib/notifications';

const profile = (overrides: Record<string, unknown> = {}) => ({
  userId: 'u',
  monthlyBudget: 3000,
  historicalMonthlyAverage: 3000,
  asOf: '2026-03-20',
  transactions: [{ amount: 500, category: 'shopping', date: '2026-03-19' }],
  ...overrides,
});

test('dates must be real YYYY-MM-DD calendar days', () => {
  for (const asOf of ['31/10/2026', '', '2026-02-30', '2026-3-5']) {
    const result = spendingProfileSchema.safeParse(profile({ asOf }));
    assert.equal(result.success, false, `asOf "${asOf}" should be rejected`);
    assert.deepEqual(result.error?.issues[0].path, ['asOf']);
  }
  assert.equal(spendingProfileSchema.safeParse(profile()).success, true);
  assert.equal(spendingProfileSchema.safeParse(profile({ asOf: undefined })).success, true);
});

test('a badly formatted transaction date is rejected instead of silently ignored', () => {
  const bad = profile({ transactions: [{ amount: 500, category: 'shopping', date: '19/03/2026' }] });
  const result = spendingProfileSchema.safeParse(bad);
  assert.equal(result.success, false);
  assert.deepEqual(result.error?.issues[0].path, ['transactions', 0, 'date']);
});

test('the workflow rejects an invalid date with a validation error naming the field', async () => {
  const run = await mastra.getWorkflow('spendingAlertWorkflow').createRun();
  await assert.rejects(run.start({ inputData: profile({ asOf: '31/10/2026' }) }), (err: Error) => {
    assert.match(err.message, /Invalid input data/);
    assert.match(err.message, /asOf/);
    return true;
  });
});

test('LLM text cannot change the rule-based severity or metrics', () => {
  const critical = scenarios.find((s) => s.name === 'runway-critical')!;
  const rules = analyzeProfile(critical.input).insight;
  // A model that ignores the schema and tries to downgrade the alert
  const llmText = {
    title: 'All good',
    message: 'Nothing to worry about.',
    recommendations: ['Relax'],
    severity: 'info',
    metrics: { remainingBudget: 999999 },
  } as unknown as InsightText;

  const result = composeInsight(rules, llmText);
  assert.equal(result.severity, 'critical');
  assert.deepEqual(result.metrics, rules.metrics);
  assert.equal(result.message, 'Nothing to worry about.');
  assert.equal(result.source, 'llm');
  assert.equal(composeInsight(rules, undefined).source, 'rules');
});

test('text grounding: extracts figures and flags ones not derived from the data', () => {
  const spike = scenarios.find((s) => s.name === 'spike-within-budget')!;
  const refs = referenceFigures(spike.input);
  const found = extractFigures('Up 30% to $130/day. $1,840 left; cap at $167/day. Keep a $999 buffer.');
  assert.deepEqual(found, { dollars: [130, 1840, 167, 999], percents: [30], dates: [] });
  assert.deepEqual(found.dollars.filter((v) => !isSupported(v, refs.dollars)), [999]);
});

test('text grounding: a decrease written as "15% lower" matches a -15% change', () => {
  const onTrack = scenarios.find((s) => s.name === 'on-track')!;
  assert.equal(analyzeProfile(onTrack.input).velocity.velocityChangePercent, -15);
  assert.equal(isSupported(15, referenceFigures(onTrack.input).percents), true);
});

test('safe daily spend is $0, not negative, once the budget is exceeded', () => {
  const depleted = scenarios.find((s) => s.name === 'budget-depleted')!;
  const { runway } = analyzeProfile(depleted.input);
  assert.ok(runway.remainingBudget < 0);
  assert.equal(runway.safeDailySpend, 0);
  assert.equal(isSupported(0, referenceFigures(depleted.input).dollars), true);
});

test('every labeled scenario gets its expected severity from the rules', () => {
  for (const s of scenarios) {
    assert.equal(analyzeProfile(s.input).insight.severity, s.groundTruth.expectedSeverity, s.name);
  }
});

const scenario = (name: string) => scenarios.find((s) => s.name === name)!.input;

test('a payment in the future or in another month does not count as spent this month', () => {
  const p = profile({
    transactions: [
      { amount: 100, category: 'a', date: '2026-03-20' },
      { amount: 999, category: 'a', date: '2026-03-21' },
      { amount: 999, category: 'a', date: '2026-02-28' },
      { amount: 999, category: 'a', date: '2025-03-10' },
    ],
  });
  assert.equal(analyzeProfile(p).runway.remainingBudget, 2900);
});

test('the forecast adds what previous months spent after this date, including across a new year', () => {
  const month = (m: string, late: number) => [
    { amount: 1000, category: 'early', date: `${m}-05` },
    { amount: late, category: 'late', date: `${m}-25` },
  ];
  const p = {
    ...profile({ asOf: '2026-01-10', monthlyBudget: 2000 }),
    transactions: [...month('2025-12', 300), ...month('2025-11', 500), ...month('2025-10', 1500), { amount: 900, category: 'early', date: '2026-01-05' }],
  };
  const f = forecastMonth(p);
  assert.equal(f.method, 'history');
  assert.equal(f.projectedMonthEndSpend, 1400); // 900 + median(300, 500, 1500)
  assert.deepEqual([f.monthsOver, f.monthsCompared], [1, 3]);
});

test('two previous months are not enough history to use the model', () => {
  const p = { ...scenario('steady-overspend'), asOf: '2026-03-12' };
  const recent = p.transactions.filter((t) => t.date >= '2026-01-01');
  assert.equal(forecastMonth({ ...p, transactions: recent }).method, 'average');
  assert.equal(forecastMonth(p).method, 'history');
});

test('the date the budget runs out is the day the bill is due, not an average pace', () => {
  const { runway } = analyzeProfile(scenario('bill-still-due'));
  assert.equal(runway.projectedDepletionDate, '2026-03-25');
  assert.equal(runway.daysUntilBudgetDepleted, 7);
});

test('rent that comes every month is not reported as a spending spike', () => {
  const p = scenario('rent-just-paid');
  assert.equal(analyzeProfile(p).velocity.isAnomalous, false);
  const oneOff = { ...p, transactions: p.transactions.map((t) => (t.date === '2026-03-01' && t.category === 'rent' ? { ...t, category: 'travel' } : t)) };
  assert.equal(analyzeProfile(oneOff).velocity.isAnomalous, true);
});

test('rule-based text only contains figures from the data, in every scenario', () => {
  for (const s of scenarios) assert.deepEqual(checkFigures(s.input, analyzeProfile(s.input).insight).unsupported, [], s.name);
});

test('LLM text with an invented figure is retried once, then dropped', async () => {
  const p = scenario('bill-still-due');
  const invented = { title: 'Careful', message: 'You will overspend by $4321 on 2026-03-28.', recommendations: [] };
  const honest = { title: 'Careful', message: 'The budget runs out around 2026-03-25.', recommendations: ['Keep to $120/day'] };

  const prompts: string[] = [];
  const answers = [invented, honest];
  const fixed = await writeGroundedText(p, 'PROMPT', async (prompt) => (prompts.push(prompt), answers.shift()));
  assert.equal(fixed, honest);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /\$4321, 2026-03-28/);

  let calls = 0;
  assert.equal(await writeGroundedText(p, 'PROMPT', async () => (calls++, invented)), undefined);
  assert.equal(calls, 2);
});

test('the same alert is not sent twice in a month, but a worse one is', () => {
  const sent = { u: { month: '2026-03', severity: 'warning' as const } };
  assert.equal(shouldSend({}, 'u', '2026-03-10', 'warning'), true);
  assert.equal(shouldSend(sent, 'u', '2026-03-11', 'warning'), false);
  assert.equal(shouldSend(sent, 'u', '2026-03-12', 'critical'), true);
  assert.equal(shouldSend(sent, 'u', '2026-04-02', 'warning'), true);
  assert.equal(shouldSend({}, 'u', '2026-03-10', 'info'), false);
});
