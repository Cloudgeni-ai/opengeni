# `opengeni`

The command-line interface for Opengeni.

```sh
npx opengeni --help
npx opengeni --version
```

## Deploy agents

```sh
export OPENGENI_API_KEY=...          # organization key with agents:read and agents:manage
export OPENGENI_ORGANIZATION_ID=...
npx opengeni agents deploy agents --dry-run
npx opengeni agents deploy agents --publish
npx opengeni agents export support --out agents
npx opengeni agents enable support --workspace <workspace-id>
```

`agents deploy [dir]` reads every `*.yaml`/`*.yml` file in `dir` (default
`agents`), one agent per file named after its key. `instructions` may name a
`.md` file next to the YAML file; a missing one is an error. Every file is checked first; nothing is
deployed while one has a problem. Each agent prints one line: key, outcome
(`created`, `updated`, `unchanged`), version, published or not, and its config
hash. `--dry-run` writes nothing; each line says `would create vN` or
`unchanged`, followed by the agent's changes against its published version. Options: `--dry-run`, `--publish`, `--move-running-chats` (with
`--publish`), `--json`, `--organization <id>`, `--base-url <url>` (default
`OPENGENI_BASE_URL` or `https://app.opengeni.ai`), and `--workspace <id>`
(repeatable, or comma-separated) to also add every deployed agent to those
team workspaces, as `agents enable` does; a second line per agent says
`added to`, `already in` or `workspaces failed`. The exit code is 0 when
every agent deployed (and, with `--workspace`, was added) and 1 otherwise.

`agents enable <key>... --workspace <id>` makes agents available in team
workspaces (their **Available in** in Console). `--workspace` can be repeated
or take a comma-separated list. It only adds: workspaces set in Console stay,
and running it again writes nothing. If someone changes the agent at the same
moment, it reads it again and retries. `agents disable <key>... --workspace
<id>` removes only the named workspaces. Each agent prints one line: key,
`added to`/`already in` (`removed from`/`not in` for disable, `would …` with
`--dry-run`) and the workspaces (or the error). Options: `--dry-run` (doesn't check the
workspace ids), `--json`. The exit code is 1 when any agent failed. A key
limited to some workspaces sees and changes only those, so `disable` reports
a workspace outside them as `not in`.

Permissions: deploying and `--publish` need `agents:manage`; `--dry-run` also
needs `agents:read` to read the published version for the diff (without it,
the diff is skipped); `agents export` needs `agents:read`; `agents enable`,
`agents disable` and `--workspace` need `agents:read` and `agents:manage`.
`--move-running-chats` needs a key for all workspaces.

Agent files can start with
`# yaml-language-server: $schema=https://cdn.jsdelivr.net/npm/opengeni/schemas/agent.schema.json`
for completion and checks in editors. The schema is in this package
(`schemas/agent.schema.json`), generated from the `OrgAgentFile` contract.
See [Console agents](../../docs/agents.md#console-agents).

The package version follows the other Opengeni packages. It is published only
by the repository release workflows. A CLI-only release
(`.github/workflows/publish-cli.yml`) ships the same command and programmatic
entry, with the Opengeni contract code bundled in.

Programmatic use:

```ts
import { runCli } from "opengeni";

const exitCode = await runCli(["--version"]);
```
