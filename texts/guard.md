Adds one guard, `bun run check:code-structure`, that keeps the clean-up of the last days from wearing off. It takes a few seconds and runs with the generated-file checks on every pull request.

A separate commit removes nine names the guard found that nothing mentions, tests and docs included: six in the worker app, and `SITE_PRIVATE_OWNER_MESSAGE` (core), `serializeCodexPlanEntitlementExclusion` (db) and `GIT_COMMAND_WRAPPER_SCRIPT` (runtime), which the changeset names. It also puts back a test that #9338 removed with the code around it: that a refused model is offered again after a day, on the allocation side and in the account view. The pinned hashes of two workflow files change only because unused workflow-ID functions left them; no workflow code changes, so there was nothing to port. Otherwise no product code changes.

**What it refuses**

| Finding | What it asks for |
|---|---|
| A hand-written source file over 2,000 lines | Split it by responsibility |
| Modules that import each other in a circle (type-only and dynamic imports don't count) | Move what both need into a third module |
| The same function in two files | Keep one copy and import it |
| A function with the name of a shared helper in `@opengeni/contracts/values` | Import that one; the message says where it is |
| An exported value that nothing else mentions | Delete it, or drop `export` |

Names that published packages export are exempt from the last rule, because they can have users outside this repository, and so are names marked `@deprecated`, which are kept on purpose. The guide also names two kinds that look unused and are not: a name the docs offer to hosts or operators, and a declaration whose only job is to make the type check fail.

**What is still allowed**
`scripts/code-structure-baseline.json` lists it: no long files, no import circles, 105 duplicated functions, 29 local functions with a shared helper's name, and 2,946 exported names in 1,490 files that only their own file uses. A new finding fails, and so does an entry the code no longer needs, so the list only shrinks. `--update` removes entries and never adds or raises one. When two pull requests both shrank the list, the merge batcher runs that command to settle the conflict.

**What it does not notice**
A copy whose local variables have other names. Comparing names away takes about 30 seconds instead of a few, and gives findings that are harder to understand, so that stays a check to run by hand.

**Docs**
`docs/code-structure.md` describes where code goes, one home for each kind of helper and what to do about each finding. `AGENTS.md` gets one line that points there.

**Checks**
Tests cover every rule both ways, the shrinking baseline and the refusal to add entries. They also run the guard on the repository itself.

**Risk**
Someone who adds a second copy of a function or a long file now gets a red check they didn't get before. The message says what to do.
