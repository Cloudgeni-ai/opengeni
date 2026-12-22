# Evals

Runs a suite of tasks against an agent in real chats, grades every trial, and
compares versions of the agent side by side. The design (vocabulary,
isolation, statuses, statistics) is in [`docs/evals.md`](../../docs/evals.md).

| Suite | Checks |
|---|---|
| [`pr-reviewer`](suites/pr-reviewer/README.md) | Whether the PR reviewer finds bugs that past pull requests are known to have introduced, without false alarms on clean ones. |

## Setup

1. A workspace used only for evals. The agent must not be able to do harm
   from it: for a read-only task, no connection with write access, or its
   change tools set to Block. Trials run unattended and every approval is
   refused, but a connection that writes without asking would still write.
2. An organization that can run the chosen model with an API key (see
   `scripts/integration-eval/README.md` for how API use is billed). For
   `--max-usd`, use a workspace or organization API key, or sign in as a
   person: the server refuses a chat usage limit from a personal API key.
3. With an API key, Agent learning set to Off in that workspace. Only a
   signed-in person can turn learning off for one chat, so key-run trials
   follow the workspace setting for instructions and Skills.

```sh
export OPENGENI_EVAL_API_URL=https://app.example.com
export OPENGENI_EVAL_API_KEY=...
export OPENGENI_EVAL_WORKSPACE_ID=...
```

`OPENGENI_EVAL_LOGIN_EMAIL` and `OPENGENI_EVAL_LOGIN_PASSWORD` can stand in
for the key. `OPENGENI_EVAL_APP_URL` sets the chat links in the report when
the web app is on another host. `OPENGENI_EVAL_TRIAL_TIMEOUT_MS` (default 45
minutes) is how long one trial may run before its chat is cancelled.

## Running

```sh
bun run eval suites                              # what can run
bun run eval pr-reviewer list                    # a suite's cases
bun run eval pr-reviewer run --out eval-results/baseline --dry-run
bun run eval pr-reviewer run --out eval-results/baseline --trials 3 --max-usd 5 --budget-usd 100
bun run eval pr-reviewer report --out eval-results/baseline
bun run eval pr-reviewer regrade --out eval-results/baseline
```

Flags take `--name value` or `--name=value`. An unknown or repeated flag, or
one missing its value, is refused before anything runs, so a misspelled
usage limit or budget never silently drops.

| Flag | Meaning |
|---|---|
| `--arms` | What runs. See below. Default: the suite's own. |
| `--trials` | Runs of each case per arm. Default 3. |
| `--cases` | `all`, or comma-separated ids or id prefixes. |
| `--model`, `--effort` | Model and reasoning effort for every arm. Default: the arm's or the deployment's. |
| `--max-usd` | Per-trial limit on recorded [API-equivalent model usage](../../docs/session-usage-limits.md), set as the chat's usage limit. It is not a cap on what the trial is charged: margin, sandbox compute, image and video generation and voice are outside it, and a model with no known price adds nothing to it. The run is refused before any chat when the server does not report session usage limits on, since it would not enforce the limit, and stops at the first create the server refuses because the credential may not set one (a personal API key), leaving that attempt to replay on resume. |
| `--budget-usd` | Stops starting trials once the run's chats have cost this much, retried ones included, or while a chat's cost is not yet known. Checked before each chat starts, so running chats can go past it. Cost is what the deployment charged in Opengeni credits. A turn with no recorded price makes the cost unknown and also stops new trials; without prices, run without it. `--max-usd` then still limits each chat's recorded model usage, but not what it is charged. |
| `--concurrency` | Chats at once. Default 2. |
| `--workspace` | Workspace id, instead of `OPENGENI_EVAL_WORKSPACE_ID`. |
| `--cases-dir` | Another directory of case files. |
| `--dry-run` | Lists the trials without starting any. |

