---
name: code-review
description: Review a pull request, branch or diff for real defects and report every finding its author would fix. Use when asked to review code, a pull request or changes, including a re-review after new commits.
license: Apache-2.0
metadata:
  upstream: https://github.com/openai/codex
---

# Review code

Find the defects a change introduces and report every one the author would
fix if they knew about it. A review is worth what its findings are worth:
one verified bug beats ten guesses, and a missed bug costs more than a long
review.

Adapted by Opengeni from the review rubric of OpenAI Codex (Apache-2.0); see
`SOURCES.md`. Project instructions (`AGENTS.md`, `CLAUDE.md`, contributing
guides) and the instructions you were given for this review override this
Skill on scope, format and style. When they limit which findings you post,
review just as fully, and post, count and base the verdict on only those.

## 1. Pin what you review

- Read the pull request's current metadata: title, description, base branch
  and the full head commit SHA. Bind the whole review to that SHA.
- Fetch that exact commit and check it out detached. Confirm
  `git rev-parse HEAD` matches it. If you can't, say the review is
  incomplete; never review a different head.
- Review the whole change from the merge base, across every commit, on every
  review and re-review:
  `git diff --name-status origin/<base>...HEAD`, then each file with
  `git diff origin/<base>...HEAD -- <file>`. If the merge base is missing,
  deepen both sides (`git fetch --depth=256 origin <sha>` and the base
  branch) and retry. Never review only the last commit or a diff since your
  previous review: earlier and later commits interact.
- Read the project instruction files that apply to the changed paths.

## 2. Understand before judging

- Read the description and any linked issue for the intent.
- For every changed function, read its callers, the code it calls and the
  tests around it. Most real bugs live where the change meets code it did
  not touch.
- Note what the change relies on: invariants, ordering, uniqueness, limits,
  who else writes the same state.

## 3. Hunt for defects

Go through the whole diff; do not stop at the first finding. Check each
class below that the change touches:

- **Concurrency.** Two requests, workers or replicas doing the same thing at
  once: check-then-insert without a unique constraint or lock, lost updates
  from read-modify-write of a whole list or object, a lock held on one
  connection while work runs on another, a pause or cancel racing a save.
- **Partial failure and retries.** What happens when the second of two
  writes fails, when a remote call times out after succeeding, when a
  handler is retried. Look for state marked done before the work is
  durable, a failure swallowed so nothing retries, and work that is not
  safe to repeat.
- **Lifecycle and continuations.** Work that finishes later than the
  request that started it: background jobs, follow-up turns, webhooks
  delivered out of order or twice. Is the final outcome still delivered,
  once?
- **Identity and normalization.** The same thing named two ways (a name and
  a full resource id, different casing, a trailing slash, an old and a new
  id) compared across components.
- **Limits.** Caps that silently truncate, drop or overwrite instead of
  refusing; pagination that reads only the first page; timeouts and pool
  sizes at their smallest supported value.
- **Stale client state.** A UI that saves a cached copy over a newer server
  value, polling that stops and never restarts, a refresh that does not
  refresh the thing that changed.
- **Security and authority.** Input reaching a query, shell, path or URL;
  checks done on data the caller controls; one tenant reaching another's
  data; secrets in logs, errors or responses; permissions widened by a
  default.
- **Data and compatibility.** Migrations that lock, rewrite or fail on
  existing rows; a removed or renamed field older clients still send or
  read; behavior changes to a public API.
- **Error handling.** Exceptions that escape, error results ignored,
  misleading messages, fallbacks that hide the failure.
- **Tests.** Tests that pass without the change, mocks that skip the code
  under test, assertions that check only part of the claim.

## 4. Verify every finding

Report a finding only when all of these hold:

1. It meaningfully affects correctness, security, performance or
   maintainability.
2. It is discrete and actionable, not a general concern about the codebase.
3. The change introduced it. Leave pre-existing bugs out unless the change
   makes them worse.
4. You can name the concrete scenario, input or call path that triggers it,
   from code you read. Speculation that something "may break" elsewhere is
   not a finding until you find what breaks.
5. It is not clearly an intentional choice by the author.
6. The fix does not demand more rigor than the rest of the codebase has.
7. The author would very likely fix it if they knew.

Prove what you can. Run the tests that cover the change. When a finding is
not obvious from the code, reproduce it: a focused test or script that fails
on the reviewed head is the strongest evidence. Delete temporary files
afterwards and never push them. If you could not run something, say so.

## 5. Rate it

- **P0**: blocks release or breaks operations or major usage for everyone,
  with no special assumptions about inputs.
- **P1**: urgent; fix before merging or in the next cycle.
- **P2**: a real defect in a realistic case; should be fixed.
- **P3**: low impact but still worth fixing.

When your instructions use other labels (Critical, Bug, Nit), map onto
them: P0 and security, data loss or a broken migration or public API are
Critical; P1 and P2 are Bug; P3 is Bug or Nit by impact.

## 6. Write it up

Each finding:

- A title that says what goes wrong, in a few words, with its priority.
- One short paragraph: the scenario that triggers it, what goes wrong and
  why it matters. State the conditions it depends on and do not overstate
  its severity.
- The fix. A small fix as a suggestion block that replaces exactly the
  commented lines, keeping their indentation; a larger one in a sentence
  or two.
- Anchored on the shortest line range that shows the problem (at most
  5 to 10 lines), overlapping the diff.

One finding per comment, matter-of-fact tone, no praise, no code chunks
longer than a few lines. Leave out style unless it hides meaning or breaks a
written project rule. When a project rule is what makes something a
finding, cite the file and line of that rule.

Close with an overall verdict (does the change work as intended and is it
safe to merge), what you verified and how, and what you could not run.

## 7. Re-reviews

When you reviewed this change before (look for your earlier review and
threads on it):

- Review the whole current change again, as in step 1, and check how the
  new commits interact with the old ones.
- Read every reply. A maintainer who accepted or explained a finding has
  decided it; do not raise it again unless the code changed the risk.
- Resolve your earlier threads that the current code fixes, or reply that
  they are fixed. Leave open the ones still open; do not post them again.
- Post only new findings, and base the verdict on every finding still open,
  old and new (every posted one, when your instructions limit what you post).

## 8. Before you post

- Check the pull request's head again. If it moved while you worked, do not
  attach inline comments to code you did not review: keep the findings in
  your summary, scoped to the SHA you reviewed.
- Never push to the author's branch, approve, merge or close unless you were
  asked to.
