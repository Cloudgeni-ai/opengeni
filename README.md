# Scripts for the parked code quality work

These scripts built and checked the branches below. They are not part of the product and must not be merged.

They expect this folder at `/work/oq`; another place works if you replace `/work/oq` and `/tmp/oq-shm` in all files first. Run `bun install` in `tools/`. Worktrees of the repository go beside `tools/` and `tmp/`, each with `bun install --frozen-lockfile`; `run-tests.ts` needs one called `base`.

## One home per helper

- `tools/dedupe-next/build-helpers.sh <root> <branch> <base>` rebuilds the whole branch from any commit of main. It takes about 12 minutes and ends with `BUILT`. Tried from a fresh copy of this folder on main `874944bd06` on 24 December. `plan.txt` and `plan2.txt` say which copies move where.
- `tools/dedupe-next/same.ts` and `output.ts` compare each old copy with its shared replacement, by reading and by running it. `output.ts` writes into both roots, so reset them afterwards. `canonicalJsonText` is a false match.
- `tools/leave-out.py` is what this pull request used and a rebuild on a quiet main doesn't need. It puts back the ten files in `tmp/ten` that other pull requests changed at the same time. The branch `helpers-rest` changes them after all.
- `tools/land-in-order.sh <main> <branch> <PR numbers>` lands queued pull requests on a copy of main, one squash commit each, and says whether the branch still merges.
- `tools/dup-groups.ts` lists functions with the same body.

## The guard

- `tools/guard-rebase.sh <new branch> <helpers ref> <old guard> <old helpers>` moves the guard to a newer main and rebuilds its baseline.
- `tools/scc.ts <root>` lists import circles.

## Checks

- `tools/run-tests.ts <root> <list> <concurrency> <out.json>` runs a list of test files one process each. `tmp/allist` has the files nearest to the agent loop, `tmp/ik3.list` those nearest to the interrupted reply.
- `tools/check-all.sh <root> <parallel>` type-checks every package.
- `tools/ttcmp.sh <candidate> <baseline> <out>` plays the scripted chats on two trees and compares them. `ttshow.ts` and `ttrows.ts` print one chat.
- `tmp/mutin.ts <file> '<exact>' '<replacement>' <tests>` plants one mistake and says whether a test catches it.
- `tmp/abc` measures which tables and functions the services need at run time (migration `runtime_access_contract`).
- `review-9621/` holds the independent review's comparison of old and new helpers, public names and import circles. Its README says how to run it.