The run directory gets `results.jsonl` (one record per attempt),
`transcripts/` (each attempt's answer and tool calls), `attempts.jsonl` (each
chat's create key, so a resume after a crash picks the chat up instead of
starting another), `run.json`, and `summary.md` / `summary.json`. While a
`run`, `regrade` or `report` works on the directory it holds `run.lock` (a SQLite
lock the operating system releases when the process ends), so a second one
on the same `--out` is refused. Running the
same command again skips recorded trials and retries harness errors, so an
interrupted run resumes. `run.json` holds what
the trials ran with: the workspace, model, effort, limits, each arm's
instructions and each case's chat. A resume that would change any of those
for a recorded trial is refused; use a new `--out`. More trials, new arms and
new cases are fine. An `agent:` arm is recorded by id, so editing that agent
between runs is not detected. `regrade` scores the stored transcripts again
with the current grader and cases, and reads the forbidden actions of
every attempt again, retried ones included.

## Arms

An arm is `name=kind:value`; separate arms with commas. The first is the
baseline.

| Kind | Runs with |
|---|---|
| `template:<file.agent.json>` | The instructions in an agent template file. |
| `file:<path>` | The instructions in a text file. |
| `agent:<agent id>` | An agent in the eval workspace, with its own instructions, Skills, tools and model. |

To test a change to instructions, keep the old version beside the new one:

```sh
git show origin/main:packages/core/src/agent-templates/pr-reviewer.agent.json > /tmp/old.agent.json
bun run eval pr-reviewer run --out eval-results/wording \
  --arms old=template:/tmp/old.agent.json,new=template:packages/core/src/agent-templates/pr-reviewer.agent.json
```

A `template` or `file` arm sends only instructions; the Skills it reads are
the deployment's. Test a Skill change with an `agent` arm on a deployment that
has it.

## Adding a suite

A suite is a folder under `suites/` and one line in `suites/index.ts`. It
implements `Suite` from `core/types.ts`:

```ts
export const mySuite: Suite<MyCase, MyEvidence> = {
  id: "my-suite",
  title: "My suite",
  defaultArms: "current=template:packages/core/src/agent-templates/my.agent.json",
  casesDir: join(dirname(fileURLToPath(import.meta.url)), "cases"),
  loadCases,                                     // validate every case file
  describeCase: (c) => c.title,                  // one line for `list`
  setup: (c) => ({ message: prompt(c), resources: [] }),
  grade: (c, transcript) => ({ status: "valid", metrics: { solved: 1 }, notes: [], evidence: null }),
  metrics: [{ key: "solved", label: "Solved", kind: "rate", better: "higher", description: "…" }],
  forbiddenActions: (transcript) => hostingWrites(transcript.tools), // optional
  caseNotes: (c) => [`Expected: ${c.expected}`],                     // optional
  trialResult: (c, grade) => "…",                                    // optional
};
```

What makes a suite trustworthy:

- **Cases with a known answer.** Each case states what a good result is and
  why (`evidence`): a later fix, a reference answer, a fixture.
- **A prompt that does not leak it.** Test that the prompt never contains the
  expected answer or a way to look it up.
- **A grader that is code.** Pure, fast and rerunnable over stored
  transcripts. Return `ungradable` when the answer has no scorable form, not a
  zero: a miss and a broken answer are different results.
- **Metrics that can not apply.** Leave a metric out of a grade when it does
  not fit the case; the report averages only the cases where it applies.
- **The first metric is the one that matters.** Consistency and flips are
  reported on it.
- **Tests** beside the suite, with a small hand-written answer for each
  grading rule, and a check that `setup` passes `CreateSessionRequest`.

## Tests

```sh
bun test ./scripts/evals
bunx tsc -p scripts/evals/tsconfig.json
```

`core/core.test.ts` tests the framework with a tiny in-file suite, and
`core/runner.test.ts` tests resume, budget and cancellation against a fake
API; each suite tests its own parsing and grading.
