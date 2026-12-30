import { createStep, createWorkflow } from '@mastra/core/workflows';
import {
  buildDeterministicInsight,
  composeInsight,
  computeRunway,
  computeVelocity,
  explainForecast,
  insightResultSchema,
  insightTextSchema,
  runwayResultSchema,
  spendingProfileSchema,
  velocityResultSchema,
  type InsightText,
  type SpendingProfile,
  type VelocityResult,
} from '../lib/spending';
import { writeGroundedText } from '../lib/grounding';

const analyzeVelocityStep = createStep({
  id: 'analyze-velocity',
  description: 'Analyzes spending velocity by comparing recent 2-day window against historical average',
  inputSchema: spendingProfileSchema,
  outputSchema: velocityResultSchema,
  execute: async ({ inputData }) => computeVelocity(inputData),
});

const calculateRunwayStep = createStep({
  id: 'calculate-runway',
  description: 'Forecasts the month end from previous months, and the date the budget runs out',
  inputSchema: velocityResultSchema,
  outputSchema: runwayResultSchema,
  execute: async ({ getInitData }) => computeRunway(getInitData() as SpendingProfile),
});

const generateInsightStep = createStep({
  id: 'generate-insight',
  description: 'Generates a proactive financial alert with AI-enhanced insight using the financial guardian agent',
  inputSchema: runwayResultSchema,
  outputSchema: insightResultSchema,
  execute: async ({ inputData, getStepResult, getInitData, mastra }) => {
    const runway = inputData;
    const velocity = getStepResult('analyze-velocity') as VelocityResult;
    const initData = getInitData() as SpendingProfile;

    // The verdict (severity + metrics) is decided by the rules first; the LLM only writes the wording
    const rules = buildDeterministicInsight(velocity, runway, initData.monthlyBudget);
    let text: InsightText | undefined;

    const agent = mastra?.getAgent('financialGuardian');

    if (agent) {
      const prompt = `Write the text of a proactive spending alert. The severity is already decided: ${rules.severity.toUpperCase()}.
Use only the figures below; do not invent or recompute other numbers.

User's monthly budget: $${initData.monthlyBudget}
Historical monthly average spending: $${initData.historicalMonthlyAverage}

RECENT PACE:
- Last 2 days spend: $${velocity.recentSpend} ($${velocity.currentVelocity}/day)
- Usual daily rate: $${velocity.historicalVelocity}/day
- Change: ${velocity.velocityChangePercent}%
- Unusual jump, not explained by a recurring bill: ${velocity.isAnomalous}

MONTH-END FORECAST:
- Spent so far: $${velocity.totalMonthSpend} (${runway.budgetUtilizationPercent}% of budget)
- Remaining budget: $${runway.remainingBudget}, days left in month: ${runway.daysLeftInMonth}
- Projected month-end spend: $${runway.projectedMonthEndSpend}
- Expected to go over budget: ${runway.willExceedBudget}
- Expected date the budget runs out: ${runway.projectedDepletionDate ?? 'not this month'}
- Reason: ${explainForecast(runway)}
- Daily spend that stays within budget: $${runway.safeDailySpend}/day

Generate a JSON response with:
- title: short alert title matching the ${rules.severity} severity
- message: concise explanation; when the budget is expected to run out, give the date as YYYY-MM-DD
- recommendations: array of 2-3 actionable suggestions`;

      try {
        text = await writeGroundedText(initData, prompt, async (request) => {
          const response = await agent.generate([{ role: 'user', content: request }], {
            structuredOutput: { schema: insightTextSchema },
            // The metrics are already computed above, so no tool calls are needed here.
            // Gemini also rejects tools combined with structured output in one request.
            toolChoice: 'none',
          });
          return response.object ?? undefined;
        });
      } catch {
        // Keep the rule-based wording
      }
    }

    return composeInsight(rules, text);
  },
});

const spendingAlertWorkflow = createWorkflow({
  id: 'spending-alert-workflow',
  inputSchema: spendingProfileSchema,
  outputSchema: insightResultSchema,
})
  .then(analyzeVelocityStep)
  .then(calculateRunwayStep)
  .then(generateInsightStep);

spendingAlertWorkflow.commit();

export { spendingAlertWorkflow };
