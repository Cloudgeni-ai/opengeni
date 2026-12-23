# Agent / automation notes (Opengeni)

This repository is a clean TypeScript/Bun stack. The public API is session-based.

This file holds what applies to every change, and the index of the rules for each area. **Before you change an area, read its file in [`docs/rules/`](docs/rules).** Each one is short.

## Start here

- [`docs/architecture.md`](docs/architecture.md) is the map of the whole system: what Opengeni is, its invariants, the workspace layout, who owns what, and, in section 13, which file is canonical for each change. Read it before you enter an area you don't know.
- [`docs/README.md`](docs/README.md) says which document owns each topic.
- [`docs/local-development.md`](docs/local-development.md) explains how to run and develop the stack.

## Rules for each area

| When you change | Read |
| --- | --- |
| The session workflow, an agent turn, wakes, recovery, Pause, Steer or Cancel | [`run-lifecycle.md`](docs/rules/run-lifecycle.md) |
| Prompts, tool descriptions, model-visible history or compaction | [`model-requests.md`](docs/rules/model-requests.md) |
| Goals, waits, agent messages, child results or schedules | [`goals-and-machine-input.md`](docs/rules/goals-and-machine-input.md) |
| What is stored for a session, events or live delivery | [`session-data.md`](docs/rules/session-data.md) |
| Tools, the tool gateway, MCP servers or Codemode | [`tools-and-mcp.md`](docs/rules/tools-and-mcp.md) |
| Model choice, providers, subscriptions or their capacity | [`model-providers.md`](docs/rules/model-providers.md) |
| Knowledge, instructions, Skills or Agent learning | [`knowledge-and-instructions.md`](docs/rules/knowledge-and-instructions.md) |
| Anything that could hide or rewrite content, or that handles secrets | [`content-and-secrets.md`](docs/rules/content-and-secrets.md) |
| Sandboxes, their images, leases, files or commands | [`sandboxes.md`](docs/rules/sandboxes.md) |
| Connected Machines, the machine agent or attached browsers | [`connected-machines.md`](docs/rules/connected-machines.md) |
| Organizations, workspaces, session visibility or what an agent may reach | [`organizations-and-access.md`](docs/rules/organizations-and-access.md) |
| Connections, Slack, Plugins or workspace integrations | [`connections-and-slack.md`](docs/rules/connections-and-slack.md) |
| Realtime voice | [`voice.md`](docs/rules/voice.md) |
| Sites, artifacts or published files | [`sites-and-artifacts.md`](docs/rules/sites-and-artifacts.md) |
| Plans, credits or usage allowances | [`billing.md`](docs/rules/billing.md) |
| A `/v1` route, a session event, or an SDK or React export | [`public-api.md`](docs/rules/public-api.md) |
| The database schema | [`migrations.md`](docs/rules/migrations.md) |
| Tests or test fixtures | [`testing.md`](docs/rules/testing.md) |
| Helm, Terraform, cloud deployment or email delivery | [`deployment.md`](docs/rules/deployment.md) |
| A PR's way to `main`, a hotfix or a release | [`delivery.md`](docs/rules/delivery.md) |

## Run it

"Start the dev server", "spin it up" and "run the full stack" all mean:

```bash
bun run dev
```

It checks the prerequisites, installs dependencies, starts the infrastructure, migrates the database and starts the API, the workers and the web app. Each worktree gets its own project and free ports. The first start can take several minutes: wait for the readiness message, then check the rendered app, and run a real agent task when a model is connected. `bun run dev:check` only checks prerequisites, `bun run dev:down` stops this worktree's stack, and `bun run dev:clean` also deletes its data. Manual start, ports and options: [`docs/rules/local-stack.md`](docs/rules/local-stack.md).

## Check it

```bash
bun run typecheck
bun run test:unit
```

These need no Temporal, NATS, Postgres, sandbox or model credentials. For one file, run `bun test ./path/to/file.test.ts`. `bun run test:unit` stops at the first failing file; `bun run test:unit:all` runs them all. More: [`docs/rules/testing.md`](docs/rules/testing.md).

## Rules for every change

