import { ANOMALY_THRESHOLD_PERCENT, addDays, analyzeProfile, resolveAsOf, type InsightText, type SpendingProfile } from './spending';

// Checks the figures in an alert's text against the data. Used in two places: the workflow rejects LLM text that
// fails, and the text-grounding scorer reports it.

export type Figures = { dollars: number[]; percents: number[]; dates: string[] };

// Figures that can legitimately appear in an alert's text for this profile
export function referenceFigures(profile: SpendingProfile): Figures {
  const { velocity, runway } = analyzeProfile(profile);
  const asOf = resolveAsOf(profile.asOf);
  return {
    dollars: [
      profile.monthlyBudget,
      profile.historicalMonthlyAverage,
      velocity.currentVelocity,
      velocity.historicalVelocity,
      velocity.recentSpend,
      velocity.totalMonthSpend,
      runway.remainingBudget, // compared by magnitude, so it also covers the amount already over budget
      runway.projectedMonthEndSpend,
      runway.safeDailySpend,
      profile.monthlyBudget - runway.projectedMonthEndSpend, // projected surplus or overrun
    ],
    percents: [velocity.velocityChangePercent, runway.budgetUtilizationPercent, ANOMALY_THRESHOLD_PERCENT],
    dates: [asOf, addDays(asOf, runway.daysLeftInMonth), ...(runway.projectedDepletionDate ? [runway.projectedDepletionDate] : [])],
  };
}

// Figures count as supported when they are within $1 / 1 point, or 1% relative, of a reference value.
// Compared by magnitude: text states direction in words ("15% lower"), while the data holds -15.
export function isSupported(value: number, references: number[]): boolean {
  return references.some((ref) => {
    const magnitude = Math.abs(ref);
    return Math.abs(value - magnitude) <= Math.max(1, magnitude * 0.01);
  });
}

export function extractFigures(text: string): Figures {
  const toNumber = (s: string) => Number(s.replace(/,/g, ''));
  return {
    dollars: [...text.matchAll(/\$\s?(\d[\d,]*(?:\.\d+)?)/g)].map((m) => toNumber(m[1])),
    percents: [...text.matchAll(/(\d[\d,]*(?:\.\d+)?)\s?%/g)].map((m) => toNumber(m[1])),
    dates: [...text.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)].map((m) => m[0]),
  };
}

export function checkFigures(profile: SpendingProfile, text: InsightText): { total: number; unsupported: string[] } {
  const refs = referenceFigures(profile);
  const found = extractFigures([text.title, text.message, ...text.recommendations].join('\n'));
  return {
    total: found.dollars.length + found.percents.length + found.dates.length,
    unsupported: [
      ...found.dollars.filter((v) => !isSupported(v, refs.dollars)).map((v) => `$${v}`),
      ...found.percents.filter((v) => !isSupported(v, refs.percents)).map((v) => `${v}%`),
      ...found.dates.filter((v) => !refs.dates.includes(v)),
    ],
  };
}

// Asks for the text, and rejects any answer holding a figure that is not in the data. One retry, which names the
// rejected figures; after that the caller keeps the rule-based wording.
export async function writeGroundedText(
  profile: SpendingProfile,
  prompt: string,
  generate: (prompt: string) => Promise<InsightText | undefined>,
): Promise<InsightText | undefined> {
  let request = prompt;
  for (let attempt = 0; attempt < 2; attempt++) {
    const text = await generate(request);
    if (!text) return undefined;
    const { unsupported } = checkFigures(profile, text);
    if (unsupported.length === 0) return text;
    request = `${prompt}\n\nYour previous answer was rejected because these figures are not in the data: ${unsupported.join(', ')}. Write it again using only the figures above.`;
  }
  return undefined;
}
