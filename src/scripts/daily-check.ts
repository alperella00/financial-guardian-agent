import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { mastra } from '../mastra';
import { formatAlert, shouldSend, type SentAlerts } from '../mastra/lib/notifications';
import { analyzeProfile, insightResultSchema, resolveAsOf, spendingProfileSchema } from '../mastra/lib/spending';

// Runs over every user once and sends only new alerts. Meant for a scheduler, for example every morning at 8:
//   0 8 * * * cd /path/to/financial-guardian-agent && npm run check -- --file profiles.json
// Alerts go to the console, and to ALERT_WEBHOOK_URL as {"text": "..."} (the format Slack accepts) when it is set.

const { values: args } = parseArgs({
  options: {
    file: { type: 'string', default: 'data/profiles.example.json' },
    state: { type: 'string', default: 'data/sent-alerts.json' },
    'as-of': { type: 'string' },
  },
});

const profiles = z.array(spendingProfileSchema).parse(JSON.parse(readFileSync(args.file, 'utf8')));
const sent: SentAlerts = existsSync(args.state) ? JSON.parse(readFileSync(args.state, 'utf8')) : {};
const webhook = process.env.ALERT_WEBHOOK_URL;
let sentNow = 0;
let failed = 0;

for (const profile of profiles) {
  const asOf = resolveAsOf(args['as-of'] ?? profile.asOf);
  const input = { ...profile, asOf };
  // The rules alone decide whether to send, so the model is only called for alerts that go out
  const { severity } = analyzeProfile(input).insight;
  if (!shouldSend(sent, profile.userId, asOf, severity)) continue;
  try {
    const run = await mastra.getWorkflow('spendingAlertWorkflow').createRun();
    const result = await run.start({ inputData: input });
    if (result.status !== 'success') throw new Error(`workflow ${result.status}`);
    const text = formatAlert(profile.userId, insightResultSchema.parse(result.result));
    console.log(`${text}\n`);
    if (webhook) {
      const response = await fetch(webhook, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`webhook answered ${response.status}`);
    }
  } catch (error) {
    failed++; // not marked as sent, so the next run tries again
    console.error(`${profile.userId}: ${(error as Error).message}`);
    continue;
  }
  sent[profile.userId] = { month: asOf.slice(0, 7), severity };
  writeFileSync(`${args.state}.tmp`, JSON.stringify(sent, null, 2));
  renameSync(`${args.state}.tmp`, args.state);
  sentNow++;
}
console.log(`${profiles.length} users checked, ${sentNow} alerts sent, ${failed} failed`);
process.exit(failed ? 1 : 0);
