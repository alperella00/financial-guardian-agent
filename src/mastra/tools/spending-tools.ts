import { createTool } from '@mastra/core/tools';
import {
  analyzeProfile,
  computeRunway,
  computeVelocity,
  insightSchema,
  runwayResultSchema,
  spendingProfileSchema,
  velocityResultSchema,
} from '../lib/spending';

export const analyzeSpendingVelocity = createTool({
  id: 'analyze-spending-velocity',
  description: 'Analyzes spending velocity by comparing recent spend rate against historical average. Detects anomalous acceleration in spending patterns.',
  inputSchema: spendingProfileSchema,
  outputSchema: velocityResultSchema,
  execute: async (inputData) => computeVelocity(inputData),
});

export const calculateRunway = createTool({
  id: 'calculate-runway',
  description: 'Forecasts how the month ends by comparing it with previous months: projected spend, whether it goes over budget, and the expected date the budget runs out.',
  inputSchema: spendingProfileSchema,
  outputSchema: runwayResultSchema,
  execute: async (inputData) => computeRunway(inputData),
});

export const generateFinancialInsight = createTool({
  id: 'generate-financial-insight',
  description: 'Generates the rule-based alert for a spending profile: severity level, message and recommendations.',
  inputSchema: spendingProfileSchema,
  outputSchema: insightSchema,
  execute: async (inputData) => analyzeProfile(inputData).insight,
});
