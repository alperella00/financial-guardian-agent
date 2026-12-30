# Financial Guardian Agent

A personal-finance agent built with [Mastra](https://mastra.ai/) and TypeScript. Every day it asks one question: will this month end over budget? If so, it sends one alert that says when the budget runs out, why it thinks so, and what daily amount still fits.

> "This month is heading for $3240 against a budget of $3000. The budget is expected to run out around 2026-03-25. In 6 of your last 6 months, what you spent after this date would take you over budget. Keep to $120/day, bills included, to finish within budget."

The rules decide **whether** to alert and compute every figure. The LLM only writes the wording, and its text is rejected if it contains a figure that is not in the data.

**Tested on real bank data:** the first version of this project looked at the last two days' pace. Replayed over 103,569 real account-months, it raised a false alarm in 97% of the months that stayed within budget. The current version does so in 10%, and two out of three of its warnings are right. It also catches fewer overruns: 34% in time, a median of 7 days ahead. See [Backtest](#backtest-on-real-bank-data).

## How it works

```
spending profile ──► analyze-velocity ──► calculate-runway ──► generate-insight ──► alert
(budget, history,     last 2 days vs        month-end forecast    rules decide the      severity + metrics (rules),
 transactions)        the usual rate,       from previous         verdict; LLM writes   title, message and
                      bills excluded        months, date the      the wording, code     recommendations (LLM,
                                            budget runs out       checks its figures    or rules if rejected)
```

**The forecast** (`src/mastra/lib/forecast.ts`): each of the last six months gives one possible ending, *spent so far + what you spent in that month after today's date*. Rent paid on the 1st is therefore never projected forward, and a bill due on the 25th is not forgotten. A logistic model with seven weights turns those endings into one risk score. With fewer than three months of history it falls back to a simple rule: warn once 80% of the budget is spent and the usual pace would go over.

- **Agent:** `Financial Guardian`, a Mastra `Agent` with memory and three tools. Its model is set by `GUARDIAN_MODEL` (default: Claude Sonnet 4.5 through OpenRouter).
  - `analyzeSpendingVelocity`: compares the last two days with the usual daily rate; recurring bills do not count as a spike.
  - `calculateRunway`: forecasts the month end and the date the budget runs out.
  - `generateFinancialInsight`: produces the rule-based alert with a severity level.
- **Workflow:** `spending-alert-workflow`, a typed three-step Mastra workflow. The last step first builds the rule-based alert, which fixes the **severity and metrics**. It then asks the agent for Zod-validated **structured output** containing only the title, message and recommendations. If that text contains a dollar amount, percentage or date that is not in the data, it is sent back once with the rejected figures named; if it fails again, or the LLM call fails, the rule-based wording is kept. The `source` field says who wrote the text (`llm` or `rules`). The verdict always comes from the rules.
- **Daily check:** `npm run check` goes over all users and sends only what is new: one warning a month per user, and one more message if it turns critical. Alerts are printed, and posted to `ALERT_WEBHOOK_URL` when it is set. The model is called only for alerts that go out.
- **Severity:** `info` = nothing to send, `warning` = heading over budget, `critical` = used up, or expected to be within 5 days.
- **Input validation:** dates must be real `YYYY-MM-DD` calendar days. A value like `31/10/2026` is rejected with a validation error that names the field, instead of crashing or being silently ignored.
- **Observability:** LibSQL storage, Pino logging and Mastra tracing, with `SensitiveDataFilter` hiding secrets in traces.

### Design decisions

- **The LLM never decides the verdict.** The forecast, dates and severity are computed in `src/mastra/lib/`. The LLM only writes the explanation and recommendations, and cannot override severity or metrics (`composeInsight`, covered by a test).
- **A jump in pace is not an alert.** Two fast days say little about how a month ends, so they are mentioned but not sent.
- **An explainable forecast over a stronger model.** In cross-validation on the tuning accounts, with the same seven inputs and 10% false alarms, gradient boosting caught 37.5% of overruns against 34.2% for the logistic model. The small model was kept because its reasoning can be shown to the user ("in 6 of your last 6 months…") and it runs as a few lines of TypeScript.
- **One source of truth.** The tools, the workflow steps, the scorers and the backtest all use the same functions.
- **Reproducible runs.** Inputs take an optional `asOf` date, and all date math is done on UTC calendar days, so a scenario gives the same result on any machine and any day.

## Getting started

Requires Node.js 22.13+.

```bash
npm install
cp .env.example .env   # add OPENROUTER_API_KEY, or GOOGLE_GENERATIVE_AI_API_KEY + GUARDIAN_MODEL=google/gemini-3.5-flash
```

| Command | What it does |
|---|---|
| `npm run dev` | Opens Mastra Studio at http://localhost:4111 to chat with the agent and run the workflow |
| `npm run example -- <scenario>` | Runs the workflow on one labeled scenario and prints the alert |
| `npm run check -- --file profiles.json` | Daily check over all users; sends only new alerts (example profiles in `data/`) |
| `npm run eval` | Runs every scenario through the workflow and scores the results |
| `npm run backtest` | Replays real bank data and compares the alert rules (needs the dataset, see below) |
| `npm test` | Unit tests: forecast, date validation, verdict protection, figure check and retry, repeat alerts, scenario labels |
| `npm run typecheck` | TypeScript type check |

Without an API key, the workflow still runs: the LLM step fails and the rule-based fallback writes the alert (`"source": "rules"`).

> **Before deploying:** the Mastra server has no authentication configured. `npm run dev` only listens on `localhost`, but if you deploy it (`mastra build` / `mastra start`), add [server auth](https://mastra.ai/docs/server/auth) first. Otherwise anyone who can reach it can call the agent with your API key. `CloudExporter` only sends traces when `MASTRA_CLOUD_ACCESS_TOKEN` is set.

### Example output

`npm run example -- bill-still-due` without an API key (`source: "rules"`). Spending looks normal on the 18th, but the 1200 bill that comes every 25th does not fit in what is left:

```json
{
  "severity": "warning",
  "title": "Heading Over Budget",
  "message": "This month is heading for $3240 against a budget of $3000. The budget is expected to run out around 2026-03-25. In 6 of your last 6 months, what you spent after this date would take you over budget.",
  "recommendations": [
    "Keep to $120/day, bills included, to finish within budget",
    "Move any large purchase to next month"
  ],
  "metrics": {
    "velocityChangePercent": -17.24,
    "projectedMonthEndSpend": 3240,
    "projectedDepletionDate": "2026-03-25",
    "remainingBudget": 1560,
    "dailyBurnRate": 80
  },
  "source": "rules"
}
```

## Backtest on real bank data

The [Berka dataset](https://www.kaggle.com/datasets/marceloventura/the-berka-dataset) holds about a million anonymised transactions of a Czech bank from 1993-1998. `npm run backtest` replays it day by day with the same functions the workflow uses, and asks each rule every day whether it would warn.

Test set: 3,138 accounts, 103,569 account-months, of which 36.1% went over budget.

| Rule | Overruns caught in time | False alarms | Warnings that were right | Median days ahead |
|---|---|---|---|---|
| Original rule (pace of the last 2 days) | 84.5% | 96.6% | 33.1% | 10 |
| "80% of budget spent" | 30.4% | 26.1% | 39.6% | 5 |
| Current, user without history | 30.1% | 21.8% | 43.8% | 5 |
| **Current** | **34.2%** | **10.3%** | **65.3%** | **7** |

*Caught in time* means the warning came before the day the budget was crossed. *False alarms* is the share of months within budget that got a warning. The original rule's 84.5% is not skill: it warned in almost every month.

**How it was set up**
- The dataset has no budgets. Each month's budget is 110% of the average of the three months before it.
- The model and the choice of rule used 30% of the accounts (`id % 10 < 3`); the table is the other 70%. The threshold was set to give 10% false alarms on the tuning accounts.
- The test accounts were scored for two versions of the model. The first (35.6% caught, 10.3% false alarms) stayed silent for a user whose six previous months all pointed over budget. The scenario test caught that, a seventh input was added to fix it, and the table shows the second version.
- With the budget at 100% or 125% of the average, the current rule catches 41.8% / 29.7% with 15.5% / 6.6% false alarms.

**What it does not show.** These are 1990s accounts with a median of about three outgoing payments a month, mostly bills and cash withdrawals. A card used daily behaves differently, and the budgets are synthetic. Two thirds of overruns were still missed.

```bash
kaggle datasets download marceloventura/the-berka-dataset -p data/berka --unzip
npm run backtest                             # test accounts, about 15 seconds
npm run backtest -- --split tune             # tuning accounts
uv run analysis/train_overrun_model.py       # refit the model (Python)
```

## Evaluation

`src/data/scenarios.ts` holds nine labeled scenarios: on track, a spike within budget, two fast days, about one day of budget left, budget already exceeded, the last day of the month, a steady overspend with no spike, rent paid yesterday, and a bill that is still due. Two code-based Mastra scorers (no LLM judge) score each workflow output:

- **Severity accuracy:** does the alert level match the scenario's labeled severity? Severity is always rule-based, so this validates the rules.
- **Text grounding:** what fraction of the dollar amounts, percentages and dates in the title, message and recommendations are derived from the data (within $1, 1 point or 1%)? This catches invented figures in the LLM's wording.

`npm run eval` reports LLM-written and fallback outputs separately, because fallback text is grounded by construction.

### LLM results so far

> These runs are from the earlier version with six scenarios. **They have not been repeated since the forecast and the figure check were added**, so they describe the LLM's wording, not the current alerts. Two labels have changed since: `spike-within-budget` and `acceleration-over-budget` (now `two-fast-days`) were `warning` and are now `info`, because the backtest showed that a jump in pace alone is a poor reason to alert.

Two runs with Gemini Flash on the free tier:

| scenario | expected then | run 1 | run 2 |
|---|---|---|---|
| on-track | info | info (**llm**) | info (**llm**) |
| spike-within-budget | warning | warning (**llm**) | warning (rules) |
| acceleration-over-budget | warning | warning (**llm**) | warning (**llm**) |
| runway-critical | critical | critical (**llm**) | critical (**llm**) |
| budget-depleted | critical | critical (**llm**), text grounding 0.83 | critical (rules) |
| last-day-of-month | info | info (**llm**) | info (rules) |

- **Severity accuracy:** 100% on all 12 outputs (9 written by the LLM, 3 by the rule-based fallback after free-tier API errors).
- **Text grounding on LLM text:** 97.2% in run 1, 100% in run 2.

Building the eval surfaced three bugs, two of them in this project's own code:

1. **Scorer false positive.** An earlier version flagged "15% lower" as unsupported because the data holds -15%. Figures are now compared by magnitude (regression test added).
2. **Negative "safe daily spend" in the prompt.** In the budget-depleted scenario the prompt passed `$-23.64/day`, and the model wrote "your target safe daily spend rate is -$24/day". Its other answer, "$0/day", was flagged because $0 was not a reference value. The safe daily spend is now clamped at $0 in the prompt, the rule-based text and the scorer (test added). *This fix is covered by unit tests but has not been re-run against the LLM yet: the free-tier daily quota ran out.*
3. **Reasoning slips the scorer cannot see.** One answer advised returning to $100/day "to keep an extra $410 buffer". $410 was a real figure, the projected surplus at $130/day, but at $100/day the buffer would be $740. The check accepts it because the number itself comes from the data.

This is a small, synthetic test set: it shows the pipeline and the scorers work, not that the agent is production-ready. The alert rules are judged by the backtest above.

## Project structure

```
src/
├── mastra/
│   ├── index.ts                         # Mastra instance: agent, workflow, scorers, storage, tracing
│   ├── agents/financial-guardian.ts     # Agent definition and instructions
│   ├── tools/spending-tools.ts          # Agent tools (thin wrappers over lib/spending)
│   ├── workflows/spending-alert-workflow.ts
│   ├── scorers/insight-scorers.ts       # Severity accuracy and text grounding
│   └── lib/
│       ├── spending.ts                  # Spending math, severity rules, rule-based text, Zod schemas
│       ├── forecast.ts                  # Month-end forecast from previous months
│       ├── overrun-model.ts             # Generated: model weights and threshold
│       ├── grounding.ts                 # Checks the figures in LLM text, retry then fallback
│       └── notifications.ts             # Which alerts are new enough to send
├── backtest/                            # Replay of the Berka dataset, original rule kept as baseline
├── data/scenarios.ts                    # Labeled evaluation scenarios
└── scripts/
    ├── daily-check.ts
    ├── run-example.ts
    └── eval.ts
analysis/train_overrun_model.py          # Fits the model on the tuning accounts
test/
└── spending.test.ts                     # node:test unit tests (npm test)
```

## Limitations

- No bank or Open Banking integration: transactions are passed in as input.
- No end-user UI: the agent is used through Mastra Studio or its REST API.
- The forecast repeats the past: it cannot see a one-off expense coming, and its evidence is 1990s bank accounts.
- One budget for the whole month; there are no per-category budgets.
- Text grounding checks that each figure is derived from the data, not that it is attached to the right claim (the $410 example above). Catching that needs an LLM-as-judge scorer, the next planned step.
- The Gemini free tier allows about 20 requests per day and often returns `503 high demand`, so many eval runs fall back to rules. Google may also route a model id to a newer version (`gemini-3.5-flash` requests were served as `gemini-3.6-flash`).
- With Gemini, tool calls are turned off in the workflow's LLM step (`toolChoice: 'none'`), because Gemini rejects tools and structured output in the same request. The step does not need tools anyway: everything is computed before it runs.
