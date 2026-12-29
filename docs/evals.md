# Evals

How Opengeni measures whether an agent does its job, and whether a change made
it better or worse. This doc owns the framework's design: its vocabulary, how
a run flows, what it guarantees and what it leaves open.
[`scripts/evals/README.md`](../scripts/evals/README.md) owns how to run it and
how to add a suite. Each suite's README owns its cases and its grader.

## What it is for

An eval answers one of three questions:

1. **Does this agent do its job?** A suite of real tasks, run several times,
   with a score per task.
2. **Did a change help?** The same tasks run with the old and the new version
   side by side, and the report gives the difference per task with an
   interval.
3. **Can a team check its own agents the same way?** Everything a trial does
   goes through the public API with an API key, so the same runner works
   against any deployment and any agent, not only Opengeni's own.

A change is anything that can alter behaviour: an agent's instructions, a
Skill, the tool set, the model, the reasoning effort, or the runtime itself.

## Vocabulary

| Term | Meaning |
|---|---|
| **Suite** | One use case under evaluation, such as "PR reviewer". It supplies cases, the chat each case starts, a grader and its metrics. |
| **Case** | One task, fixed and reproducible: a past pull request at its exact head, a question with a known answer. |
| **Arm** | One way of running the agent: an agent in the workspace, or a set of instructions. A run compares arms; the first is the baseline. |
| **Trial** | One chat: one case, one arm, one repetition. Agents are not deterministic, so each case runs several times. |
| **Transcript** | What a trial's chat left behind: the final answer, every tool call with arguments and output, and how each turn ended. |
| **Grader** | Code that turns a transcript into a grade. It reads the transcript only; it never calls a model or the network. |
| **Metric** | One number per trial, such as "bug caught" (0 or 1) or "findings on a clean change" (a count). A metric can not apply to a case; then it has no value there. |
| **Run** | A directory of trials and their grades for one suite, resumable, with a report. |

## Shape

```mermaid
flowchart LR
  subgraph Suite["Suite (one use case)"]
    Cases[(cases/*.json)]
    Setup[setup: first message + resources]
    Grader[grade: transcript → metrics]
    Metrics[metric list]
  end

  subgraph Framework["Framework (scripts/evals/core)"]
    Plan[plan: case × arm × trial]
    Chat[drive chat]
    Gate[status gate]
    Store[(results.jsonl + transcripts/)]
    Report[report: per-case means, intervals, paired diffs]
  end

  API[(Opengeni public API)]

  Cases --> Plan
  Arms[--arms] --> Plan
  Plan --> Setup --> Chat
  Chat <--> API
  Chat --> Gate --> Grader --> Store
  Store --> Report
  Metrics --> Report
```

The split is the point of the design. A suite knows what a good answer is and
nothing about chats, storage or statistics. The framework knows how to run,
store and compare trials and nothing about pull requests or any other domain.
A new use case is a new suite; it gets resumable runs, cost limits, arm
comparison and the report without writing any of them.

### Code layout

| Path | Owns |
|---|---|
| `scripts/evals/run.ts` | The `bun run eval <suite> <command>` CLI. |
| `scripts/evals/core/types.ts` | The contract between a suite and the framework (`Suite`, `Grade`, `MetricSpec`, `Transcript`, `TrialRecord`). |
| `scripts/evals/core/session.ts` | One trial as one chat: the session-create body, watching the chat, reading the transcript. |
| `scripts/evals/core/grading.ts` | The status gate every grade passes through, and reusable checks such as `hostingWrites`. |
| `scripts/evals/core/runner.ts` | Planning, concurrency, budgets, storage, resume and regrade. |
| `scripts/evals/core/report.ts`, `stats.ts` | Per-arm results, paired comparisons and the markdown report. |
| `scripts/evals/suites/<id>/` | One suite: its cases, prompt, grader and README. Registered in `suites/index.ts`. |

The chat client and event parsing are shared with the integration eval
(`scripts/integration-eval/api.ts`, `receipts.ts`).

## How a run flows

