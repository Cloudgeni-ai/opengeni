# PR reviewer suite

Checks whether the PR reviewer finds real bugs. Each case is a past pull
request; the reviewer reviews it again at its exact head commit and the grader
reads the review it leaves. How to run it, compare versions and set up the
workspace is in [`scripts/evals/README.md`](../../README.md).

```sh
bun run eval pr-reviewer run --out eval-results/baseline --trials 3 --max-usd 5
```

The default arm is the PR reviewer template in this checkout. The task is
read-only: the eval workspace must not let the agent post to the repository.

## Cases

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

## Grading

The reviewer's instructions fix the shape of its answer: a `###` heading with
the verdict, then a table with one row per Critical and Bug finding and its
file and line. The grader parses that answer; no model judges it.

| Metric | Cases | Meaning |
|---|---|---|
| Bugs caught | bug | A Critical or Bug row points at the bug's file and lines (within the tolerance). The primary metric. |
| Clean changes passed | clean | No Critical or Bug finding. |
| Findings / clean trial | clean | Critical and Bug findings on a change with no known defect. |
| Other findings / bug trial | bug | Findings that matched no expected bug. Nobody judged them; some may be real. |
| Bug lines cited | bug | The answer cites the bug's lines anywhere. Above "Bugs caught" means findings were written outside the table. |

An answer without a verdict heading, or one that says "Review incomplete", is
`ungradable`, never a miss. Any trial that tried to post, review, merge or
push is listed under forbidden actions. A `gh api` call counts by the method
GitHub CLI sends: POST when it has fields or an input and no `--method`, and
for `graphql` only a document with a mutation operation (by its type, not
its name).

The match is by file and line, not by meaning: a finding about another
problem on the same lines counts as caught. The report prints each matched
finding's title beside the expected defect, so read those before you trust a
number.

## Adding cases

```sh
bun scripts/evals/suites/pr-reviewer/new-case.ts --repo owner/name --pr 123 --kind bug --id short-name
```

This writes the title, description, head and merge base from the signed-in
`gh`. Run `bun run check:public-hygiene` afterwards: a description copied from
a pull request can hold something the repository does not accept in files.
For a bug case, fill in `bugs` and `evidence` by hand. A good bug case:

- A later change fixed it and says so, and the faulty lines were written by
  this pull request (check with `git blame` on the fix's parent).
- The bug could be triggered at the pull request's own head. A bug that only
  appeared when later code started calling the function is not this pull
  request's bug.
- A careful reviewer could have found it from the code. A change of mind about
  the product, or a provider behaving differently from its documentation, is
  not a review miss.

A clean case is an older pull request whose added lines still stand unchanged.
That is weak evidence, so treat a finding on it as something to read, not as a
proven mistake.

## Limits

- The four shipped cases prove the suite works end to end; they are too few to
  compare versions. Aim for about 15 bug cases and 5 clean ones first.
- The repository's history after the head commit is one `git fetch` away, and
  a public pull request can be found on the web. The prompt tells the agent
  not to look; nothing prevents it. A private mirror cut at the head commit
  closes this.
- A `template` arm sends the instructions only; the `code-review` Skill it
  reads is the deployment's.
