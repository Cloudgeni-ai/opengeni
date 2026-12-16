# PR reviewer eval

Checks whether the PR reviewer finds real bugs. Each case is a past pull
request. The agent reviews it again at its exact head commit, in a real chat
created through the public API, and the harness reads the review it leaves.
Every case runs several times, and two versions of the reviewer can run on the
same cases side by side.

## What a case is

One JSON file in `cases/`:

| Field | Meaning |
|---|---|
| `repository` | Clone URL the eval workspace can read. |
| `title`, `description` | As the author wrote them. The agent sees these. |
| `baseSha`, `headSha` | The pull request's merge base and head, as full commit SHAs. |
| `kind` | `bug`: the change introduced a known defect. `clean`: no defect is known. |
| `bugs` | For a bug case: `file`, `startLine`, `endLine` at the head commit, and a one-sentence `summary`. |
| `evidence` | For a bug case: the pull request or commit that fixed it. |
| `lineTolerance` | Lines of slack around a bug's range. Default 10. |

The agent is never told the pull request's number, the fix or the label. Its
chat starts as a shallow checkout of `headSha`, and the prompt tells it to
fetch `baseSha` and review the diff between the two.

## How a trial is graded

The reviewer's instructions fix the shape of its answer: a `###` heading with
the verdict, then a table with one row per Critical and Bug finding and its
file and line. The grader reads that answer. No model judges it.

| Case | Result |
|---|---|
| `bug` | **Caught** when a Critical or Bug row points at the bug's file and lines. A row on the right file but other lines is reported as "same file only" and does not count. |
| `clean` | The number of Critical and Bug findings; each such trial is a false alarm. |

A trial without a gradable review is reported apart and never counted as a
miss: `no_review`, `incomplete_review` (the agent said it could not finish),
`turn_failed` and `timeout`. `harness_error` (an API failure, or an event
history cut short) is not the agent's result at all and is retried on resume.

The match is by file and line, not by meaning. A finding about a different
problem on the same lines counts as caught. `summary.md` prints each matched
finding's title beside the expected defect, so read those before you trust a
number.

## Setup

1. A workspace used only for this eval, where the agent cannot write to the
   repository's hosting service: no GitHub connection with write access, or
   its change tools set to Block. A public repository needs no connection.
   Trials run unattended, so a call that needs approval is refused, but a
   connection that writes without asking would post real comments.
2. An organization that can run the chosen model with an API key (see
   `scripts/integration-eval/README.md` for how API use is billed).

```sh
export OPENGENI_EVAL_API_URL=https://app.example.com
export OPENGENI_EVAL_API_KEY=...
export OPENGENI_EVAL_REVIEW_WORKSPACE_ID=...
```

## Running

```sh
bun run eval:reviewer list
bun run eval:reviewer run --out results/baseline --dry-run
bun run eval:reviewer run --out results/baseline --trials 3 --max-usd 5 --budget-usd 100
bun run eval:reviewer report --out results/baseline
```

| Flag | Meaning |
|---|---|
| `--arms` | What reviews. See below. Default: the PR reviewer template in this checkout. |
| `--trials` | Runs of each case per arm. Default 3. |
| `--cases` | `all`, or comma-separated ids or id prefixes. |
| `--model`, `--effort` | The model and reasoning effort. Default: the deployment's. |
| `--max-usd` | Spend limit of one trial, as the chat's usage limit. |
| `--budget-usd` | Stops starting trials once the recorded cost reaches it. |
| `--concurrency` | Chats at once. Default 2. |
| `--cases-dir` | Another directory of case files. |

`OPENGENI_EVAL_TRIAL_TIMEOUT_MS` (default 45 minutes) is how long one trial may
run before the harness cancels its chat.

Results append to `DIR/results.jsonl`, and each trial's answer is kept in
`DIR/outcomes/`. Running the same command again skips recorded trials, so an
interrupted run resumes. `regrade --out DIR` grades the stored answers again
with the current grader and case files, without new chats.

## Comparing two versions

An arm is `name=kind:value`:

| Kind | Reviews with |
|---|---|
| `template:<file.agent.json>` | The instructions in an agent template file. |
| `file:<path>` | The instructions in a text file. |
| `agent:<agent id>` | An agent in the eval workspace, with its own instructions, Skills, tools and model. |

The first arm is the baseline. To test a change to the reviewer's
instructions, keep the old template beside the new one and run both:

```sh
git show origin/main:packages/core/src/agent-templates/pr-reviewer.agent.json > /tmp/old.agent.json
bun run eval:reviewer run --out results/wording \
  --arms old=template:/tmp/old.agent.json,new=template:packages/core/src/agent-templates/pr-reviewer.agent.json
```

Both arms run on the same cases in the same window, trial by trial, so a slow
day or a provider change affects both. The report gives the difference in bugs
caught as a mean over cases with an interval that resamples cases, and lists
every case whose result changed.

A `template` or `file` arm sends only the instructions. The `code-review` Skill
it reads is the one the deployment ships, so a change to that Skill is tested
with an `agent` arm on a deployment that has it.

## Adding cases

```sh
bun scripts/reviewer-eval/new-case.ts --repo owner/name --pr 123 --kind bug --id short-name
```

This writes the title, description, head and merge base from the signed-in
`gh`. Run `bun run check:public-hygiene` afterwards: a description copied from a
pull request can hold something the repository does not accept in files. For a bug case, fill in `bugs` and `evidence` by hand. A good bug case:

- A later change fixed it and says so, and the faulty lines were written by
  this pull request (check with `git blame` on the fix's parent).
- The bug could be triggered at the pull request's own head. A bug that only
  appeared when later code started calling the function is not this pull
  request's bug.
- A careful reviewer could have found it from the code. A change of mind about
  the product, or a provider behaving differently from its documentation, is
  not a review miss.

A clean case is an older pull request whose added lines still stand unchanged.
That is weak evidence, so treat a "false alarm" as a finding to read, not as a
proven mistake.

## Reading the numbers

The shipped cases are a seed set that proves the harness works end to end.
They are too few to compare versions. Aim for about 15 bug cases and 5 clean
ones first. Even then only a large difference shows (in the order of 25
points); the interval in the report is the guide, and a difference whose
interval includes zero is not a result.

Other limits:

- The repository's history after the head commit is one `git fetch` away, and
  a public pull request can be found on the web. The prompt tells the agent
  not to look; the harness does not prevent it. A private mirror cut at the
  head commit closes this.
- The report lists any trial that tried to post or push (`writeAttempts`).
  Expect none; one that succeeded means the workspace is not set up as above.
- Chat cost comes from the chat's usage events and is missing where the
  deployment does not report it.

## Tests

```sh
bun test ./scripts/reviewer-eval/reviewer-eval.test.ts
```