1. **Plan.** Every selected case runs on every arm, `--trials` times. Jobs are
   ordered trial by trial, with all arms of a case next to each other, so a
   slow hour or a provider incident hits every arm alike.
2. **Start the chat.** The framework creates a session with the suite's first
   message and resources, plus the arm (`agentId` or `instructions`) and the
   isolation settings below. `--max-usd` becomes the chat's own
   `usageLimitMicros`: a per-trial limit on recorded model usage, not on
   what the trial is charged (see [session usage limits](session-usage-limits.md)).
3. **Watch it.** The framework polls the session's events. It refuses every
   approval and skips every human-input question, so a trial never waits for
   a person, and it cancels the chat at the trial deadline. The answer is
   final once no turn is running or queued and the agent holds no
   `wait_for_input`: a background command's result wakes the chat only
   while such a wait is held. The deadline
   aborts any poll still in flight and its retry waits, so a slow request
   never holds the cancel back.
4. **Read the transcript** from the events and store it under `transcripts/`,
   one file per attempt.
5. **Gate, then grade.** The framework decides the statuses a suite cannot
   see (below); only then does the suite's grader score the answer. The
   suite's `forbiddenActions` check runs on the same transcript.
6. **Record.** One line per attempt is appended to `results.jsonl`, with
   what the chat cost: the `usage.creditsMicros` of each turn's latest
   terminal event. A turn whose charge has no recorded price (`null`, or no
   `usage`) is counted separately as unpriced, never as zero. The report's
   cost per trial uses only settled chats with every turn priced, and an
   arm's cost difference from the baseline is taken over repetitions (same
   case, same trial number) with such a cost in both arms only, averaged
   per case and then over cases, with the number of cases that had one.
7. **Report.** `summary.md` and `summary.json` are rebuilt from the records.

A run can stop at any point. The same command resumes it: recorded trials are
skipped and harness errors run again. One run, regrade or report works on a
run directory at a time: `run.lock` is a SQLite write lock the operating system
releases when the process ends, so a crashed run never leaves a stale lock.
An attempt replayed after a crash whose transcript was already saved is
settled, not watched again, so it keeps how it ended. Transcripts, `run.json`
and the summaries are written to a temporary file and renamed, so a crash
never leaves half of one; the two summaries are both rendered and staged
before either is replaced, so a failed render or write keeps the previous
pair, and the next run, regrade or report rewrites both. A transcript that
cannot be read is kept as evidence only, never scored. If a worker fails,
the others take no more trials and finish the one they have before the run
ends and releases its lock. A journal line cut short (a full
disk, a crash) is not an entry: readers skip it, and the next run or regrade
moves it to `<journal>.partial` before it appends. An attempt line is written
before its create is sent, so a cut one means the create never went out; an
attempt whose result line was cut is open again and replayed with its key.

- `run.json` records what the trials ran with (workspace, model, effort,
  limits, each arm and a hash of each case's chat). A resume that would
  change one of those for a recorded trial is refused, so one run never
  mixes two configurations.
- Each attempt's create key goes to `attempts.jsonl` before its chat is
  created. If the runner stops before recording the result, or the create's
  answer is lost, the resume sends the same create first, which returns that
  chat instead of starting another. Only a first send the server refused
  outright (a 4xx other than 408 and 429) gets a new key, and only when the
  client's own retry did not follow a send with an unknown outcome (a
  network error or 5xx): that refusal can come before the server looks the
  key up, so the attempt stays unsettled and is replayed. A refused replay
  proves nothing, because the server can refuse it before looking the key
  up (a key without access, a resume that signs in where the run used a
  key): the run stops with that attempt still open and the server's
  reason, to be resumed with the credential and settings the run started
  with, or left behind with a new `--out`.