- Public clients talk only to the API.
- Domain/access/billing helpers now live in `@opengeni/core` under `packages/core/src`; `apps/api` routes are HTTP adapters over them.
- **Database code lives in the module that owns it**, `packages/db/src/<domain>/<module>.ts`. `packages/db/src/index.ts` and each folder's `index.ts` only export; export a function there only when another package needs it. Import siblings directly, without cycles.
- **Look for a helper before you write one,** and split a file by responsibility before it reaches 2,000 lines. `bun run check:code-structure` refuses copies, long files and import cycles. See [`docs/code-structure.md`](docs/code-structure.md).
- **Never break the public API.** Routes, shapes, event types, documented behaviour and SDK or React exports that customers can reach only grow; a major release doesn't permit a break. See [`docs/rules/public-api.md`](docs/rules/public-api.md) and [`api-compatibility-policy.md`](docs/design/api-compatibility-policy.md).
- Postgres is the durable event store and replay source.
- Temporal is orchestration only. Token streams do not go through workflow history.
- OpenAI Agents SDK execution happens inside non-retryable worker activities.
- Agent activities are side-effectful. Do not add automatic Temporal retries around full agent turns unless each model/tool/sandbox boundary has been made idempotent.
- **No default run-length limits, by design.** Agents legitimately work for days. Never add or lower a cap on model calls, continuations or activity time to be safe; fix the pathology instead. See [`docs/rules/run-lifecycle.md`](docs/rules/run-lifecycle.md#no-default-run-limits).
- **Agent-visible content is never rewritten to hide secrets,** and nothing guesses whether text is secret. See [`docs/rules/content-and-secrets.md`](docs/rules/content-and-secrets.md).
- **Model-facing text is paid on every call.** Add it only where a capability makes it relevant, say each rule once, and record the size change. See [`docs/rules/model-requests.md`](docs/rules/model-requests.md#prompts-and-tool-descriptions).
- **Every SQL migration declares its deployment mode on line 1,** takes its fences before table locks, and never changes after it ships. See [`docs/rules/migrations.md`](docs/rules/migrations.md).

### Model request changes

Preserve the prompt-cache prefix: each successive request must repeat the previous request byte for byte and only append; never change text an earlier request already sent.
Omitting, trimming or re-rendering history an earlier request sent is allowed only where the cache is already lost: at compaction, or after an idle gap longer than the provider's cache lifetime.
Cover model request changes in `apps/worker/test/prompt-prefix-invariant.test.ts`.
Its transitions run on a history with screenshots (some already omitted after an idle gap), large text tool output and model reasoning; when a change handles another kind of history item, add that item to the fixture's history.
In the PR description, state what the model sees differently and what that means for the prompt cache.

## Getting a change into `main`

The merge batcher is the only normal path: mark the PR ready with `gh pr merge --auto --squash` or the `queue-ready` label. Never merge to `main` directly, use `--admin` or push `main`, and don't rebase a PR merely because `main` moved. Never weaken a check to make it pass: skipped tests, reduced coverage and raised budgets are stated in the PR and labelled `test-policy-change`. See [`docs/rules/delivery.md`](docs/rules/delivery.md).

## Keep notes and docs true

A stale map or rule is a bug, so update it in the change that makes it wrong:

- An app, package, example workspace or sandbox backend added, removed or renamed; a changed invariant, data flow, session or turn lifecycle, or canonical file: [`docs/architecture.md`](docs/architecture.md), see its "Keeping this current" section.
- Changed terminology, run lifecycle, memory model or a "do not" rule: the area's file in `docs/rules/` and the relevant `docs/*.md`.
- A new rule goes in the area's file, not here, unless it applies to every change.

Use [`docs/README.md`](docs/README.md) as the docs map. When you move or rename files or packages, run `bun run check:docs-refs` and fix every current-tier reference it reports. A new package needs a package README plus the [`docs/architecture.md`](docs/architecture.md) package table. A new embed surface or port belongs in [`docs/embedding.md`](docs/embedding.md). A new process or command belongs in its canonical home from the docs map; link to that home instead of restating volatile details. The public product docs at docs.opengeni.ai are built by Mintlify from `docs-site/` on `main`; when a change alters user-facing behavior described there (quickstart, concepts, guides), update the matching page in the same change and preview it with `bunx mint dev` from that directory.

Spell the product **Opengeni** (lowercase g) in prose, prompts, Skills, tool
descriptions and UI copy. Keep functional spellings unchanged: code identifiers
(`OpenGeniClient`), header and user-agent tokens (`X-OpenGeni-*`,
`OpenGeni-Signature`), persisted or wire values, released changelogs, immutable
migrations, digest-pinned curated Skills and the frozen skill-library
provenance strings that migration 0233 pins. `scripts/brand-spelling.test.ts`
guards agent-facing prose.
