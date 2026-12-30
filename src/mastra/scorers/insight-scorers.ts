import { createScorer } from '@mastra/core/evals';
import { checkFigures } from '../lib/grounding';
import type { InsightResult, Severity, SpendingProfile } from '../lib/spending';

// Code-based scorers (no LLM judge) for the spending-alert workflow output.

export type InsightGroundTruth = { expectedSeverity: Severity };

// Does the alert level match the labeled expectation for the scenario?
// Severity is always rule-based, so this checks the rules against the labels.
export const severityAccuracyScorer = createScorer<SpendingProfile, InsightResult>({
  id: 'severity-accuracy',
  name: 'Severity Accuracy',
  description: 'Checks that the alert severity matches the labeled expected severity for the scenario',
}).generateScore(({ run }) => {
  const expected = (run.groundTruth as InsightGroundTruth | undefined)?.expectedSeverity;
  if (!expected) return 1;
  return run.output.severity === expected ? 1 : 0;
});

// Are the dollar amounts, percentages and dates in the alert text derived from the data?
// Catches invented figures; it cannot tell when a real figure is attached to the wrong claim.
export const textGroundingScorer = createScorer<SpendingProfile, InsightResult>({
  id: 'text-grounding',
  name: 'Text Grounding',
  description: 'Fraction of dollar amounts, percentages and dates in the alert text that match values derived from the data',
})
  .analyze(({ run }) => {
    if (!run.input) throw new Error('text-grounding needs the workflow input to derive the reference figures');
    return checkFigures(run.input, run.output);
  })
  .generateScore(({ results }) => {
    const { total, unsupported } = results.analyzeStepResult;
    return total === 0 ? 1 : (total - unsupported.length) / total;
  })
  .generateReason(({ results, score }) => {
    const { total, unsupported } = results.analyzeStepResult;
    return unsupported.length === 0
      ? `All ${total} figures grounded (score ${score})`
      : `Unsupported figures: ${unsupported.join(', ')}`;
  });

export const insightScorers = { severityAccuracyScorer, textGroundingScorer };