- An attempt is `settled` once its chat has stopped, with no background
  command left running or stopping (otherwise it is cancelled), and its
  whole history was read afterwards: a turn's charge is published on its
  terminal event, which can come after a cancel is accepted. A chat that does not stop
  within a few polls, a history that cannot be read in full, a deleted chat
  and a create whose answer was lost all leave the attempt unsettled; an
  unread charge is never counted as zero. The worker that ran a trial whose
  chat did not settle keeps its slot and tries again for a while, so a new
  chat never runs beside one still working or stopping its commands, budget
  or not; if the chat still does not settle, the run stops there. A create
  whose answer was lost stops the run too, since it may have started a
  chat. Resume settles every such chat before starting anything, and starts
  nothing while one cannot be settled, nor while an earlier create whose
  answer was lost lies outside the current `--cases` or `--arms`: the stop
  names those trials, to be selected so their keys are replayed. A chat the server no longer shows
  holds the run as well, since the server answers the same for a deleted
  chat and one the credential may not see: resume with a credential that
  can see it, or use a new `--out`. A harness error whose chat still cannot
  be settled is not retried that time. A trial that failed while being watched
  still keeps the history read when its chat was settled, now or on resume,
  as an evidence-only transcript: its forbidden actions are reported, and no
  regrade ever scores it. Every attempt's transcript is rewritten from that
  settled history, so a tool call made after the last poll before a deadline
  cancel is reported too, and the transcript keeps how the trial ended.
- The budget counts every chat the run started, retried ones included.
  Under a budget no new chat starts while any attempt is unsettled,
  including open attempts outside the current `--cases` or `--arms`,
  because their cost is unknown; a run left with a chat that can never be
  settled (one that was deleted) needs a new `--out`. A chat with an
  unpriced turn also stops new chats under a budget, replays of journaled
  creates included, because its cost
  cannot be known; on a deployment that does not price turns, run without
  `--budget-usd`. `--max-usd` then still limits each chat's recorded model
  usage, but not what the chat is charged. The budget is checked
  before each chat starts, so chats already running can take a run past it.
- `--max-usd` becomes each chat's usage limit, which the server enforces.
  It limits recorded API-equivalent model usage, before margin
  ([session usage limits](session-usage-limits.md)), not the trial's
  charge: sandbox compute, image and video generation and voice are not
  counted, and a model with no known price adds nothing.
  The run is refused before any chat on a server that does not report
  session usage limits on. Only a signed-in person or a workspace or
  organization API key may set a usage limit, so capped creates wait until
  the first one is accepted before the workers run together; a waiting
  create checks the budget only after its wait, so it sees an earlier
  create whose answer was lost. When the server refuses the credential (a
  personal API key), the run stops at that one create and records nothing
  for it: the server refused it before looking the key up, so the attempt
  stays open and a resume with an allowed credential replays the same key.
  Creates that never went out leave no attempt behind. The server checks
  the limit before it admits each new model request, so requests already
  admitted still finish and can take a chat past it, with no fixed bound
  ([session usage limits](session-usage-limits.md)); a chat it stopped
  before a gradable answer ends `usage_limit`.

`regrade` scores each record's own stored transcript again with the current
grader, without new chats, so a grader fix never needs a rerun. The first arm
in `run.json` stays the baseline even while it has no results. Scores use
each trial's newest attempt; forbidden actions are reported from every
attempt, so a retry never hides what an earlier attempt tried.

## Isolation

A trial must measure the agent, not what earlier trials taught it. Every chat
is created with:

| Setting | Why |
|---|---|
| `unattended: true` | Nobody answers. The agent decides alone, as it would on a schedule. |
| `agentAccess: "session"` | The agent sees only its own chat, not earlier trials. |
| `memoryScope: "off"` | The chat has no Knowledge tools, so trials neither read nor save Knowledge. |
| `agentLearning` all `off` | Trials cannot change the workspace's instructions or Skills. Only a signed-in person may set this; with an API key the harness leaves it out, so the eval workspace's own Agent learning setting must be Off. |
| Approvals refused | A trial cannot perform a gated action. |

The eval workspace itself must hold nothing the agent can use to cheat or to
cause harm: a suite whose task is read-only needs a workspace where the agent
has no write access to outside systems. The framework reports what the agent
tried (`forbiddenActions`) but cannot prevent a write a connection allows
without approval.

## Grades and statuses

Every trial ends with one status:

