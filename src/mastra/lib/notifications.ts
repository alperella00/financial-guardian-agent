import type { InsightResult, Severity } from './spending';

// Decides whether an alert is worth sending. A daily check would otherwise repeat the same warning every morning:
// each user gets one warning a month, and one more message if it turns critical.

export type SentAlerts = Record<string, { month: string; severity: Severity }>;

const LEVEL: Record<Severity, number> = { info: 0, warning: 1, critical: 2 };

export function shouldSend(sent: SentAlerts, userId: string, asOf: string, severity: Severity): boolean {
  if (severity === 'info') return false;
  const last = sent[userId];
  return !last || last.month !== asOf.slice(0, 7) || LEVEL[severity] > LEVEL[last.severity];
}

export function formatAlert(userId: string, insight: InsightResult): string {
  return [`[${insight.severity.toUpperCase()}] ${userId}: ${insight.title}`, insight.message, ...insight.recommendations.map((r) => `- ${r}`)].join('\n');
}
