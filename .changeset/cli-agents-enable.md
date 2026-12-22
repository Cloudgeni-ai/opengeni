---
"opengeni": minor
---

`opengeni agents enable <key> --workspace <id>` makes code-deployed (or Console) organization agents available in team workspaces, and `agents disable` removes them. `--workspace` can be repeated or take a comma-separated list. Enable only adds: workspaces set in Console stay, a second run writes nothing, and a concurrent edit is read again and retried. `agents deploy --workspace <id>` does the same for every deployed agent, and the agents-deploy GitHub Action has a matching `workspaces` input. Errors name the permission a key lacks (`agents:read` or `agents:manage`), an unknown agent, or a workspace that can't be added (a Personal workspace or another organization's). It needs no server change: it uses the agent API that every Opengeni server with `agents deploy` already has.