| Status | Meaning | Counted |
|---|---|---|
| `valid` | The grader scored it. | Yes |
| `ungradable` | The agent answered, but not in a form the grader can score. | As a trial, without a score |
| `turn_failed` | The chat's last turn failed or was cancelled. | As a trial, without a score |
| `timeout` | Still working at the deadline; the chat was cancelled. | As a trial, without a score |
| `usage_limit` | Stopped at its `--max-usd` usage limit before a gradable answer. | As a trial, without a score |
| `harness_error` | The API failed or the event history was incomplete. | No; retried on resume |

Only the last is the harness's fault. The others are the agent's result
and the report lists them per arm, so an arm that scores well because it fails
on hard cases does not hide it.

A grade carries one value per metric, notes a person reads to check it, and
suite-specific evidence for the report (the PR reviewer suite keeps which
finding matched which bug). Graders are code: deterministic, free, and
rerunnable. Where a judgment needs meaning rather than structure, the report
prints the evidence beside the expected answer for a person to check.

## Statistics

The case is the unit, not the trial: three trials of one case are not three
independent results.

- A case's value for a metric is the mean over its valid trials.
- An arm's value is the mean over cases, with a 95% bootstrap interval that
  resamples cases.
- A rate metric also reports consistency among valid trials: cases that
  scored in every valid trial (pass^k over valid trials) and in at least one
  (pass@k). A timeout or failed turn is not a valid trial, so it does not
  break "every valid trial"; read those columns with the unscored-trial
  counts beside them.
- A comparison pairs arms case by case: the mean of (arm − baseline) over
  cases both arms scored, with its own interval, and the cases whose primary
  metric changed.

The bootstrap is seeded, so the same records always give the same report. A
difference whose interval includes zero is not a result. With 20 cases, only
differences around 25 points on a rate show; precision comes from more cases
before more trials.

## Relation to the other evals

The repository has older harnesses that predate this framework. They stay
where they are; each could become a suite when it next needs work.

| Harness | Runs through | Fits the framework |
|---|---|---|
| `scripts/integration-eval` | Public API, real chats | Yes: its rows are cases, its checks a grader. It approves writes on purpose, by its own rules (`approval-policy.ts`); this framework has no per-suite approval policy yet. |
| `scripts/agent-behavior-eval` | In-process API and worker with a throwaway stack | Partly: its scenarios and checks fit; it runs its own stack instead of a deployment and uses a model judge. |
| `scripts/tool-discovery-eval` | Offline replay of tool search, no chat | No: it evaluates one component, not an agent. |
| `scripts/web-search-eval.ts` | Direct model calls | No: it compares search tools, not agents. |

## What is not built yet

In the order they are likely to be needed:

- **Per-suite approval policy.** Today every approval is refused. A suite that
  checks writes needs to approve its own fixtures' writes and nothing else.
  The integration eval's `approval-policy.ts` does that by exact tool,
  arguments and test target; reuse it.
- **Model graders.** A grader that asks a model whether a finding names the
  expected defect, for suites where location is not enough. It must be
  versioned, its calls recorded with the grade, and reports across grader
  versions never compared.
- **Cases from production.** Outcomes of real work (a pull request's later
  fix, a reverted change, a person's correction) as new cases, so the suites
  grow from what went wrong.
- **A gate.** A command that fails when a new arm is worse than the baseline
  beyond its interval, for prompt and Skill changes before they ship. Evals
  stay out of ordinary CI: they cost money and take minutes per trial.
- **Evals as a product feature.** Suites and runs stored in a workspace and
  started from the API, so a team evaluates its own agents without this
  repository. The runner already uses only the public API, so this is a move
  of storage and UI, not a new engine.

## Rules

- A grader reads the transcript only. It never starts a chat, calls a model
  (until model graders are versioned) or reads the network.
- A case never tells the agent its expected answer, or how to find it.
- `harness_error` never counts against an arm; every other unscored status
  does show in the report.
- Eval chats never write to Knowledge, instructions or Skills. Do not turn
  isolation off to make a suite pass.
- Cases are public-repository content: no customer data, no internal tracker
  ids, no people's names beyond what the source already published. Run
  `bun run check:public-hygiene` after adding cases.
