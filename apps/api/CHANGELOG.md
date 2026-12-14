# @opengeni/api-router

## 6.56.0

### Patch Changes

- @opengeni/agent-proto@6.56.0
- @opengeni/artifact-tool@6.56.0
- @opengeni/capabilities@6.56.0
- @opengeni/codemode@6.56.0
- @opengeni/codex@6.56.0
- @opengeni/config@6.56.0
- @opengeni/contracts@6.56.0
- @opengeni/core@6.56.0
- @opengeni/db@6.56.0
- @opengeni/decisions@6.56.0
- @opengeni/documents@6.56.0
- @opengeni/events@6.56.0
- @opengeni/github@6.56.0
- @opengeni/interaction@6.56.0
- @opengeni/network@6.56.0
- @opengeni/observability@6.56.0
- @opengeni/runtime@6.56.0
- @opengeni/storage@6.56.0
- @opengeni/tool-gateway@6.56.0
- @opengeni/vaults@6.56.0
- @opengeni/vaults-bitwarden@6.56.0
- @opengeni/vaults-keeper@6.56.0
- @opengeni/vaults-onepassword@6.56.0
- @opengeni/vaults-protonpass@6.56.0
- @opengeni/xai-subscription@6.56.0

## 6.55.1

### Patch Changes

- Updated dependencies [4303499]
- Updated dependencies [f9b4ca2]
  - @opengeni/contracts@6.55.1
  - @opengeni/db@6.55.1
  - @opengeni/artifact-tool@6.55.1
  - @opengeni/capabilities@6.55.1
  - @opengeni/codemode@6.55.1
  - @opengeni/codex@6.55.1
  - @opengeni/config@6.55.1
  - @opengeni/core@6.55.1
  - @opengeni/decisions@6.55.1
  - @opengeni/documents@6.55.1
  - @opengeni/events@6.55.1
  - @opengeni/github@6.55.1
  - @opengeni/interaction@6.55.1
  - @opengeni/observability@6.55.1
  - @opengeni/runtime@6.55.1
  - @opengeni/storage@6.55.1
  - @opengeni/tool-gateway@6.55.1
  - @opengeni/vaults@6.55.1
  - @opengeni/vaults-bitwarden@6.55.1
  - @opengeni/vaults-keeper@6.55.1
  - @opengeni/vaults-onepassword@6.55.1
  - @opengeni/vaults-protonpass@6.55.1
  - @opengeni/agent-proto@6.55.1
  - @opengeni/network@6.55.1
  - @opengeni/xai-subscription@6.55.1

## 6.55.0

### Patch Changes

- Updated dependencies [daead38]
  - @opengeni/contracts@6.55.0
  - @opengeni/db@6.55.0
  - @opengeni/codemode@6.55.0
  - @opengeni/runtime@6.55.0
  - @opengeni/artifact-tool@6.55.0
  - @opengeni/capabilities@6.55.0
  - @opengeni/codex@6.55.0
  - @opengeni/config@6.55.0
  - @opengeni/core@6.55.0
  - @opengeni/decisions@6.55.0
  - @opengeni/documents@6.55.0
  - @opengeni/events@6.55.0
  - @opengeni/github@6.55.0
  - @opengeni/interaction@6.55.0
  - @opengeni/observability@6.55.0
  - @opengeni/storage@6.55.0
  - @opengeni/tool-gateway@6.55.0
  - @opengeni/vaults@6.55.0
  - @opengeni/vaults-bitwarden@6.55.0
  - @opengeni/vaults-keeper@6.55.0
  - @opengeni/vaults-onepassword@6.55.0
  - @opengeni/vaults-protonpass@6.55.0
  - @opengeni/agent-proto@6.55.0
  - @opengeni/network@6.55.0
  - @opengeni/xai-subscription@6.55.0

## 6.54.0

### Patch Changes

- cd13eab: An agent chat using a browser or Desktop that another chat opened on a Connected Machine (a child given its parent's, say) now reaches it through its own chat whenever its own chat works on that machine, even while the opening chat works there too. Before, its requests went through the opening chat, where a personal (Only me) machine refused the agent's attempt and the agent was told the machine was offline. When the agent's own chat works elsewhere and the machine is connected, it now gets the existing answer that names the machine and says to switch to it, instead of "offline".
- db7b80e: Session events carry assistant answers without the private-use web-search citation handles (U+E200 `cite` ... U+E201, or an unclosed one that a space or line break ends) that Codex and ChatGPT-subscription models can emit with no annotations to resolve them, and without the tracking hosted web search adds to the links it returns (`utm_source=openai` or a ChatGPT value, with its `_t_q`); every other part of a link stays byte for byte. Completed message text and `turn.completed` output and reply are cleaned where events are written, and streamed message deltas are cleaned in the worker even when a handle or a link is split across fragments, so `GET /v1/sessions/:id/events`, live subscriptions, published app viewers and integrations read clean text. Model history keeps the provider's exact bytes, so prompt caching and Responses WebSocket continuation are unaffected. The new `@opengeni/contracts/provider-answer-text` exports `withoutProviderAnswerMarkup`, `withoutProviderAnswerMarkupInEventPayload`, `ProviderAnswerMarkupStream` and `ProviderAnswerMarkupDeltaFilter`; `provider-citation-handles` adds `ProviderCitationHandleStream` and `citation-urls` adds `ProviderTrackingStream`. Integrators can use `withoutProviderAnswerMarkup` for events stored by earlier releases.
- 7462905: The realtime voice's instructions cover two cases it got wrong. When speech recognition turns the agent's name into a similar-sounding one, the voice now treats it as being addressed and just answers, instead of saying that isn't its name. A request that seems to reach beyond the conversation, such as passing feedback to the developers, is now explicitly passed on like any other: the voice never says it can't do something it passes on, and may say it is passing it on. Only the voice's own fixed instructions change; a call's instructions stay constant for that call.
- ed72afc: The session_queue_message and session_steer tool descriptions now tell agents to message another agent only when it needs to act or answer, and to quote a person's own words when relaying their direction. The session_events description says how to reread a whole conversation: page through the default view and keep notes outside the context.
- Updated dependencies [50d660f]
- Updated dependencies [7dbe138]
- Updated dependencies [f433c7e]
- Updated dependencies [cc0e031]
- Updated dependencies [e93f90b]
- Updated dependencies [c02efe0]
- Updated dependencies [793550d]
- Updated dependencies [6f41c83]
- Updated dependencies [e329042]
- Updated dependencies [db7b80e]
- Updated dependencies [53a8436]
- Updated dependencies [6a5dc12]
  - @opengeni/runtime@6.54.0
  - @opengeni/config@6.54.0
  - @opengeni/core@6.54.0
  - @opengeni/contracts@6.54.0
  - @opengeni/db@6.54.0
  - @opengeni/storage@6.54.0
  - @opengeni/observability@6.54.0
  - @opengeni/tool-gateway@6.54.0
  - @opengeni/documents@6.54.0
  - @opengeni/github@6.54.0
  - @opengeni/artifact-tool@6.54.0
  - @opengeni/capabilities@6.54.0
  - @opengeni/codemode@6.54.0
  - @opengeni/codex@6.54.0
  - @opengeni/decisions@6.54.0
  - @opengeni/events@6.54.0
  - @opengeni/interaction@6.54.0
  - @opengeni/vaults@6.54.0
  - @opengeni/vaults-bitwarden@6.54.0
  - @opengeni/vaults-keeper@6.54.0
  - @opengeni/vaults-onepassword@6.54.0
  - @opengeni/vaults-protonpass@6.54.0
  - @opengeni/agent-proto@6.54.0
  - @opengeni/network@6.54.0
  - @opengeni/xai-subscription@6.54.0

## 6.53.1

### Patch Changes

- 0ff0917: Send the full context for an outgoing voice call before prompting the voice to speak once. Ask it to introduce itself by name or role, explain the purpose and check conflicting verification details before asking the person to act.
- Updated dependencies [17a3720]
- Updated dependencies [4f0231a]
- Updated dependencies [01fc90c]
- Updated dependencies [0ff0917]
  - @opengeni/db@6.53.1
  - @opengeni/core@6.53.1
  - @opengeni/runtime@6.53.1
  - @opengeni/documents@6.53.1
  - @opengeni/events@6.53.1
  - @opengeni/codemode@6.53.1
  - @opengeni/agent-proto@6.53.1
  - @opengeni/artifact-tool@6.53.1
  - @opengeni/capabilities@6.53.1
  - @opengeni/codex@6.53.1
  - @opengeni/config@6.53.1
  - @opengeni/contracts@6.53.1
  - @opengeni/decisions@6.53.1
  - @opengeni/github@6.53.1
  - @opengeni/interaction@6.53.1
  - @opengeni/network@6.53.1
  - @opengeni/observability@6.53.1
  - @opengeni/storage@6.53.1
  - @opengeni/tool-gateway@6.53.1
  - @opengeni/vaults@6.53.1
  - @opengeni/vaults-bitwarden@6.53.1
  - @opengeni/vaults-keeper@6.53.1
  - @opengeni/vaults-onepassword@6.53.1
  - @opengeni/vaults-protonpass@6.53.1
  - @opengeni/xai-subscription@6.53.1

## 6.53.0

### Patch Changes

- f8d9edf: gh on a Connected Machine keeps acting as the person for as long as a command runs, such as `gh run watch`. The machine's gh proxy gets its own pass, sent beside the command and never put in its environment, and renews it at the new `POST /v1/github/personal/gateway/pass` route while the command runs. The gateway renews only such a proxy pass, never a command's own pass, and only while it is valid for an attempt and connection that are still current, so renewal ends with the chat turn that started the command. A refused renewal is retried while the current pass lasts, so one failed check doesn't end it. Renewed passes stay in the proxy's memory.

  A `run_on` command carrying the person's Your GitHub to a machine whose connector has no gh proxy now runs with gh blocked (`GH_TOKEN` and `GH_CONFIG_DIR` replaced; `GITHUB_TOKEN` is kept for other programs, since gh prefers `GH_TOKEN`), instead of letting gh use the machine's own login, and its result's `githubNote` says so and to update the connector. Commands without Your GitHub are unchanged.

  The gh version check no longer fails a command closed when gh runs and fails (a broken version manager shim, a `gh.ps1` the execution policy refuses): such a gh can't use the command's login, so the proxy starts and the command keeps its tokens. A gh that can't be started still fails closed, and the fail-closed environment no longer removes the command's `GITHUB_TOKEN` (the placeholder `GH_TOKEN` takes precedence in gh). On Windows, the proxy's directory gets an owner-only access list and its sockets are created non-inheritable and never duplicated.

  - `@opengeni/runtime`: Connected Machine sessions take `githubGatewayRequired`, and exec results report `ghWithoutProxy`.
  - `@opengeni/core`: `RunOnResult.githubNote`, `GH_BLOCKED_ON_OLDER_CONNECTOR` and `personalGitHubGatewayProxyPass`.
  - `@opengeni/agent-proto`: `GitHubGatewayProxy.pass`, the proxy's own pass.
  - `@opengeni/github`: `PERSONAL_GITHUB_GATEWAY_PROXY_NONCE_PREFIX`, `isPersonalGitHubGatewayProxyClaims`, `personalGitHubGatewayProxyClaims` and `sealPersonalGitHubGatewayProxyPass`.

- 48de3a3: Distinguish unmet browser visibility waits from controller timeouts in operator telemetry. Failed browser and computer operations now log their reason and hashed workspace and session lookup keys, including for HTTP 200 receipts. Client responses are unchanged.
- Updated dependencies [202ba39]
- Updated dependencies [5c73aa3]
- Updated dependencies [d55eb56]
- Updated dependencies [1b2f0ba]
- Updated dependencies [ebd90b4]
- Updated dependencies [f8d9edf]
- Updated dependencies [e046b81]
- Updated dependencies [247c09e]
- Updated dependencies [cf7086d]
- Updated dependencies [a1bc39f]
- Updated dependencies [e826d80]
- Updated dependencies [2b9baf6]
- Updated dependencies [a261f01]
- Updated dependencies [6385d9e]
- Updated dependencies [41e3736]
- Updated dependencies [79767a9]
- Updated dependencies [d1b36e0]
- Updated dependencies [48de3a3]
- Updated dependencies [76c1c1c]
  - @opengeni/contracts@6.53.0
  - @opengeni/runtime@6.53.0
  - @opengeni/codex@6.53.0
  - @opengeni/db@6.53.0
  - @opengeni/config@6.53.0
  - @opengeni/core@6.53.0
  - @opengeni/observability@6.53.0
  - @opengeni/agent-proto@6.53.0
  - @opengeni/github@6.53.0
  - @opengeni/artifact-tool@6.53.0
  - @opengeni/capabilities@6.53.0
  - @opengeni/codemode@6.53.0
  - @opengeni/decisions@6.53.0
  - @opengeni/documents@6.53.0
  - @opengeni/events@6.53.0
  - @opengeni/interaction@6.53.0
  - @opengeni/storage@6.53.0
  - @opengeni/tool-gateway@6.53.0
  - @opengeni/vaults@6.53.0
  - @opengeni/vaults-bitwarden@6.53.0
  - @opengeni/vaults-keeper@6.53.0
  - @opengeni/vaults-onepassword@6.53.0
  - @opengeni/vaults-protonpass@6.53.0
  - @opengeni/network@6.53.0
  - @opengeni/xai-subscription@6.53.0

## 6.52.0

### Minor Changes

- 79ae8ba: An agent's repositories can be turned off without removing them. On the agent page, every row under When it works and Repositories now has the same ⋯ and switch in the same place, removing an entry for good is in the row's ⋯ menu instead of a trash button beside it, and Repositories adds with the same + on its title as When it works. `SelectMenu` takes `trigger="icon"` to open a combobox from a small + icon button.

  - `enabled` on an agent's repositories (`AgentRepository`, `AgentRepositoryInput`). Absent means on, so existing agents need no migration. A repository that is off stays on the agent, but new chats don't open it and its GitHub triggers don't start for events about it; with every one off they start for none. Like removing one, turning it off doesn't take it out of a chat that already has it. Turning one back on restores it.
  - `PATCH /agents/:id` with `repositories` takes `enabled` per repository; an item that omits it keeps the state the agent has (a new one is on), so older clients don't turn repositories back on. Turning one on or off is not adding one and needs no GitHub access.
  - A GitHub trigger that names its own repositories doesn't start for an event about one of the agent's repositories that is off.
  - Turning on a schedule of a ready-made agent that needs a repository is refused with "Its repositories are all off" when the agent has repositories but none is on; the Enable page and the Add automation dialog say so before.

### Patch Changes

- a0f5d3c: computer_open tells an agent how to reach another machine's screen without sandbox_swap: its description names the `connected_machine` placement and says the sandboxId comes from the machines interaction_discover lists in its default scope. A computer_open with an `attached_device` placement whose Chrome profile can't be reached now names the person's online computers with their placements, when there are any, instead of only showing the Chrome reconnect card. With none online the refusal and its card are unchanged. The API's refusal on a headless machine names the same `connected_machine` route instead of sandbox_swap.
- Updated dependencies [79ae8ba]
- Updated dependencies [d6d9046]
- Updated dependencies [2eb6fba]
- Updated dependencies [8a9ab2a]
- Updated dependencies [a0f5d3c]
- Updated dependencies [bbf7e3c]
- Updated dependencies [626b967]
- Updated dependencies [42cc004]
- Updated dependencies [4c50164]
- Updated dependencies [989f5d2]
- Updated dependencies [96d2089]
- Updated dependencies [289fba6]
  - @opengeni/contracts@6.52.0
  - @opengeni/core@6.52.0
  - @opengeni/db@6.52.0
  - @opengeni/runtime@6.52.0
  - @opengeni/artifact-tool@6.52.0
  - @opengeni/capabilities@6.52.0
  - @opengeni/codemode@6.52.0
  - @opengeni/codex@6.52.0
  - @opengeni/config@6.52.0
  - @opengeni/decisions@6.52.0
  - @opengeni/documents@6.52.0
  - @opengeni/events@6.52.0
  - @opengeni/github@6.52.0
  - @opengeni/interaction@6.52.0
  - @opengeni/observability@6.52.0
  - @opengeni/storage@6.52.0
  - @opengeni/tool-gateway@6.52.0
  - @opengeni/vaults@6.52.0
  - @opengeni/vaults-bitwarden@6.52.0
  - @opengeni/vaults-keeper@6.52.0
  - @opengeni/vaults-onepassword@6.52.0
  - @opengeni/vaults-protonpass@6.52.0
  - @opengeni/agent-proto@6.52.0
  - @opengeni/network@6.52.0
  - @opengeni/xai-subscription@6.52.0

## 6.51.1

### Patch Changes

- Updated dependencies [0509f23]
  - @opengeni/db@6.51.1
  - @opengeni/core@6.51.1
  - @opengeni/documents@6.51.1
  - @opengeni/events@6.51.1
  - @opengeni/agent-proto@6.51.1
  - @opengeni/artifact-tool@6.51.1
  - @opengeni/capabilities@6.51.1
  - @opengeni/codemode@6.51.1
  - @opengeni/codex@6.51.1
  - @opengeni/config@6.51.1
  - @opengeni/contracts@6.51.1
  - @opengeni/decisions@6.51.1
  - @opengeni/github@6.51.1
  - @opengeni/interaction@6.51.1
  - @opengeni/network@6.51.1
  - @opengeni/observability@6.51.1
  - @opengeni/runtime@6.51.1
  - @opengeni/storage@6.51.1
  - @opengeni/tool-gateway@6.51.1
  - @opengeni/vaults@6.51.1
  - @opengeni/vaults-bitwarden@6.51.1
  - @opengeni/vaults-keeper@6.51.1
  - @opengeni/vaults-onepassword@6.51.1
  - @opengeni/vaults-protonpass@6.51.1
  - @opengeni/xai-subscription@6.51.1

## 6.51.0

### Minor Changes

- 68d6d49: Agents can now work in several GitHub repositories. Choose them once on the agent, in its form, on its page's Repositories section, or in a ready-made agent's setup, and every chat and run of the agent opens all of them: chats people start with it, scheduled and event runs, Slack chats and delegated chats. A job that spans several repositories needs one trigger, not one per repository.

  - `repositories` on agents (at most 10). Create, template add and `PATCH /agents/:id` take `{ githubRepositoryId, githubInstallationId }`; a new one must be in the workspace's GitHub connection and is stored with GitHub's name and default branch. Migration 1986 adds the column (empty for existing agents).
  - A schedule no longer asks for a repository. A GitHub trigger of an agent with repositories starts only for events about them unless the trigger names its own; the event's repository is still checked out.
  - A ready-made agent whose template needs a repository needs at least one, and Enable's step is now Repositories with a multi-select. Turning one of its automations on (create, edit, resume, an admin's resume) is refused with `agent_setup_incomplete` while neither the agent nor the automation has a repository (an automation that starts only on GitHub events opens each event's repository, and one that posts into an existing chat uses that chat's, so both count). An edit of an active automation is refused when it takes away the repository its runs had.
  - The agent page's per-repository trigger matrix is replaced by the agent's own list. Triggers saved with a repository condition, and schedules saved with a repository, keep working as before.

### Patch Changes

- 732ed75: gh on a Connected Machine now acts as the person for a chat with repositories attached through Your GitHub, as it does in a managed sandbox, when the machine's agent supports it. Such an agent advertises `Capabilities.github_gateway_proxy`; each of the chat's commands then carries `ExecRequest.github_gateway`, and the agent runs a GitHub gateway proxy private to that command, so gh reaches GitHub only through the Opengeni personal gateway with the command's short-lived pass, never the machine's own login. No Node.js or Bun is needed on the machine. When the person's identity can't be used, gh fails with the same reason and reconnect link as Git. Older agents keep the machine's own gh login, and the workspace layout says which applies. `run_on` exec from an exact agent attempt now carries the same Your GitHub Git (and gh) environment as that attempt's commands.

  - `@opengeni/agent-proto`: `Capabilities.github_gateway_proxy` and `ExecRequest.github_gateway` (`GitHubGatewayProxy`).
  - `@opengeni/runtime`: `takeGitHubGatewayRequest`, `githubGatewayRequestEnvironment` and `GITHUB_GATEWAY_REQUEST_ENV`; Connected Machine sessions take `githubGatewayProxySupported`; `workspaceFilesystemLayout` takes `connectedMachineGitHubGateway`.
  - `@opengeni/core`: `@opengeni/core/git-credentials` holds the run Git credential minter and the Connected Machine Your GitHub environment, and adds `personalGitExecEnvironmentForAttempt` for `run_on`.

- Updated dependencies [68d6d49]
- Updated dependencies [21a4479]
- Updated dependencies [732ed75]
  - @opengeni/contracts@6.51.0
  - @opengeni/core@6.51.0
  - @opengeni/db@6.51.0
  - @opengeni/agent-proto@6.51.0
  - @opengeni/runtime@6.51.0
  - @opengeni/artifact-tool@6.51.0
  - @opengeni/capabilities@6.51.0
  - @opengeni/codemode@6.51.0
  - @opengeni/codex@6.51.0
  - @opengeni/config@6.51.0
  - @opengeni/decisions@6.51.0
  - @opengeni/documents@6.51.0
  - @opengeni/events@6.51.0
  - @opengeni/github@6.51.0
  - @opengeni/interaction@6.51.0
  - @opengeni/observability@6.51.0
  - @opengeni/storage@6.51.0
  - @opengeni/tool-gateway@6.51.0
  - @opengeni/vaults@6.51.0
  - @opengeni/vaults-bitwarden@6.51.0
  - @opengeni/vaults-keeper@6.51.0
  - @opengeni/vaults-onepassword@6.51.0
  - @opengeni/vaults-protonpass@6.51.0
  - @opengeni/network@6.51.0
  - @opengeni/xai-subscription@6.51.0

## 6.50.0

### Minor Changes

- 44f6a85: A shared app data sync can run its own app's server code on the sync's schedule, with no chat. Set the sync's tool to `opengeni/app_server_run` with the request's `path` and `method` as arguments; each run is recorded as an app server run with trigger `sync`.

### Patch Changes

- 3b0dccb: A provider-deadline or idle browser save whose controller no longer has the browser (404 "browser session not found" or "browser session is not active") now ends the browser as `lost` (`controller_resource_missing`), as a person's suspend already did, instead of returning it to `active`. The reaper then releases its interaction holder on its next sweep, so the box is no longer pinned until the provider deadline and the mandatory deadline save can run. The missing-controller check moved to `@opengeni/runtime` so both paths share it.
- c94d160: Searching messages across a workspace (`searchSessionMessages` without `sessionId`) stays fast in large workspaces. Before, a short or common query read every matching message in the workspace before the first result, so it could take seconds or hit the statement timeout. A rare literal is now ranked from the trigram index in one statement; a common one walks chats in bounded chunks and stops when the page is full. Chats are found in key ranges sized from measured time, so a workspace where the searcher can see few chats still answers each page within the budget. Results stay exact and pagination still reaches all history; with `order: "newest"`, chats that become active while the search pages are visited at the end.

  `groupBy: "session"` now accepts `order: "newest"` (it returned HTTP 400), which returns the most recently active matching chats first. "Search messages for …" in ⌘K uses it, and falls back to the previous order against a server that rejects it. Existing requests keep their order: the default `oldest` and ungrouped `newest` stay in session id order.

  The optional `recentSessions` field (1–500, with `order: "newest"` and no `sessionId`) searches only that many of the searcher's most recently active chats. From three characters, ⌘K uses it to list a few matching messages from the 500 most recent chats as you type; choosing one opens the chat at that message. A server that doesn't accept the field lists none.

  Workspace cursors from older servers still finish in their original order. A workspace cursor from a new server sent to an older one during a rolling deploy is rejected as an invalid cursor (HTTP 400), so that search starts again.

  The agent tool `session_events` takes an optional `query`: it finds the chat's user and assistant messages containing that literal text, newest first, and returns each one's sequence and a snippet.

- Updated dependencies [44f6a85]
- Updated dependencies [3b0dccb]
- Updated dependencies [b5cf9bd]
- Updated dependencies [7fa96e1]
- Updated dependencies [c94d160]
- Updated dependencies [dc3542d]
- Updated dependencies [dc3542d]
  - @opengeni/contracts@6.50.0
  - @opengeni/runtime@6.50.0
  - @opengeni/config@6.50.0
  - @opengeni/db@6.50.0
  - @opengeni/core@6.50.0
  - @opengeni/artifact-tool@6.50.0
  - @opengeni/capabilities@6.50.0
  - @opengeni/codemode@6.50.0
  - @opengeni/codex@6.50.0
  - @opengeni/decisions@6.50.0
  - @opengeni/documents@6.50.0
  - @opengeni/events@6.50.0
  - @opengeni/github@6.50.0
  - @opengeni/interaction@6.50.0
  - @opengeni/observability@6.50.0
  - @opengeni/storage@6.50.0
  - @opengeni/tool-gateway@6.50.0
  - @opengeni/vaults@6.50.0
  - @opengeni/vaults-bitwarden@6.50.0
  - @opengeni/vaults-keeper@6.50.0
  - @opengeni/vaults-onepassword@6.50.0
  - @opengeni/vaults-protonpass@6.50.0
  - @opengeni/agent-proto@6.50.0
  - @opengeni/network@6.50.0
  - @opengeni/xai-subscription@6.50.0

## 6.49.0

### Minor Changes

- b628998: Workspace cloud identities are now ready to set up without the API. Workspace admins open Settings > Cloud identities (under Advanced; listed for workspace admins of shared workspaces) to copy the issuer, subject and audience to trust in AWS, Azure or Google Cloud, save the cloud's settings, and verify them in one step. `WorkspaceSettingsSection` in `@opengeni/react` gains `cloud`.

  The Azure CLI now signs in by itself with the workspace's Azure identity: agent commands no longer need `az login`. Before each `az` command, a small wrapper signs in with the workspace's federated token when that token has changed, so long sessions keep working after the first token expires. The Azure CLI's sign-in state is kept with the run's credentials outside the workspace folder, so it stays out of workspace archives and directory snapshots. If Azure refuses the sign-in, the command still runs, with Azure's reason; a subscription the identity cannot use leaves the CLI signed out rather than on another subscription. Azure DevOps and local `az` commands skip the sign-in, and on boxes that mount `/tmp` noexec the wrapper runs from `$HOME/.opengeni/run-credential-bin/`. Signing in as another identity with `az login`, or `az logout`, turns the automatic sign-in off for that run. AWS Secrets Manager, Azure Key Vault and Google Secret Manager now show their cloud's mark in Secrets.

  `PUT /v1/workspaces/{id}/cloud-identities/{cloud}` without `enabled` (or, for AWS, without `durationSeconds`) now keeps the saved value instead of resetting it, so editing a paused identity no longer resumes it. Send `"enabled": true` to resume.

  `PUT …/cloud-identities/{cloud}` accepts `expectedUpdatedAt`: the write applies only while the saved identity's `updatedAt` is still that, otherwise 409, and it never creates one; `null` creates one only if none is saved (409 otherwise). These version conflicts answer 409 with `details.code` `cloud_identity_changed` (`WORKSPACE_CLOUD_IDENTITY_CHANGED_CODE` in `@opengeni/sdk/workspace-integrations`), apart from other 409s. The settings page sends it with every save and Resume of a saved identity, and `null` with every new setup, so a form left open never undoes another admin's change, replaces an identity set up meanwhile, or brings back a removed one. `DELETE …/cloud-identities/{cloud}` accepts an optional body with `expectedUpdatedAt` too: it removes only that version, otherwise 409, so the settings page never removes an identity another admin saved meanwhile. Without a body it removes whatever is saved, as before.

  `POST …/cloud-identities/{cloud}/verify` adds `brief`: the cloud's reason and the fix without the role, client, issuer, subject and audience the settings page already shows; `message` keeps the full, self-contained text. For Azure with a subscription, verify now also checks the identity can read that subscription, so it no longer passes for a subscription agents can't use. The app-action review for `putWorkspaceCloudIdentity` no longer says an omitted `enabled` resumes or an omitted AWS `durationSeconds` is cleared. Copy values in `CopyField`'s `field` variant now show one copy icon inside the value instead of a labelled button.

### Patch Changes

- 7494808: The `meetings_search` and `meeting_read` descriptions say what a meeting's `named` means: true when a person or a calendar event gave it its title, false while the title is only a stand-in (the default, or one guessed from the app or from what was said). Agents saw the field but not its meaning.
- 290c776: A `wait_for_input` deadline that fires after a person's message was answered no longer tells the agent that nothing newer arrived. The `session_wait_timeout` input then says when the person wrote, when the answer turn finished, not to repeat that answer, and to recheck only what the wait was for; its payload carries `answeredPerson` (`turnId`, `messageAt`, `finishedAt`). Without such a turn the input is unchanged. The wait itself still stays held through a person's turn, so the deadline still wakes the agent once to recheck. The `wait_for_input` description now says so.
- 90ac6e1: A new-chat-per-run schedule that skips overlapping runs now says so when the previous run's chat is paused with that run unfinished. Such a fire still skips, but records `scheduled_previous_run_paused` instead of `scheduled_session_not_idle`, and the owner is told once, at once, in the paused chat ("resume that chat or stop its run"), instead of a misleading "still busy" notice after a streak. The notice is withdrawn when a later run succeeds.
- Updated dependencies [3d9c709]
- Updated dependencies [af6bda6]
- Updated dependencies [b628998]
- Updated dependencies [5591d7f]
- Updated dependencies [2e865cf]
- Updated dependencies [996731f]
- Updated dependencies [566b2c2]
- Updated dependencies [f809da2]
- Updated dependencies [9b64628]
- Updated dependencies [3e8a2c7]
- Updated dependencies [290c776]
- Updated dependencies [953fc78]
- Updated dependencies [90ac6e1]
- Updated dependencies [0f58430]
- Updated dependencies [7b47ff1]
- Updated dependencies [30c013a]
- Updated dependencies [9333683]
  - @opengeni/db@6.49.0
  - @opengeni/storage@6.49.0
  - @opengeni/config@6.49.0
  - @opengeni/network@6.49.0
  - @opengeni/contracts@6.49.0
  - @opengeni/core@6.49.0
  - @opengeni/runtime@6.49.0
  - @opengeni/codex@6.49.0
  - @opengeni/observability@6.49.0
  - @opengeni/documents@6.49.0
  - @opengeni/events@6.49.0
  - @opengeni/github@6.49.0
  - @opengeni/capabilities@6.49.0
  - @opengeni/xai-subscription@6.49.0
  - @opengeni/artifact-tool@6.49.0
  - @opengeni/codemode@6.49.0
  - @opengeni/decisions@6.49.0
  - @opengeni/interaction@6.49.0
  - @opengeni/tool-gateway@6.49.0
  - @opengeni/vaults@6.49.0
  - @opengeni/vaults-bitwarden@6.49.0
  - @opengeni/vaults-keeper@6.49.0
  - @opengeni/vaults-onepassword@6.49.0
  - @opengeni/vaults-protonpass@6.49.0
  - @opengeni/agent-proto@6.49.0

## 6.48.0

### Minor Changes

- 0c0b9a0: The delegation, Better Auth and GitHub App manifest-state secrets can now be rotated with an overlap. During a rotation, set the value being retired as `OPENGENI_DELEGATION_SECRET_PREVIOUS`, `OPENGENI_BETTER_AUTH_SECRET_PREVIOUS` or `OPENGENI_GITHUB_APP_MANIFEST_STATE_SECRET_PREVIOUS`, and it is still accepted wherever that secret is verified or decrypted. New values are always signed with the current secret. Unset, nothing changes. See "Rotating signing secrets" in docs/deployment.md for the steps and the effects that remain.

  - `OPENGENI_BETTER_AUTH_SECRET_VERSIONED=true` keeps Better Auth on versioned secrets; set it from the first Better Auth rotation on. `bun run auth:reencrypt-tokens` (in the API image) re-encrypts stored sign-in tokens under the current secret, so the previous one can be dropped.
  - Verification functions in `@opengeni/contracts` and `@opengeni/github` (`verifyDelegatedAccessToken`, `openCallingWorkspaceProof`, `verifyCallingWorkspaceProof`, `readSignedState` and related) also accept a list of secrets, current first; a single string works as before.
  - The API refuses to start with a `_PREVIOUS` value that has no current value or equals it, with `OPENGENI_BETTER_AUTH_SECRET_PREVIOUS` but without `OPENGENI_BETTER_AUTH_SECRET_VERSIONED=true`, and while rotating the delegation secret without `OPENGENI_ENROLLMENT_SIGNING_SECRET` and `OPENGENI_STREAM_TOKEN_SECRET`.
  - The API request log records, for every request with a delegated token, its principal kind, which Opengeni minter it came from, its envelope and whether the current or a retired delegation secret verified it (`delegatedKey`), so a rotation shows who still uses the old value. `signedDelegatedAccessTokenClaimsWithKey` in `@opengeni/contracts` returns which secret verified a token.

- 424ac05: Azure OpenAI usage is priced by the deployment type that serves it. A Global Standard deployment keeps the catalogue rate; a Data Zone Standard deployment pays Azure's published Data Zone rate (+10% in the US data zone, and in the EU data zone +20% for the GPT-6 family and +10% for GPT-5.6 and the embedding models). Regional Standard, and data zones other than the US and EU, have no verified rate and stay unpriced instead of borrowing one. A built-in or registry Azure route takes its type from its residency declaration; an undeclared one is priced as Global Standard. An organization's Azure deployment, or a workspace's Azure model key, priced from a base model can now name its deployment type (`listPrice.azureDeployment`: `global`, `data_zone_us`, `data_zone_eu` or `regional`), set in the price dialog's new Deployment type field. Explicit operator and administrator rates are never changed, and usage already recorded keeps its cost.
- 9ffd844: Codex usage boxes appear at once. The workspace overview (`GET /v1/workspaces/:workspaceId/codex/overview`) and an organization account's overview (`GET /v1/organizations/:organizationId/codex/accounts/:accountId/overview`) accept `?source=stored`, which answers from each account's last saved usage reading and reset count with no provider call; the default live read is unchanged in shape. `codexOverview(workspaceId, { source: "stored" })` in `@opengeni/sdk` reads it. The Models pages show the saved reading first and replace it when the live read lands.

  - Accounts no longer wait for each other. The four-reads-per-organization provider budget is gone, the workspace overview reads every account at once, and one caller's concurrent live reads of the same account share a single provider read while it runs.
  - An organization administrator's account reads take the organization membership fence shared instead of exclusive, so reads of different accounts never queue behind each other (membership writers still exclude them).
  - An organization account's usage check no longer holds a transaction or lock across the provider request: a short transaction admits the exact credential, the GET runs outside any transaction, and a second short transaction re-checks authority and generation before recording the reading. A disconnect no longer waits for an in-flight check; that check then records and returns nothing.

- b0c8da1: Event automations no longer lose, repeat or hold back events when replicas overlap, a writer stays open or the server is down.

  - Event source feeds and MCP Events subscriptions count their claims (`claim_generation`). Only the latest claim stores deliveries, moves the position or finishes a step, so a replica that stalled past its lease can't move a feed back. `finishEventSourceFeedStep` and `finishMcpEventSubscriptionStep` take `claimGeneration`, `recordEventSourceFeedDelivery` takes `claim` and throws `EventFeedLeaseLostError` when it lost it, and each delivery renews the lease.
  - "This workspace" feeds read by the writing transaction (`writer_xact_id`) from the oldest transaction still running at their last read, instead of looking back 10 minutes by time, so a fact whose transaction stayed open longer is still delivered, once. Stored positions carry over.
  - The API asks GitHub again, every 5 minutes, for the deployment's own App's webhook deliveries that got no answer, a 408, a 429 or a 5xx, with a wait that doubles per attempt; deliveries are recorded once by their delivery id. `listGitHubAppWebhookDeliveries` and `redeliverGitHubAppWebhookDelivery` in `@opengeni/github`, `reconcileGitHubWebhookDeliveries` in `@opengeni/core`. A GitHub delivery that fails for one workspace still reaches the others.
  - A delivery without a sender id is deduplicated by its body's digest only within 24 hours; the same body later is a new event.
  - A dispatcher that dies after claiming an automation's event runs and before starting them leaves them due a minute later, so the next claim starts them.

  Migrations 1909 to 1916 are rolling and carry existing data: new columns are nullable or defaulted without a rewrite, the two indexes are built concurrently, and `github_webhook_reconciliations` is new.

- 17e669e: Meetings can hold images pinned to moments of the recording. Add them on the meeting page (the image button while recording, Add image or paste afterwards), or with the desktop app-shot shortcut while a meeting records, which leaves the window in place and offers to send the screenshot to a chat instead. Images show in the transcript, on the player and in an Images list. New API routes under `…/recordings/:recordingId/images`, the SDK's `addRecordingImage`, React's `useRecordingImages`, and a `recording.images.updated` event.
- 845d1f0: NATS now runs with least privilege. The API, the workers and the artifact outbox dispatcher each sign in as their own NATS user, limited to the subjects they use; only the auth-callout responder may read `$SYS`, and authorization requests are sealed to its curve key (xkey). Machine agents answer control requests through a one-reply NATS response permission instead of a publish grant on every reply inbox, and the API and workers sign the control requests they send to machine agents, which agents verify once a deployment enforces signatures. See "NATS least privilege" in docs/deployment.md for the new secrets and the two-step upgrade.

  - New settings: `OPENGENI_NATS_API_USER`/`_PASSWORD`, `OPENGENI_NATS_WORKER_USER`/`_PASSWORD`, `OPENGENI_NATS_ARTIFACT_OUTBOX_USER`/`_PASSWORD`, `OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_SEED`, `OPENGENI_SELFHOSTED_CONTROL_SIGNING_KEY` and `OPENGENI_SELFHOSTED_CONTROL_SIGNATURES_ENFORCED`. Each component falls back to `OPENGENI_SELFHOSTED_NATS_CONTROL_USER`/`_PASSWORD` while a deployment migrates.
  - `@opengeni/events` exports the component permission lists (`NATS_COMPONENT_PERMISSIONS`, `renderNatsAuthCalloutConfig`) and the control-request signing helpers; `EnrollmentCredentials` carries `controlVerificationKeys`.
  - Helm: `artifactOutboxDispatcher.natsControlPasswordSecretKey` is replaced by `natsPasswordSecretKey`; new `nats.authCallout.componentUsers`, `nats.authCallout.legacyControlUser`, `nats.authCallout.xkey` and `selfhosted.controlSignatures`.

- 749d0ed: Schedules no longer run a burst after downtime, twice when the clocks go back, or not at all when they go forward.

  - Fires missed while Opengeni or Temporal was down give one catch-up run instead of one run per missed fire, whatever the overlap policy. A fire that is processed one period or more after its time runs as the catch-up; every other fire already due by then is merged into it. On-time fires run as before.
  - A calendar schedule whose local time occurs twice on the night the clocks go back runs once.
  - A calendar schedule whose local time is skipped on the night the clocks go forward runs at the first minute after the skip (02:30 in Europe/Oslo runs at 03:00 on the last Sunday of March). Existing schedules get these fires on their next fire, when the API writes their Temporal spec again.
  - Migration `1894_scheduled_task_fire_state` is rolling: a new FORCE-RLS table, no backfill. `@opengeni/core` exports `scheduledTaskLocalMinute`, `scheduledTaskNextCalendarFire` and `scheduledTaskSpringForwardFires`; `@opengeni/db` exports `claimScheduledTaskFire` and `markScheduledTaskTemporalSpecSynced`.

- 8a877ea: Self-hosting is easier to install and run.

  - `docs/self-hosting.md` installs Opengeni on one VM (k3s) or an existing cluster in a few commands, with the essential settings, models (OpenAI, Anthropic, Claude on Amazon Bedrock), email, GitHub, sandboxes, upgrade, rollback, backups and troubleshooting.
  - The Helm chart adds an opt-in `values.self-host.yaml` profile: set `publicUrl` and the allowed sign-up addresses, and the chart derives the ingress, TLS and URLs and creates every Secret it needs, never overwriting existing keys. Missing required settings stop the install with the setting to fix.
  - `OPENGENI_FIRST_ACCOUNT_SETUP_CODE`: while a deployment has no account, email sign-up needs this code, so nobody who learns an allowed address can create the first account before you. The sign-up form asks for it (client config `setupCodeRequired`), and once an account exists it is no longer asked for. The self-host profile generates it and the install prints how to read it.
  - `helm test` runs a smoke check that the API, TLS, sign-in, a model reply and a sandbox command work, with PASS, FAIL or SKIP per check.
  - `deploy/stacks` adds production values for Temporal, NATS, ingress-nginx, cert-manager and external-secrets.
  - Managed email can send through Amazon SES: `OPENGENI_MANAGED_EMAIL_DELIVERY=ses` with `OPENGENI_SES_REGION` and `OPENGENI_EMAIL_FROM` uses the AWS SDK default credential chain, so no email key is stored. Resend stays the default.
  - Microsoft sign-in works with a single-tenant Entra app: `OPENGENI_MANAGED_AUTH_MICROSOFT_TENANT_ID` limits sign-in and SSO admin consent to that tenant. `OPENGENI_ENTRA_SSO_FOR_ALL_ORGANIZATIONS` offers Entra ID single sign-on to every organization; it is on in the self-host profile and off by default.
  - Existing deployments render and behave as before.

- 634f78c: A self-hosted install can create its own GitHub App from inside Opengeni. With `OPENGENI_GITHUB_APP_MANIFEST_SETUP_ENABLED=true` (on in the chart's `values.self-host.yaml`) and no GitHub App configured yet, organization admins see a "Create app" button in the repository picker. It runs GitHub's manifest flow against the install's public URL and then shows the exact `kubectl` command that stores the App's settings in the runtime Secret and restarts Opengeni. Members who aren't admins don't see it, and it goes away once an App is configured. Hosted and local installs are unchanged.

  - `githubAppSettingsFromManifestConversion` in `@opengeni/github` returns the App settings from a manifest conversion as name/value pairs.
  - The free OpenRouter default moves from `nvidia/nemotron-3-super-120b-a12b:free`, which OpenRouter no longer serves for free, to `nvidia/nemotron-3-ultra-550b-a55b:free`. The old product id stays accepted as an alias.
  - Settings search finds organization pages (such as Models) that the simplified settings rail hides, and the sign-up hint no longer refers to a "local stack".
  - `OPENGENI_ALLOWED_USER_EMAIL_DOMAINS` lets people at a company domain (an exact match) sign up once their address is verified, by Microsoft, Google or email verification. `OPENGENI_MANAGED_AUTH_SIGNUP_MICROSOFT_ONLY=true` creates new accounts only with Microsoft sign-in (refusals answer `403 SIGNUP_MICROSOFT_ONLY`, client config `signUpMicrosoftOnly`); the first account made with the setup code is unaffected. Both default off, are wired into the Helm chart and the VM Terraform roots, and leave hosted installs unchanged.
  - A self-hosted install can create its Slack app from inside Opengeni too. With `OPENGENI_SLACK_APP_MANIFEST_SETUP_ENABLED=true` (on in `values.self-host.yaml`, off on the VM stacks, which Slack can't reach) and no Slack app configured, a workspace admin who administers the organization sees "Create Slack app" on the Slack page. It opens Slack's create-from-manifest page with this install's manifest, or copies the manifest, and then names the settings to set. The SDK adds `getOpenGeniSlackAppSetup` (`GET /v1/workspaces/{workspaceId}/connections/slack-bot/app-setup`). `docs/self-hosting.md` gains a Slack section. Hosted installs are unchanged.

- 8397eb4: Agents can send Slack direct messages to people as the workspace bot: `slack_bot_prepare_message` accepts a person's user ID as `channelId` and refuses bots, deactivated people and people outside the bot's Slack workspace; sending opens the bot's direct message and posts through the same post ledger, so retries never double-post. New direct messages link back to the sending chat. New chats also get `slack_bot_list_users` by default, so they can find the person to message.
- ab0d8c2: A person's reply in the thread of a Slack direct message an agent sent as the workspace bot now reaches the chat that sent it, under that chat's usual Slack authority; only the person messaged can reply into it, a refused reply says so in the thread, and a reply that arrives before the send has recorded its thread waits for it. Images on a reply into the person's own Only-me chat stay private to them. The bot-send approval card names the person being messaged. Agents can read a direct message only if their chat started there, or the thread of a direct message the chat sent, which `slack_bot_thread_replies` reads by the person's user ID.
- 23de966: Self-hosted deployments can send every Opengeni email (invitations, verification, password reset and notices) through their own SMTP relay instead of Resend: set `OPENGENI_MANAGED_EMAIL_DELIVERY=smtp` with `OPENGENI_SMTP_HOST` and `OPENGENI_EMAIL_FROM`. TLS is required and the relay's certificate verified by default (implicit TLS or STARTTLS, with an optional private CA); an unencrypted relay needs an explicit opt-in and cannot use a password. SMTP has no idempotency key, so a send whose outcome is unknown is never repeated automatically: the invitation shows that it needs checking against the relay's log. Resend stays the default and is unchanged.
- 3d4986c: The workspace list can be read in pages. `GET /v1/workspaces?view=page&limit=&cursor=` returns `{ workspaces, nextCursor }` with at most `limit` workspaces (default 100; a limit above 200 returns 200), newest first, and reads only that page's workspaces, so the request no longer grows with how many workspaces the caller has. A `limit` or `cursor` alone also selects the page view. Without any of them the route still returns the complete array.

  - SDK: `listWorkspacesPage({ limit, cursor })` returns one page; an older API's historical array comes back as a single last page. `listWorkspaces()` still reads the complete list in one request.
  - `WorkspaceListPage` is exported from `@opengeni/contracts` and `@opengeni/sdk`.
  - Database: rolling migrations 1893 (a concurrent index on workspaces by organization and creation time) and 1917 (`opengeni_private.list_organization_workspace_page_v1`, created without a runtime grant). Until a later release grants it, an organization key's pages each read the organization's workspace inventory.

### Patch Changes

- f073941: On managed sandboxes the Codemode bearer file now belongs to one turn attempt instead of one chat. Every command a turn runs names that attempt's own file in `OPENGENI_CODEMODE_TOKEN_FILE`, and the attempt seeds and renews only that file. A process left running keeps its own attempt's bearer after the attempt ends, so its Codemode calls get the `agent_attempt_caller_stale` refusal instead of following whichever turn wrote last; this matches Connected Machines, where each command already receives its own attempt's bearer. Files of other attempts are removed once their bearer has expired (65 minutes without a write). Commands a person runs through the app (terminal, file and Git operations) name no bearer file, like the box's terminal server.

  - `codemodeTokenFileForSession(manifestFile, sessionId)` is replaced by `codemodeTokenFileForAttempt(manifestFile, { sessionId, attemptId })`, and `codemodeTokenFileFromEnvironment` takes the same `{ sessionId, attemptId }` owner.
  - `buildOpenGeniAgent` requires `codemodeTokenAttemptId` together with `codemodeTokenSeed` and `codemodeTokenSessionId`.

- c5a00a6: Azure Monitor alerts can start automations without a hand-written webhook format. `WEBHOOK_FORMAT_PRESETS` has `azure-monitor`, which reads the Azure Monitor common alert schema that metric, log search and activity log alerts share. An action group's webhook can't sign, so the preset uses the `url_token` scheme: the person adds a secret of their own to the URL they give the action group and pastes the same secret into the source. The event type is the alert's monitor condition, `Fired` or `Resolved`; an alert in one state runs automations once however often Azure sends it, and its resolution is a separate event. The whole alert is the event's data, so conditions match fields such as `data.data.essentials.severity`, and the source's event-type catalog lists both types with those fields.

  "Add a source" and an agent's Add trigger offer Azure Monitor by name, and agents add it with `event_sources_create_webhook` and `preset: "azure-monitor"`. `@opengeni/react/automations` adds the `azure-monitor` event source choice and `eventSourceChoiceSecretIsOwn(choice)`, and `PastedWebhookSetup` gains an optional `ownSecret` for an app that shows no secret to paste back, so the console no longer says such an app "shows" one. `EventTypeFamily` and `EVENT_TYPE_NAMES` gain `azure-monitor` ("Alert fired", "Alert resolved"). A source waiting for its URL secret names the app in its reason. No migration: the preset's name fits what a stored format's `preset` already allows, so servers and workers from before it read these sources unchanged.

- 5a0d37d: OAuth refresh is now bound to the connection's client registration. Each OAuth connection records which client it refreshes with (new column `connections.oauth_client`, migration 1886): a client the deployment configures, by key, or the connection's own client. A configured client's secret, auth method and token endpoint come from settings and that binding only, so rotating a configured client secret (Slack, Microsoft Dynamics, Fiken, `OPENGENI_INTEGRATIONS_OAUTH_CLIENTS_JSON` entries) now takes effect without reconnecting. A stored client ID alone no longer selects a configured client. Connect flows still write the earlier copy of a configured client's secret so that the previous release keeps refreshing during a rolling update; refresh no longer reads it, and the next release stops writing it.

  After the release has fully rolled out, run `bun run db:backfill-connection-oauth-clients` (counts only) and then with `-- --apply` to record the binding for existing connections and remove the configured secrets copied into them; run it again after the release that stops writing the copy. See "Which client a refresh uses" in docs/remote-mcp-credentials.md.

- 8f6b52a: Cancel in-flight database reads when the caller disconnects from a session list or replaces a session search, so superseded requests stop occupying database connections.
- 35cec06: Add `GET /v1/workspaces/:workspaceId/sessions/:sessionId/details` and `client.getSessionDetails(workspaceId, sessionId)`: a cheap summary of a chat for its Details panel, from stored data and without model calls. It returns the context in use (`usedTokens`, `windowTokens`, `compactAtTokens` and `parts` by kind, summing to `usedTokens`), the chat's connectors and how many need reconnecting, the instruction layers applied, and the Knowledge scopes the chat can search. Values the server cannot know are null. The worker now records a small content-free summary of each model request with that call's usage (migration 1943), so the read takes one small row and never loads the captured request.
- 2d4bdd5: A connection card's button now says only what it does ("Connect", "Reconnect"), since the card's title already names the service; its accessible name keeps the full "Connect <name>".

  Connection cards no longer flash a step that isn't needed, and a chat no longer says it is waiting on you after its connection is done. A card for a server the agent asked to add shows that server's connection card from the first paint when the server is already in the workspace, and a quiet "Checking connection…" while that isn't known yet, instead of "Review server" before turning Connected. A card that finds its setup already finished when it loads (finished in the system browser after the card closed, in another window or on another device) now settles its chat's wait, so the chat stops reading "Waiting on you". The capability continuation request takes an optional `alreadyDone` for this; the server settles only that chat, and only for the person the card asked.

- a766240: Loading older history in a long chat is fast again. A conversation-first events page (step types excluded, presented tool calls kept) used to walk the session's sequence index backwards and fetch every skipped tool-call step from the table, so sessions with tens of thousands of steps took tens of seconds per page. The page now reads conversation rows from a small partial index, `session_events_conversation_page_idx` (migration 1944, built concurrently after release), and presented tool calls from the existing tool-name index, so a page costs about the rows it returns. The events route also cancels its database statement and answers 499 when the client disconnects.
- afed13a: Opengeni's own tools now count a call they refuse as designed as `outcome="rejected"` in `opengeni_mcp_tool_calls_total`, not only a refusal of the caller's arguments. That covers refusals the current state causes (a session whose goal is already active, a recipient who turned notices off, a caller whose turn was replaced, a stale goal revision, a reused operation key, a full task-note tree, an archived session) and an ID that names nothing (API 404/410). Such calls no longer page through `OpenGeniMcpToolFailureRatio`. Missing configuration, unavailable dependencies, missing grants, unknown outcomes and unexpected errors still count as failures; a bare 409 is not treated as a refusal. The classification happens in one place, the shared first-party MCP server, so the files and docs servers follow it too. The result text and `isError` the caller sees are unchanged; the mark is the existing `_meta["opengeni/argumentRejected"]`, which every worker version already reads and removes.
- 3bff237: Two more deployment settings let a self-hosted deployment run with a closed egress list. `OPENGENI_PUBLIC_SKILL_SOURCES_ENABLED=false` stops public Skill search and import: the API and workers never contact `skills.sh` or `api.github.com`, the search, preview and install routes answer 404 with the reason, the agent tools and `skills_sync` refuse a public source, the web app hides the public catalog and the import from a URL, and `/v1/config/client` reports the new optional `publicSkillSources: false`. Skills uploaded directly and the built-in library keep working. `OPENGENI_REMOTE_IMAGE_FETCH_ENABLED=false` stops the API fetching images from other hosts for the console: the image proxy and the sidebar link icon route answer 404 without fetching, an icon a custom MCP server names by URL is not requested, the web app shows its own fallback without asking, and `/v1/config/client` reports the new optional `remoteImageFetch: false`. The console's image policy is unchanged, so the browser does not load those images directly either. Both default to `true`, so nothing changes unless an operator sets them.
- 7a982a4: Two deployment settings let a self-hosted deployment run with a closed egress list. `OPENGENI_MCP_REGISTRY_DISCOVERY_ENABLED=false` stops the public MCP registry search: the discovery route answers an empty list without contacting `registry.modelcontextprotocol.io`, the web app stops offering the search, and `/v1/config/client` reports the new optional `mcpRegistryDiscovery: false`. `OPENGENI_DESKTOP_RELEASE_LOOKUP_ENABLED=false` stops the API asking GitHub for the newest desktop release: a pinned `OPENGENI_DESKTOP_STABLE_VERSION` is still served, and without one the `/desktop` routes answer 404, `/v1/config/client` reports the new optional `desktopDownloads: false`, and the web app stops offering desktop downloads. Both default to `true`, so nothing changes unless an operator sets them.
- 2766b61: The generic connection update refuses changes to an existing Fiken, 1Password or personal GitHub connection; those change only through their own connect flows (renames still work).
- fa0866b: Build each sandbox admission's compute policy once, with every bound required. `acquireLease` takes `computePolicy` (from `sandboxComputePolicy(settings)`, or the named `"unbounded_test_fixture"` opt-out) in place of the separate `sandboxPlanLimits`, `subscriptionPlansEnabled` and `sandboxFleetLimits` fields, so leaving one out can no longer mean "no limit". The spawner result now carries a `createAdmission`, and `establishSandboxSessionFromEnvelope` requires it for `create-or-restore` (it replaces `createIdentity`), so only the holder lease admission elected can create a provider box. A deployment that configures subscription plans, plan limits or fleet limits must enable `OPENGENI_SANDBOX_OWNERSHIP_ENABLED`: startup refuses that configuration otherwise, because the unowned per-run path creates boxes outside any lease.
- 096b167: Saved secret values no longer come back to the agent in tool output. When a chat uses a saved secret, its exact value (and its JSON-escaped, URL-encoded and base64 forms) in command output (including what a Codemode program prints), file reads, browser and connector results and tool errors is replaced with `[redacted secret: Item/field]` before the result is stored or sent to the model. Values shorter than 8 characters, usernames, URLs and one-time codes are left as they are, and `secret_get` still returns the value when asked for it. Redacting command output as it is stored for the timeline is off by default for this release; turn it on with `OPENGENI_STORED_COMMAND_OUTPUT_REDACTION_ENABLED=true` once no older release runs.
- ddbba18: A self-hosted deployment without `OPENGENI_PUBLIC_BASE_URL` no longer hands out Connected Machine commands that point at the hosted Opengeni service. The install scripts it serves (`/install.sh`, `/install.ps1`) default to the address the request reached, and the `connected_machine_enroll_token` and `sandbox_provision` tools refuse with a message naming the setting instead of returning a command for `app.opengeni.ai`. Deployments that set the public base URL behave as before. The control worker also says once which endpoint Knowledge text is embedded by, and its warning for a missing embedding credential now names the settings to set. With Azure OpenAI as the built-in chat provider signed in without a key (managed, workload or deployment identity) and no embedding settings, document embeddings are now unavailable instead of sending text that Azure could only refuse.
- 3b66823: A person's own Chrome no longer reads as connected after its computer has gone away, and an agent that can't reach it, or a computer listed on the Connected Machine card, now gets the way to fix it or reach it.

  - A Chrome profile is connected only while the computer it is on is connected. A computer that stopped without saying goodbye (turned off, reinstalled, its connection lost) used to leave its profiles "connected" with their tabs, for days, in discovery and in `GET /v1/attached-browsers`. They now read disconnected from when its connection ended, and connected again as soon as it is back; nothing is rewritten. Its bridge shows offline as before. A computer enrolled in two workspaces lists its profile as the copy that opening it by id uses, so a live shared copy no longer stands in for an expired personal one. Open browser lists reread their profiles' state every 20 seconds while the page is visible, so both a lease running out and the computer coming back show within that time. Ending a session whose machine's lease only ran out still tears it down on that machine as before; only a recorded disconnect or a removed machine counts as gone.
  - A person's own computer that is set up again (a reinstall, or its agent enrolled anew) gets a new enrollment while the old one stays, offline, until they remove it. Its Chrome profile keeps its id, but when it announced itself to the new enrollment it was refused as "already owned by another active enrollment", so it stayed on the old, unreachable machine. It now moves to the new enrollment when the old one is offline and both are the same person's own machines (personal scope, same organization membership). A connected machine, or anyone else's or a workspace machine, keeps its profiles as before, and so does one whose lease renewal is in flight. Migration 1919 widens the database guard on that move to match and keeps its search path pinned with `pg_temp` last.
  - Opening or using a person's Chrome whose profile is disconnected or whose computer is offline now refuses with HTTP 409 and the new error code `attached_browser_unavailable` (added to `ErrorCode` in `@opengeni/contracts`), with a message that says the person reconnects it on that computer. An agent's tool that gets it posts the Chrome setup card and tells the agent so, as it already did when no profile was connected at all. Before, it was a bare `conflict`: "Attached browser machine is unavailable".
  - The Connected Machine card's result tells the agent, for each listed computer it can reach now, the placement that opens it (`computer_open` or `browser_open` with `{"kind":"connected_machine","sandboxId":...}`), and that this chat then runs there. A computer set up again under the same name leaves an older entry offline; the result names each such name once, so the agent no longer sees the same computer twice.

- a5d5664: Organization admins can now turn the unusual-spend alert on or off, not only owners. `PUT /v1/billing/alerts` with only `unusualSpendAlertsEnabled` accepts the same organization-administration authority as other organization settings (`account:admin`, or an owner or admin session); a request that changes `lowBalanceThresholdMicros` still needs `billing:manage`. The settings page enables the switch for admins and leaves the threshold read-only.
- 2882ee9: Email verification and organization setup links can no longer be forged by anyone holding a copy of the Better Auth secret.

  - A verification link only verifies an account with a stored password, because the link is bound to that password's hash. A link for an account without a password is refused like an invalid one, and no verification email is sent to such an account.
  - Organization setup links are now also signed over a random key that each delivery stores in the database. Delivery and invitation ids, which organization admins can see, are no longer enough to build a working link. Links already sent keep working.
  - `bun run db:sweep-organization-retention` loads in the API image again: it now builds like the API process, so its image library resolves from the API runtime. The image build now imports every bundled command, so a command that can't load fails the build. `db:assert-runtime-posture` no longer runs when merely imported.

- b623a30: Deleting a workspace now removes its data outside Postgres reliably. The deletion transaction records each Site SQL database, Site Data file and stored app package file in a new `workspace_deletion_cleanup_outbox` table (migration 1908, rolling), and the API removes them right after the commit and retries any that fail until they are gone, instead of trying once and only logging failures. Stored files are recorded even while object storage is not configured, and removed once it is. Each stored-file removal is bounded, a retry pass shares one time limit across workspaces, and stopping the API abandons removals in flight and releases their records, so an object store that does not answer delays only its own records and never shutdown. A Site SQL database counts as removed only when the Site gateway confirms that every copy is erased, including its earlier (pre-EU) copy: the gateway now answers a reset or rebuild with `SITE_DB_LEGACY_ERASE_HEADER` (`x-og-site-db-legacy-erase: erased` or `pending`), and anything else is retried, so deploy the Site gateway with or before the API. Each API replica runs the retry pump; no configuration is needed. See "Workspace deletion" in docs/site-data.md.

  An environment or vault value that is the empty string now decrypts again: an encrypted empty value was refused as malformed, so saving an empty field or file and reading or resolving it failed.

- 062843d: `ws` is now 8.23.0 (was 8.21.1), which fixes GHSA-37g9-w4hg-h9qr: a peer could exhaust memory by making `ws` queue automatic pong replies without limit.
- Updated dependencies [0c0b9a0]
- Updated dependencies [dd30ab6]
- Updated dependencies [5c2a4cc]
- Updated dependencies [548c7ae]
- Updated dependencies [f26c15a]
- Updated dependencies [4fda5d2]
- Updated dependencies [f073941]
- Updated dependencies [424ac05]
- Updated dependencies [c5a00a6]
- Updated dependencies [de9c5ad]
- Updated dependencies [5a0d37d]
- Updated dependencies [708137a]
- Updated dependencies [35cec06]
- Updated dependencies [e04f06b]
- Updated dependencies [d715ccd]
- Updated dependencies [f9a27de]
- Updated dependencies [a69cd98]
- Updated dependencies [9ffd844]
- Updated dependencies [f19ce96]
- Updated dependencies [2d4bdd5]
- Updated dependencies [b0080ef]
- Updated dependencies [594b996]
- Updated dependencies [a766240]
- Updated dependencies [92930e6]
- Updated dependencies [b2ab0ae]
- Updated dependencies [b0c8da1]
- Updated dependencies [66a28db]
- Updated dependencies [f26c15a]
- Updated dependencies [87623c4]
- Updated dependencies [5d37061]
- Updated dependencies [d7731b7]
- Updated dependencies [17e669e]
- Updated dependencies [4ca4974]
- Updated dependencies [5dedc89]
- Updated dependencies [845d1f0]
- Updated dependencies [26600c1]
- Updated dependencies [57b4c48]
- Updated dependencies [6a78610]
- Updated dependencies [0b2aac1]
- Updated dependencies [3bff237]
- Updated dependencies [7a982a4]
- Updated dependencies [d950066]
- Updated dependencies [01ca9c3]
- Updated dependencies [a7f4851]
- Updated dependencies [b5244bb]
- Updated dependencies [b3a3de3]
- Updated dependencies [91630b3]
- Updated dependencies [967a523]
- Updated dependencies [ad6813e]
- Updated dependencies [9c839d3]
- Updated dependencies [a5b202d]
- Updated dependencies [fa0866b]
- Updated dependencies [56e03d6]
- Updated dependencies [749d0ed]
- Updated dependencies [580f8b7]
- Updated dependencies [5d2c26a]
- Updated dependencies [096b167]
- Updated dependencies [ddbba18]
- Updated dependencies [8a877ea]
- Updated dependencies [634f78c]
- Updated dependencies [6aa4a07]
- Updated dependencies [9737669]
- Updated dependencies [e3095ae]
- Updated dependencies [e9e310a]
- Updated dependencies [21d4bbf]
- Updated dependencies [8397eb4]
- Updated dependencies [ab0d8c2]
- Updated dependencies [23de966]
- Updated dependencies [3b66823]
- Updated dependencies [d28199f]
- Updated dependencies [fca0257]
- Updated dependencies [b68265e]
- Updated dependencies [a5df33a]
- Updated dependencies [e700b61]
- Updated dependencies [2882ee9]
- Updated dependencies [1d542d2]
- Updated dependencies [6d14672]
- Updated dependencies [cca5130]
- Updated dependencies [b623a30]
- Updated dependencies [3d4986c]
- Updated dependencies [062843d]
- Updated dependencies [fd4c5e3]
  - @opengeni/config@6.48.0
  - @opengeni/contracts@6.48.0
  - @opengeni/core@6.48.0
  - @opengeni/github@6.48.0
  - @opengeni/observability@6.48.0
  - @opengeni/runtime@6.48.0
  - @opengeni/db@6.48.0
  - @opengeni/codemode@6.48.0
  - @opengeni/events@6.48.0
  - @opengeni/agent-proto@6.48.0
  - @opengeni/network@6.48.0
  - @opengeni/vaults@6.48.0
  - @opengeni/documents@6.48.0
  - @opengeni/codex@6.48.0
  - @opengeni/storage@6.48.0
  - @opengeni/artifact-tool@6.48.0
  - @opengeni/capabilities@6.48.0
  - @opengeni/decisions@6.48.0
  - @opengeni/interaction@6.48.0
  - @opengeni/tool-gateway@6.48.0
  - @opengeni/vaults-bitwarden@6.48.0
  - @opengeni/vaults-keeper@6.48.0
  - @opengeni/vaults-onepassword@6.48.0
  - @opengeni/vaults-protonpass@6.48.0
  - @opengeni/xai-subscription@6.48.0

## 6.47.0

### Patch Changes

- Updated dependencies [13920cb]
- Updated dependencies [bb9580e]
  - @opengeni/db@6.47.0
  - @opengeni/contracts@6.47.0
  - @opengeni/core@6.47.0
  - @opengeni/documents@6.47.0
  - @opengeni/events@6.47.0
  - @opengeni/artifact-tool@6.47.0
  - @opengeni/capabilities@6.47.0
  - @opengeni/codemode@6.47.0
  - @opengeni/codex@6.47.0
  - @opengeni/config@6.47.0
  - @opengeni/decisions@6.47.0
  - @opengeni/github@6.47.0
  - @opengeni/interaction@6.47.0
  - @opengeni/observability@6.47.0
  - @opengeni/runtime@6.47.0
  - @opengeni/storage@6.47.0
  - @opengeni/tool-gateway@6.47.0
  - @opengeni/vaults@6.47.0
  - @opengeni/vaults-bitwarden@6.47.0
  - @opengeni/vaults-keeper@6.47.0
  - @opengeni/vaults-onepassword@6.47.0
  - @opengeni/vaults-protonpass@6.47.0
  - @opengeni/agent-proto@6.47.0
  - @opengeni/network@6.47.0
  - @opengeni/xai-subscription@6.47.0

## 6.46.1

### Patch Changes

- a33cfa9: Let chat cards connect a different account when a previous connection was revoked, without moving the old integration or changing another account's permissions. When repairing a particular account, prefill it at sign-in where possible and name it if the wrong account was selected.
- Updated dependencies [a33cfa9]
- Updated dependencies [cbfb8a7]
- Updated dependencies [60be8ac]
  - @opengeni/contracts@6.46.1
  - @opengeni/db@6.46.1
  - @opengeni/core@6.46.1
  - @opengeni/observability@6.46.1
  - @opengeni/artifact-tool@6.46.1
  - @opengeni/capabilities@6.46.1
  - @opengeni/codemode@6.46.1
  - @opengeni/codex@6.46.1
  - @opengeni/config@6.46.1
  - @opengeni/decisions@6.46.1
  - @opengeni/documents@6.46.1
  - @opengeni/events@6.46.1
  - @opengeni/github@6.46.1
  - @opengeni/interaction@6.46.1
  - @opengeni/runtime@6.46.1
  - @opengeni/storage@6.46.1
  - @opengeni/tool-gateway@6.46.1
  - @opengeni/vaults@6.46.1
  - @opengeni/vaults-bitwarden@6.46.1
  - @opengeni/vaults-keeper@6.46.1
  - @opengeni/vaults-onepassword@6.46.1
  - @opengeni/vaults-protonpass@6.46.1
  - @opengeni/agent-proto@6.46.1
  - @opengeni/network@6.46.1
  - @opengeni/xai-subscription@6.46.1

## 6.46.0

### Minor Changes

- 3b5a4e9: Documents and presentations download as DOCX and PPTX. The artifact materializer now exports every editable artifact type: documents through the DOCX codec and presentations through the PPTX writer, each re-imported and compared with the source before the file is kept (for presentations, every element's kind, position, turn, text and chart numbers, in paint order). Presentation images export as placeholder frames, since media bytes live outside the snapshot. A deck the PPTX writer would silently change (a table or chart turned or mirrored by its group, a chart with no series, a pie with several series, a bubble without a positive size, or a scatter or bubble chart whose series have their own X values) fails to export instead. Document and presentation export jobs, whose sources carry no CRDT versions, are now claimed and checked against the kernel's per-type versions (an additive `modalityVersions` in the materializer identity; older kernels still serve spreadsheets only). A claimed job a worker can't read is left for another worker instead of failing the rest of its batch. Materializer children keep the JIT on under their address-space limit, so large exports no longer run in the interpreter.

  Editable artifact results and artifact catalog items gain an optional `exportFormats` list: the formats a download of that artifact can produce on this deployment. It is empty when the deployment has no materializer or the artifact is archived, and absent from older servers. The editor view and the mobile artifact menu offer Download only when the server lists the artifact's format.

- aa863a7: Documents and presentations also download as PDF where the deployment converts them. The materializer makes and verifies the DOCX or PPTX as before; a control worker then converts that exact file to PDF with the LibreOffice already in the worker image, one conversion at a time, in a fresh directory and profile, with no macros or network, kernel resource limits and a wall timeout. A failed source, a file that references anything outside its package, and a conversion that fails, runs too long or grows too large fail the export at once; only infrastructure errors retry, a bounded number of times. `pdf` appears in `exportFormats` only where `OPENGENI_ARTIFACT_PDF_CONVERSION_DEPLOYED` is set (Helm sets it with the materializer and workers), so older servers and deployments without the step are unchanged.

  `exportEditableArtifact` accepts `format: "pdf"` (with a seven-minute default deadline, `EDITABLE_ARTIFACT_PDF_EXPORT_DEADLINE_MS`). `EditableArtifactView` accepts `exportArtifact(opened, format, signal)`; with it, Download in a document or presentation opens a small menu with the Office format and PDF whenever the server lists PDF, and stays one click otherwise. `downloadArtifact` keeps working and offers only the Office format. The worker image now runs `tini` as PID 1, so exited LibreOffice helper processes are reaped.

- 92a123a: People can choose their own look under Settings → Preferences → Appearance: light, dark or system mode, and a theme for each mode (a preset — Opengeni, Slate, Sand, Sage or High contrast — with their own accent, background and foreground colors from a color picker), the interface font (curated faces or a font installed on the device), and under Advanced the code font and text size. Themes can be copied and imported as a short string. Choices apply at once across the whole app through the design tokens; every combination keeps text, controls, status, error and link colors at readable contrast (custom colors are adjusted when needed and the page says so), and Reset returns to today's look, which stays the default. Signed-in people get the same look on every device: `GET` and `PUT /v1/me/appearance` (SDK `getAppearance` and `updateAppearance`) store it on their account. The React package adds `ColorPicker`, `ColorField` and the thumbnail `SwatchGroup`.
- fe60567: A product's end users are no longer listed as organization members. The users an embedding product manages through the API (`external_user:` subjects from `asUser` or an external member add) keep their organization membership for their workspaces and lifecycle, but `GET /v1/organizations/:organizationId/members` now leaves them out (migration 1716), so the People and Console Members pages show only people and invitations, and its 1000-member bound no longer counts them. Seats, member names and people pickers already counted people only; the workspace access picker, the machine owner picker and the inbox's shared-workspace check now do too.

  Owners and admins find them on a new Product users tab, shown once the organization has any: one page at a time from `GET /v1/organizations/:organizationId/product-users` (`listOrganizationProductUsers` in the SDK), ordered by the product's source and then name, with search over name, email, the product's id and source. Each row shows the name the product sent, else its email or id, the product's source and the user's shared workspaces, and can be suspended, restored or removed through the existing member update. A user whose label write failed is still named by their identity. Existing memberships need no backfill: the subject decides.

### Patch Changes

- afc0654: A command for a compute sandbox whose host has no room to wake it no longer waits out its start timeout: the host answers at once, and Opengeni wakes the sandbox on a host with room and sends the command again. The event bus request connection now sends request headers with resent deliveries too, and its `RequestReply` gains an optional `resent` flag.

  One compute sandbox can no longer end the agent link of every sandbox on its host: the gateway refuses an operation whose fields are out of bounds, such as a malformed header, for that sandbox's session alone, and the host refuses it before forwarding it.

- f2a57ca: One sandbox can no longer end its whole host's link to the compute gateway. The gateway now applies each session's frames as they arrive instead of queueing every frame behind any open or close in flight, lets opens and closes take turns across sandboxes (at most 4 waiting opens per sandbox), and gives each session a bounded, byte-fair share of what waits to be sent to a slow host (per session, per link and per gateway). A session's subscriptions to one subject share one NATS subscription, and a session holds at most 16 wildcard or queue-group subscriptions, so one publish cannot be multiplied through the gateway's shared NATS connection. A session that floods frames while opening, or whose messages outgrow its share, is ended `lost` and opened again by its host, after a growing cool-down if it repeats; the link and every other sandbox's in-flight requests are unaffected. The link protocol is unchanged.
- f75bb3b: An agent can now show the Connect card for a source that a turn's notice or tool discovery names as having no signed-in account, by the source's own id, with or without capability_catalog_search. Signing in again to an account that already has an integration no longer adds a second instance of it.
- ca7f76b: A provider sign-in for a built-in integration now asks only for the permissions of the integration being connected and of the integrations already bound to that account (while the workspace still offers them), never for the account's leftover historical grants. Both the sign-in and the Microsoft administrator approval link are cut from the same set of offered integrations, so a sign-in after an administrator approved the link no longer lands on "Need admin approval" again. Microsoft and Google tokens keep reporting every permission the account still holds, so other integrations on the account keep their access.
- ee74e44: Connecting a service on a provider account no longer finishes without saving anything. Reconnecting a service whose account row was revoked as a duplicate of an account another live row now holds continues on that live row: the account is updated, the service is bound to it and the attempt completes, instead of colliding with the live row. A provider sign-in callback that claimed a connect attempt and then fails now ends that attempt failed with the reason and logs it, instead of redirecting as if it had finished while leaving the attempt waiting.
- 1ebd49e: An Opengeni workspace connected to another Opengeni deployment's MCP (for example staging connected to production) now loads its tools. The runtime marks every request to Opengeni with a signed calling-workspace header, and the receiving deployment treated it as one of its own workspaces: it found nothing and answered every request, including `initialize`, with a retryable `503`. A proof this deployment can't open, or one naming a workspace whose organization isn't here either, now means what no header means: an outside client, which the connection's own credential governs. The EU-only checks for this deployment's own workspaces are unchanged and still fail closed, including for a workspace it has deleted; an expired proof it signed is still refused with `403`. MCP OAuth consent treats another deployment's workspace the same way. When the check can't be made, the `503` now says what couldn't be confirmed (`details.code: "content_flow_unchecked"`) instead of a generic "temporarily unavailable".

  Connection settings now say when a connector's server answered connecting or loading its tools with an error, for example "Couldn’t load its tools: the server had a problem (HTTP 503)." and when it was last tried, instead of a plain Connected. Only the status is kept, never the server's text, and the next successful tool listing clears it.

- b47ff02: Agents can tell who recorded a meeting when the recorder is a product's end user. `meeting_read` named the recorder only for an Opengeni account, and `meetings_search` never did. Both now return `recordedBy` for every meeting whose recorder has a name: the name on their account or the `displayName` the embedding product sent for its end user, else their member name in the workspace, else that email. Next to it, `recordedById` is the recorder's stable person id: an account's user id, or the id the embedding product knows its end user by (prefixed with `<source>/` for a non-default source). `notify_user`'s `recipient`, `set_waiting_on`'s `person` and the call tools accept that same id, `notify_user` returns it as `recipientId`, `set_waiting_on` as `personId`, and the recipient retry list offers it; no tool shows the model a raw subject string. The new `readWorkspacePeople` and `workspacePersonId` in `@opengeni/db` resolve names and ids in one batch, and `personLabel` (notification and call labels) now uses them too. Notifications and calls from an end user now show the product's display name instead of "A teammate". Notifications and calls from an account show its name before the member name, which is usually the sign-up email.
- 9265b7c: `meeting_read` names who recorded a meeting for every subject Console names (a person, or a product's end user, through `readSubjectNames`), and adds `recordedByYou`.

  `meetings_search` results and `meeting_read` details add `named` right after `title`: true only when a person or a calendar event named the meeting, false while its title is a guess (the default, an app's, or the conversation's), as `recordingTitleSourceIsChosen` decides.

  `meeting_update` links a speaker named with a plain `name` to the one person in the meeting workspace's people directory with exactly that name (ignoring case and spacing, found by `recordingPeopleNamed`); with no match or several, it stays a plain name. Only the person who recorded a meeting may pass `visibility`, even the visibility it already has (`not_owner`). A name, sharing or speaker that is already as asked is not written again, and a call that changes nothing answers `updated: false`.

- 133c183: Agents acting as a person through Your GitHub can now push changes to `.github/workflows/*`. Connects and reconnects ask GitHub for `repo workflow`, set by the new `OPENGENI_GITHUB_PERSONAL_OAUTH_SCOPES` deployment setting (only `repo` and `workflow` are allowed, and `repo` is required; an invalid value logs a warning and asks for `repo` alone). Existing `repo`-only connections keep working. When GitHub refuses one of their pushes for a missing `workflow` scope, Git now shows a reconnect link that opens an "Allow workflow changes" action, and `github_connect_link` reports `workflowAccess` and `workflowAccessUrl`. Connection metadata records the granted scopes in `oauthScopes`; the `grantedScopes` authority stays `["repo"]`, so older releases keep accepting these connections during a rolling deploy. The Your GitHub OAuth state is now bound to the browser that started it, like other integration sign-ins.
- 92118df: Personal instructions: each person has their own short instruction text in a workspace, under Knowledge > Instructions > Personal. Only they can open or change it on the tab (row-level security on their own subject; admins can't read it there); people they share a chat with can see it in that chat. It reaches the turns they start, and the agents those chats start, as its own context item after the workspace's rules, which win on conflict (in a shared chat, each turn uses the instructions of the person who sent it). When the agent learns a lasting preference such as "write me shorter", it saves it there with `instruction_policy_save` and target `"personal"`, following the Instructions learning mode: Automatic applies it with an Undo card in chat, Review first leaves an Apply/Dismiss card, Off saves nothing. New SDK methods `getPersonalInstructions`, `savePersonalInstructions`, `listPersonalInstructionHistory`, `getPersonalInstructionChange` and `decidePersonalInstructionChange` back the tab and the card. Existing personal preference Skills are unchanged; a person can ask the agent to move one.

  Instruction edits no longer rewrite a running chat's prompt. A chat now pins the workspace agent identity and earlier-settings workspace instructions its system prompt was built with; an edit reaches it as a short note appended before its next message, and new chats use the new text. Prompt caching of running chats survives instruction changes.

- 8b2062e: Email verification links only verify an address; they never move an account to another one. A verification link carrying any claim Opengeni's own links don't (such as Better Auth's change-email `updateTo`) is refused with a 401, so holding the deployment's auth secret is no longer enough to take over an account.
- 8ba3032: Self-hosting fixes from running Claude on Amazon Bedrock on EKS.

  - When `OPENGENI_OPENAI_ALLOWED_MODELS` names any `bedrock/` model, Bedrock discovery no longer adds every model and inference profile in the region: it offers only the allowed and default models (and `OPENGENI_BEDROCK_MODELS`). Without a `bedrock/` entry, discovery behaves as before.
  - The "Use Opengeni credits" switch only applies where credits are billed (Stripe billing or managed usage limits). Deployments without credit billing no longer refuse the deployment's own models, images or video when it is off, and the model access settings hide the switch. `WorkspaceModelAccessPolicy` gains an optional `creditBilling` field.
  - Bedrock calls a person started are signed with the per-person attribution role, including chat titles, compaction without a resolved model and API model calls (including agent calls). Service, API-key and scheduled work with no person keeps the pod role.
  - Managed sign-in reads `sslmode=require` and `prefer` like libpq and the other database pools (encrypt without verifying the CA), so RDS no longer fails Google sign-in with a self-signed certificate error. `verify-ca` and `verify-full` still verify.
  - The Helm chart's API NetworkPolicy admits the release's worker pods, which call the API's built-in tool server on every turn. The platform NetworkPolicies select `worker-control`/`worker-turns` pods for NATS and Temporal and let Temporal's own services reach the frontend.
  - Packaged release and canary charts set `config.OPENGENI_DEPLOYMENT_REVISION` to their source commit, so the web bundle no longer reloads once per tab after a deploy. Generated deployment plans install every new release first without the application, so the first `--wait` no longer waits on pods that need the post-install migration; they do so only when a successful `helm list` shows no release, so a failed lookup stops the plan instead of draining a live install.
  - The OpenSandbox chart preparation verifies the assembled chart's file contents instead of tar/gzip bytes, so it reproduces on any machine.

- 1091e7b: `sessions_list` with `mineOnly: true` called from an agent's turn now keeps the chats of the person that turn acts for. It compared against the subject the worker signs agent calls with, so it returned no sessions for anyone.
- 80f797b: Integration sign-ins now send the provider only a short reference as their OAuth `state`. The full signed state (owner, browser binding, encrypted PKCE verifier, an external user's continuation, scopes, reconnect target) waits encrypted at rest for its normal 10 minutes and is read back by the callback, as the connector (MCP) sign-in already did. Before, the API-integration, Slack install, personal GitHub, social and Fiken sign-ins put the whole state in the authorize URL, which grew to several kilobytes for an embedded product's user reconnecting a Microsoft account, and Microsoft refused it ("AADSTS90015: Requested query string is too long"). CSRF binding, single use, expiry, the expected-principal check and the definition fingerprint are checked exactly as before, and the PKCE verifier no longer leaves the server. A full state issued before this change still completes. Each reference names its flow (`<flow>_oauth_reference`, MCP keeping `mcp_oauth_reference`), so the callback shared by MCP and provider sign-ins routes without reading the state back. During the rollout, a non-MCP sign-in started on a new replica whose callback lands on an old replica fails once and is started again.
- 1ecb386: While the session agent works on a voice request, the voice's one spoken acknowledgement stays neutral ("One moment", "Checking"). It no longer says how it understood the request or what will be done, such as "I'll pull in everything", because the agent may read it differently or ask a question instead; the voice describes the work only as the agent reports it.
- Updated dependencies [6e8b232]
- Updated dependencies [fe2f816]
- Updated dependencies [9b610ba]
- Updated dependencies [3b5a4e9]
- Updated dependencies [aa863a7]
- Updated dependencies [0d7ccc9]
- Updated dependencies [86538af]
- Updated dependencies [d303f4a]
- Updated dependencies [afc0654]
- Updated dependencies [e512907]
- Updated dependencies [a7bab35]
- Updated dependencies [e512907]
- Updated dependencies [ee74e44]
- Updated dependencies [bff72c2]
- Updated dependencies [b88d6a7]
- Updated dependencies [6bd83aa]
- Updated dependencies [de1f115]
- Updated dependencies [9c959f6]
- Updated dependencies [fef25c2]
- Updated dependencies [7b4cc45]
- Updated dependencies [d3122ae]
- Updated dependencies [239e9ea]
- Updated dependencies [b88d6a7]
- Updated dependencies [163a701]
- Updated dependencies [738ece6]
- Updated dependencies [6429a6e]
- Updated dependencies [d8ffc27]
- Updated dependencies [06336cd]
- Updated dependencies [03f8484]
- Updated dependencies [8e9173a]
- Updated dependencies [de638bb]
- Updated dependencies [b4865b5]
- Updated dependencies [1ebd49e]
- Updated dependencies [0e6be14]
- Updated dependencies [ab466be]
- Updated dependencies [b47ff02]
- Updated dependencies [9265b7c]
- Updated dependencies [12bfd00]
- Updated dependencies [bf249dd]
- Updated dependencies [641c896]
- Updated dependencies [8c7904f]
- Updated dependencies [8493e60]
- Updated dependencies [8f56247]
- Updated dependencies [92a123a]
- Updated dependencies [133c183]
- Updated dependencies [92118df]
- Updated dependencies [61ee612]
- Updated dependencies [fe60567]
- Updated dependencies [140d90c]
- Updated dependencies [8d971d0]
- Updated dependencies [1cb7489]
- Updated dependencies [0d50654]
- Updated dependencies [d6727ef]
- Updated dependencies [8ba3032]
- Updated dependencies [a4cfed2]
- Updated dependencies [ff2aa51]
- Updated dependencies [1091e7b]
- Updated dependencies [df619e3]
- Updated dependencies [fdbcdb4]
- Updated dependencies [11788d3]
- Updated dependencies [2f3e3c3]
- Updated dependencies [e18c080]
- Updated dependencies [0d5ea1f]
- Updated dependencies [94bba5b]
- Updated dependencies [9b610ba]
- Updated dependencies [9c77979]
  - @opengeni/contracts@6.46.0
  - @opengeni/db@6.46.0
  - @opengeni/runtime@6.46.0
  - @opengeni/artifact-tool@6.46.0
  - @opengeni/core@6.46.0
  - @opengeni/config@6.46.0
  - @opengeni/events@6.46.0
  - @opengeni/observability@6.46.0
  - @opengeni/capabilities@6.46.0
  - @opengeni/codemode@6.46.0
  - @opengeni/codex@6.46.0
  - @opengeni/decisions@6.46.0
  - @opengeni/documents@6.46.0
  - @opengeni/github@6.46.0
  - @opengeni/interaction@6.46.0
  - @opengeni/storage@6.46.0
  - @opengeni/tool-gateway@6.46.0
  - @opengeni/vaults@6.46.0
  - @opengeni/vaults-bitwarden@6.46.0
  - @opengeni/vaults-keeper@6.46.0
  - @opengeni/vaults-onepassword@6.46.0
  - @opengeni/vaults-protonpass@6.46.0
  - @opengeni/agent-proto@6.46.0
  - @opengeni/network@6.46.0
  - @opengeni/xai-subscription@6.46.0

## 6.45.1

### Patch Changes

- Updated dependencies [a4005ea]
- Updated dependencies [56810e5]
- Updated dependencies [33058b9]
  - @opengeni/runtime@6.45.1
  - @opengeni/core@6.45.1
  - @opengeni/contracts@6.45.1
  - @opengeni/config@6.45.1
  - @opengeni/artifact-tool@6.45.1
  - @opengeni/capabilities@6.45.1
  - @opengeni/codemode@6.45.1
  - @opengeni/codex@6.45.1
  - @opengeni/db@6.45.1
  - @opengeni/decisions@6.45.1
  - @opengeni/documents@6.45.1
  - @opengeni/events@6.45.1
  - @opengeni/github@6.45.1
  - @opengeni/interaction@6.45.1
  - @opengeni/observability@6.45.1
  - @opengeni/storage@6.45.1
  - @opengeni/tool-gateway@6.45.1
  - @opengeni/vaults@6.45.1
  - @opengeni/vaults-bitwarden@6.45.1
  - @opengeni/vaults-keeper@6.45.1
  - @opengeni/vaults-onepassword@6.45.1
  - @opengeni/vaults-protonpass@6.45.1
  - @opengeni/agent-proto@6.45.1
  - @opengeni/network@6.45.1
  - @opengeni/xai-subscription@6.45.1

## 6.45.0

### Patch Changes

- d57265a: Console pages open with less code. A Console session, agent and the Members or Usage pages no longer download the chat's code on first load (4.7 MB, 6.0 MB and 6.0 MB raw before; 2.7 to 2.8 MB now): the conversation hooks, model marks and models UI live in small shared chunks. The agent page still shows once its editor's code is in (about 1.4 MB gzip in all, against 1.8 MB before, one round trip later). A session's transcript code (about 0.6 MB gzip) downloads only for full review, beside the transcript's events; with metadata-only review it never downloads. The agent test chat loads after the page shows. The Console overview and API keys pages no longer load the YAML parser; agent export loads it when used. The build's eager-graph check and the byte budget now cover these pages.

  Idle delivery pumps cost the database less. The API's native push, Slack interaction and App Home, memory Slack and Temporal schedule cleanup pumps claimed every second on every replica. Inserts into their queues now hint on the API's existing LISTEN connection (migration 1709), so an idle pump backs off to one claim every 10 seconds and still starts new work as soon as it is queued, at most every 200 ms under a steady stream of hints. A retry a pump scheduled is claimed when it comes due. Slack thread answers keep their one-second claim while any Slack thread is open, since a chat's answer sends no hint; with no thread open that pump waits too, and a thread that opens hints it (migration 1711). While the listener is down pumps claim every second as before. The artifact materializer and outbox claims answer an empty queue from their claim indexes instead of planning the whole claim (migration 1710).

  Self-hosting: apply migrations 1709 and 1711 before running this API. Without 1709 nothing hints, so an idle pump claims queued work up to 10 seconds late; without 1711 the Slack answer pump simply keeps claiming every second.

- 9995fdc: Remove unused internal helpers. When Skills learning is off but workspace instructions can still be saved, the agent's standing-preference guidance now says "Review first saves the rule as pending" instead of "saves it". The worker and API images now check that their shared-library scan runs on every file, including a batch of one, and that it flags the Mesa GLX driver it is told to ignore.

  `opengeni-agent uninstall --purge` no longer claims to be "fully uninstalled": it names the binary it leaves for you (or `uninstall.sh`) to delete, and it no longer prints `systemctl` errors on hosts without systemd. When a re-install finds a running agent too old to restart itself, `install.sh` now says to restart it instead of to connect again.

  Adding a passkey to an account that already has the most it can hold (25) is now refused before the browser creates one, with the same "remove one before adding another" message the save step already gave, so the device no longer keeps a passkey the account refuses.

- 19ffd5f: Models that use the deployment's own identity, Amazon Bedrock (AWS IAM) and Azure OpenAI with an AD token, workload identity or managed identity, are now ready and selectable in the workspace model catalog and the model picker. Before, nothing ever marked their credential ready, so the catalog reported `credential_not_ready` and the composer showed "Connect a model". The credential is still acquired for each request, so a broken identity fails the turn with the provider's error instead of hiding the models.

  A deployment whose only models are on Amazon Bedrock can now run turns: the worker no longer needs an `OPENAI_API_KEY` to set up a Bedrock model, and the Bedrock provider's SDK client never sends a credential of its own. When Opengeni cannot get AWS credentials, the turn fails with "Amazon Bedrock could not get AWS credentials for this deployment (<AWS error name>)" instead of the AWS SDK's raw message; the full error stays in the logs.

  `@opengeni/core` and `@opengeni/api-router` no longer export `ModelCredentialReadinessObservation`, and `MODEL_CREDENTIAL_READINESS_OBSERVATION_MAX_AGE_MS` is renamed `MODEL_AVAILABILITY_OBSERVATION_MAX_AGE_MS`. The workspace model selection input drops `credentialReadinessObservations` (nothing supplied it) and renames `credentialReadinessMaxAgeMs` to `observationMaxAgeMs`, which governs provider-health observations. These are server-internal; the public API and SDK are unchanged.

- 88756d7: A turn reaches the model sooner. The Skill index, workspace governance and workspace layout are now frozen for the turn in one fenced transaction instead of three, with the same history items and turn receipts. The independent reads before the model request (Company Brain selection, the sandbox image and session MCP settings, hosted search records, the turn's system updates, and the optional sandbox recovery notices) now start together; each is still joined, and fails the turn, where it did before. Locally, with 2 ms between worker and database, a first turn reaches provider dispatch in 1,351 ms instead of 1,530 ms at the median, and a continuation in 1,503 ms instead of 1,668 ms.

  In Chromium, deleting or otherwise changing something whose answer has no content (204) no longer shows as a failed request (`net::ERR_ABORTED`): the empty response is read to its end instead of cancelled. If an HTTP/2 server sends such an answer and never ends it, the browser stops waiting after about a second, so the request and account switching are not held up.

  When several phone notifications in one batch must be retried, each is now retried when it comes due, instead of only the earliest one on time and the rest up to 10 seconds late.

- 1aa2a72: An idle API replica no longer queries the database every few seconds for webhook deliveries, automation events, app syncs, event subscriptions, account deletions and scheduled-task lifecycle work. Each write that makes that work due now hints with when it is due (migration 1714), and each pump sleeps until then, backing off to at most 1 minute (5 minutes for account deletion and scheduled-task lifecycle) while nothing is due. Webhook deliveries and automation events still go out as soon as they are due, typically within 0.3 s instead of up to the old 2 s poll; under steady webhook traffic each replica claims at most about every 0.5–0.75 s. Until migration 1714 has run, or while hints can't be heard, each pump keeps its old fixed interval, and it checks again every 10 minutes that its hint triggers are still installed. Session usage receipts don't hint. Migration 1714 also adds a reader of when each pump's work next comes due, withheld from the runtime for one release; once a later migration grants it, a pump that restarts or reconnects picks up work hinted while it wasn't listening when it comes due instead of at its idle cap. A new `opengeni_queue_pump_unhinted_work_total` counter counts idle passes that found work no hint announced. Measured against PostgreSQL, an idle replica's queries from these pumps fall from about 3.5 to 0.2 per second.
- 029cf46: The worker and API images are each about 200 MB smaller (65 MB compressed). Debian's ffmpeg pulls in Mesa's GPU driver stack through SDL and libGL, and its three largest libraries (Gallium, LLVM and Z3) are only ever loaded by GL/GBM drivers, which neither headless image uses. dpkg now leaves those files out while the packages stay installed, so ffmpeg and ffprobe keep exactly the same codecs, formats and filters, and the image build checks that every library and program still resolves what it links. The exclude is dropped again at the end of the install, so later package installs are complete. The sandbox image drops 69 MB (22 MB compressed) of Python bytecode that is never read: the Azure CLI's optimized (`-O`, `-OO`) copies and the bytecode of bundled libraries' own test suites. The desktop image drops the same Checkov test bytecode (12 MB, 4 MB compressed). Ordinary bytecode stays, because compiling on first use on a fresh box would slow the first `az`, pandas or checkov run by 1 to 5 seconds.
- Updated dependencies [e98213e]
- Updated dependencies [d0a2a24]
- Updated dependencies [d57265a]
- Updated dependencies [9995fdc]
- Updated dependencies [b507368]
- Updated dependencies [19ffd5f]
- Updated dependencies [031606f]
- Updated dependencies [88756d7]
- Updated dependencies [1aa2a72]
- Updated dependencies [1809c7c]
- Updated dependencies [507dd1f]
- Updated dependencies [f62bc67]
- Updated dependencies [465f69d]
- Updated dependencies [46ff2f1]
- Updated dependencies [462f8fb]
- Updated dependencies [37cfd0b]
  - @opengeni/config@6.45.0
  - @opengeni/runtime@6.45.0
  - @opengeni/db@6.45.0
  - @opengeni/core@6.45.0
  - @opengeni/network@6.45.0
  - @opengeni/artifact-tool@6.45.0
  - @opengeni/contracts@6.45.0
  - @opengeni/documents@6.45.0
  - @opengeni/github@6.45.0
  - @opengeni/storage@6.45.0
  - @opengeni/codemode@6.45.0
  - @opengeni/events@6.45.0
  - @opengeni/capabilities@6.45.0
  - @opengeni/codex@6.45.0
  - @opengeni/xai-subscription@6.45.0
  - @opengeni/decisions@6.45.0
  - @opengeni/interaction@6.45.0
  - @opengeni/observability@6.45.0
  - @opengeni/tool-gateway@6.45.0
  - @opengeni/vaults@6.45.0
  - @opengeni/vaults-bitwarden@6.45.0
  - @opengeni/vaults-keeper@6.45.0
  - @opengeni/vaults-onepassword@6.45.0
  - @opengeni/vaults-protonpass@6.45.0
  - @opengeni/agent-proto@6.45.0

## 6.44.0

### Patch Changes

- 639ec54: Re-running `install.sh` now restarts a running Connected Machine agent onto the new binary, whether systemd, launchd or a hand-run `opengeni-agent run` started it; an agent that wasn't running stays stopped. `opengeni-agent uninstall --purge` now removes the machine from each deployment it is connected to through the new install-key-signed `POST /v1/enrollments/remove`, always at the server each connection was made with (`--api-url` only narrows which), after stopping a hand-started agent. If a deployment can't be reached, the local uninstall still finishes and says to remove the machine on the Machines page.
- 65a7088: API refusals that used to be logged and counted as `rejectionReason=unclassified` now name the rule that refused them, without changing any response a client receives. Workspace-access refusals carry a typed reason (`workspace_grant_missing`, `organization_key_workspace_out_of_scope`, `external_workspace_grant_missing` and others), a non-member archiving or pinning a session reads `workspace_membership_required`, and routes that rethrow a domain refusal as an `HTTPException` pass it as `cause` so the domain error names the reason. Bodies without a reason fall back to the error the route threw, its class name for a 4xx, a status that explains itself (405, 413, 415, 429), and only then `unclassified`. The `HTTP request completed` log line for a refusal also carries `rejectionTargetKey` and `rejectionWorkspaceKey`, one-way keys of the request path and workspace, so a bulk script can be told from a retry loop; `bun run scripts/rejection-target-key.ts` computes them for a known target.

  Archiving and restoring a chat now needs only session control. A workspace or organization API key with `sessions:control` can archive and unarchive any chat in its workspace, as it can already message, pause or cancel one; before, archive also required a workspace membership, so service keys were always refused with 403 and service-only workspaces could not archive anything before the idle archive. A Personal workspace still takes its owner's verified proof, and pins and read state keep their membership check.

- da4e39d: Sign in with Microsoft, and Microsoft Entra ID single sign-on for organizations. "Continue with Microsoft" works for work, school and personal Microsoft accounts. In Organization settings > Security & data, an owner or admin connects the organization's Entra tenant (admin consent, no DNS step: domains come from Entra), picks the covered domains and turns single sign-on on; people at those domains then join as members when they sign in with Microsoft. Owners can turn on Require SSO, which ends other sign-ins for those domains and keeps the owner's password and passkey for emergencies. Microsoft re-checks each SSO person about daily; a person disabled in Entra is signed out, their MCP agents disconnected and their API keys paused. `ManagedSignInProvider` gains `"microsoft"`, and managed auth errors gain `sso_required`. See docs/entra-sso.md.
- e4ddb8a: An automation shared with the workspace that continues an Only me chat of its owner now runs on the owner's private events (such as their Only me meetings) in that chat, as the run's dispatch already allowed, instead of skipping them when it claims them. When an automation whose chat is shared leaves its owner's private events out, the owner now gets one notice on its chat per streak, naming no event and saying how to include them, instead of only a skipped run in its history.
- 0a255a8: Event triggers read as what happened instead of raw event types: "Meeting transcript ready" for `recording.transcript.ready`, "Pull request opened", "Email received", "Device key expired". The automation event picker, its picked events, automation rows and summaries, a chat's "waiting on" words, template and agent trigger hints, and an event source's event and delivery logs all use the names, and the picker finds events by their names, so searching "meeting" finds the transcript. The raw type stays on hover and in an event's details, and the picker shows it beside each name where a source has no names (MCP, hand-written webhooks). A chat's wait quotes the names ("Waiting for “Check finished” from GitHub"), acronyms keep their case mid-sentence, `recording.*` reads "Every meeting event", and This workspace's event summaries open with the same names ("Meeting transcript ready: Weekly sync"). Names come per source, so a hand-written webhook's `push` doesn't read as GitHub's; types no source names read as their words ("deployment_status.created" is "Deployment status created").

  `@opengeni/contracts/event-triggers` exports `EVENT_TYPE_NAMES`, `eventTypeName`, `eventTypePrefixName`, `eventTypeFamily` and `humanizeEventType`. `eventTypeLabel`, `eventTypesLabel` and `deliveryTitle` take an optional source, and `InboundEventRow` and `EventDeliveryRow` an optional `source` prop, whose kind picks the names. `eventTypesLabel` takes `{ quoted }`. `automationEventsPatch` gives the change a new event list makes, and `AutomationForm` takes `startsBlank`: in a blank new automation, picking the first event replaces the default schedule nobody touched, so "when a transcript is ready" doesn't also run every weekday, and removing it brings the schedule back; saved, duplicated and template automations keep theirs. An automation with events that keeps failing says when it runs again: at its next event, or its next scheduled time or event.

  This workspace's event source is described as chats, meetings, apps and usage, its meeting events say "meeting", and the picker offers a typed type for This workspace or Gmail, which send only what they list, only as a wildcard that covers a listed type. The event-triggers skill now says it covers events in this workspace (meetings, chats).

  An event source no longer shows "active" while every automation on it is blocked by a problem with the source (needs reconnecting, not answering, permission missing): reads, updates and agent tools show it blocked with that reason, and mark it `triggersBlocked: true` (a new optional field on `EventSource`), so pickers and templates still offer it, since fixing the source brings its automations back ("Send test event" stays hidden until it is active again). While an app isn't answering, its blocked source is checked less often the longer that lasts (up to 6 hours apart) instead of every 15 minutes forever; a block a person fixes, such as reconnecting, is still checked every 15 minutes, and saving the automation checks at once. This workspace's event summaries now open with the same plain names; an automation condition on `summary` that matched the older words ("Transcript ready") would need the new ones (none exist on staging or production).

  `event_sources_list` and `event_source_get` give an agent each shared payload field description once instead of repeating it on every event type, so This workspace's event types go from 18,594 to 9,411 characters with nothing lost.

- e2ede0b: The meeting's owner, or whoever asked for the transcript in progress, can transcribe it again with another model, for example a faster one. The version in progress fails as "superseded" (a `recording.transcript.failed` event with that code), its worker stops within seconds, aborting its provider requests and word alignment, and it can no longer save or be charged. Other members still get `transcript_pending`, as does a replace once the version is being charged and saved (marked in the new `finishing_at` column, migration 1705), so a charged transcript is always kept. When nobody chose a meeting model and the deployment's default can't run, a usable model that times its own words now comes before a text-only one such as a ChatGPT subscription when both are paid the same way (by the deployment, or by the workspace), so nobody moves onto credits; a workspace with both a ChatGPT subscription and its own ElevenLabs key now uses the key, billed by ElevenLabs. Opengeni places a text-only model's words on the worker's CPU, at about half the audio's length.
- 93ab3bf: A viewer attach whose caller went away by the time its holder exists (it cold-started the box, or the tab closed during stream setup) now releases that holder and answers 499, so the box can stop instead of staying warm until the viewer timeout.

  A viewer heartbeat now reads the chat's sandbox group, touches its holder and renews the lease in one database transaction, and takes the renewed lease from that write instead of reading it again (before: a full chat read, the heartbeat and a lease reread). A viewer attach that waits for a box another holder is still starting reads the lease every 100 ms for the first 10 seconds, where most starts finish, then once a second, and stops as soon as its request goes away, releasing its holder; requests that join a starting box through file and terminal operations read every 250 ms for the first 10 seconds, then once a second. `attachViewer` in the SDK takes an optional `signal`, and the session capabilities hook passes it, so switching chats or closing the panel frees a viewer still waiting on a starting box. Viewer refusals a wait can lift (a computer limit) are now retryable and name when to retry in `details.retryAfterSeconds` and `Retry-After`, as the sandbox route's compute refusals do; an exhausted monthly warm allowance names no retry time.

- d76584c: "This workspace" automations start right after a meeting transcript, chat or app fact is written instead of waiting for the next 15-second read. Migration 1706 sends a commit-time hint (`opengeni_workspace_facts`) per workspace when recording events or activity facts are inserted; the API hears it on its existing session-list LISTEN connection, wakes that workspace's listening feeds and reads them at once. While the hints are heard, feeds read on a 5-minute safety timer instead of every 15 seconds; without a LISTEN connection they keep the 15-second timer. A claimed feed's next read is its lease's end, so a fact written while the feed is being read moves it earlier and the feed is read again at once; a failing feed keeps its retry wait. `SessionListChangeSource` gains an optional `subscribeWorkspaceFacts`.
- Updated dependencies [639ec54]
- Updated dependencies [32b770d]
- Updated dependencies [65a7088]
- Updated dependencies [eb6c41f]
- Updated dependencies [c0355db]
- Updated dependencies [14ae944]
- Updated dependencies [c17019a]
- Updated dependencies [c033fa6]
- Updated dependencies [bf58405]
- Updated dependencies [b2df3ed]
- Updated dependencies [72cb5cf]
- Updated dependencies [67df924]
- Updated dependencies [16258de]
- Updated dependencies [da4e39d]
- Updated dependencies [939617c]
- Updated dependencies [e4ddb8a]
- Updated dependencies [0a255a8]
- Updated dependencies [e2ede0b]
- Updated dependencies [e54635a]
- Updated dependencies [7b12b21]
- Updated dependencies [8d995e6]
- Updated dependencies [8cefd06]
- Updated dependencies [09f96c5]
- Updated dependencies [5fb2505]
- Updated dependencies [ec3a005]
- Updated dependencies [93ab3bf]
- Updated dependencies [e2ede0b]
- Updated dependencies [d76584c]
- Updated dependencies [a390ce0]
  - @opengeni/contracts@6.44.0
  - @opengeni/runtime@6.44.0
  - @opengeni/core@6.44.0
  - @opengeni/db@6.44.0
  - @opengeni/observability@6.44.0
  - @opengeni/capabilities@6.44.0
  - @opengeni/network@6.44.0
  - @opengeni/config@6.44.0
  - @opengeni/github@6.44.0
  - @opengeni/xai-subscription@6.44.0
  - @opengeni/artifact-tool@6.44.0
  - @opengeni/codemode@6.44.0
  - @opengeni/codex@6.44.0
  - @opengeni/decisions@6.44.0
  - @opengeni/documents@6.44.0
  - @opengeni/events@6.44.0
  - @opengeni/interaction@6.44.0
  - @opengeni/storage@6.44.0
  - @opengeni/tool-gateway@6.44.0
  - @opengeni/vaults@6.44.0
  - @opengeni/vaults-bitwarden@6.44.0
  - @opengeni/vaults-keeper@6.44.0
  - @opengeni/vaults-onepassword@6.44.0
  - @opengeni/vaults-protonpass@6.44.0
  - @opengeni/agent-proto@6.44.0

## 6.43.0

### Minor Changes

- 2d054b6: Decisions can be about pictures. `POST /v1/workspaces/:workspaceId/decisions` and `client.decide` take optional named `assets` (`{ type: "image", format: "jpeg" | "png", dataBase64 }`), referred to by writing the asset's name in `input` or a question. Each image may be up to 4 MiB and a request's images up to 12 MiB in total, decoded. The OpenAI and OpenRouter-shaped decision adapters (including Azure AI Foundry decision models) send them on; a decision model that cannot read images answers 400 `unsupported_parameter` with `param: "assets"` before any provider call. Usage settles exactly as before, with image input counted in input tokens, and HTTP adapters now also read `prompt_tokens`/`completion_tokens` when a host reports usage under those names.
- 1450728: Embeddings. `POST /v1/workspaces/:workspaceId/embeddings` and `client.embed` take the OpenAI embeddings request (`model`, `input` as a string or up to 2,048 strings, optional `dimensions` and `encoding_format`, and a reporting-only `tenantLabel`) on an organization OpenAI model or Azure OpenAI embeddings deployment, and answer with the provider's response byte for byte, so vectors are never rounded or re-encoded. Organization custom models take `kind: "embedding"` (OpenAI and Azure OpenAI only), checked with an embeddings request and kept out of chat catalogs. Calls are admitted and settled like chat completions on the same model, with `tenantLabel` recorded on the usage; a chat model answers 400 `model_not_embedding`, provider rate limits answer 429 with the provider's `retry-after-ms` and `retry-after` passed on, provider refusals 400 and other failures 502. `text-embedding-3-large` and `text-embedding-3-small` get reviewed list rates.

### Patch Changes

- 982f99b: A managed email (sign-up verification, password reset, invitation, notice) that fails or has an unknown outcome now logs one structured error with its kind, errorClass, the provider's HTTP status and error name, and the sender domain, never the recipient, link, token or API key. Better Auth's error line now names the errorClass too. The API also warns at startup when `OPENGENI_RESEND_API_KEY` is set outside local/test while the sender is still the built-in default `Opengeni <auth@mail.opengeni.ai>`, which Resend refuses on any account that has not verified that domain; set `OPENGENI_EMAIL_FROM` to a sender on a domain verified in your Resend account. `DEFAULT_MANAGED_EMAIL_FROM` is exported from `@opengeni/config`.
- 6f063e3: Opengeni object links (`artifact:`, `sandbox:`, `session:`, `meeting:`) now reach a host's `renderLink` too, after `resolveLink`, with `target` (what the link names, such as `{ kind: "meeting", recordingId }`) and `resolution` (how the resolvers would open it, or `null`), so a host can draw a meeting or chat as its own chip. Returning `undefined` keeps Opengeni's drawing. A renderer that draws every link it is given now also draws object links: return `undefined` when `link.target` is set to keep the old behaviour.

  `meeting_update` is all or nothing: a refused speaker (such as an unknown `personId`) no longer leaves a new title or sharing saved.

- c3937d0: Voice calls no longer wait for the provider's voice configuration when a recently read copy exists. A copy past its five-minute freshness window (up to a day old) is used for the call while the same call refreshes it. If the provider refuses the call because that copy changed, the call is placed once more with the refreshed configuration.
- 9224269: Creating or editing a scheduled task no longer fails and undoes the saved task when Temporal is briefly unreachable (for example while its frontend restarts). The saved task stands, a durable reconciliation is queued, and the lifecycle pump installs the Temporal schedule as soon as Temporal answers again. Temporal errors that are not about reachability still undo the write as before, and every sync failure now carries a reason (`scheduler_unavailable`, `scheduler_error` or `storage_error`).
- 3b59865: Apps built on the Site UI kit look cleaner by default: one type scale with nothing under 12px (`--og-text-xs` to `--og-text-2xl`), spacing on a 4px grid, a tighter title and card rhythm, equal-height cards in a grid, KPI cards that no longer stretch across the page, 44px touch targets on phones (an app's own buttons and fields get the height, not the width), readable dark-theme red, chart labels no longer crossed by lines, and KPI changes that never split mid-value. The new `@opengeni/sdk/site-ui-qa` module checks a rendered app for these defects (`siteVisualDefects`) and lints styles for off-scale sizes (`lintSiteStyles`); a Chromium gallery test keeps the kit free of them.

  Dashboards lead with numbers instead of prose: `og.kpis` takes a `trend` and draws a sparkline under the value, money KPIs of 10,000 or more read compact so a row never mixes `$69,303` with `$494.5K` (the exact figure shows on hover), line charts label a run of hours under their day once, tables over 25 rows open at 15 behind Show all (a change for existing apps; `limit: false` shows every row as before), and `og-lede` styles a one-line answer. The sites Skill's dashboard guidance asks for three to five KPIs, label headings, one question per chart and no explanatory paragraphs, and `siteDashboardFindings` flags prose in the first screen, sentence headings, crowded line charts and long tables.

  Publishing an app (`artifacts_create`, `artifacts_publish`) now warns, without blocking, when an inline script will fail before it runs and leave the page blank: a syntax error, a top-level `const`/`let`/`class` named like a browser global (`const top = …`), or a name declared again by a later script. The scripts are only compiled, never run.

- 8382613: During a voice call, the voice now hears when a tool call waits for the person's approval in the chat, with the approval card's own title, and says so plainly instead of going quiet or talking as if the action were under way. A call that starts while an approval is already waiting hears it too, and the voice also hears when the approval is granted or declined.
- Updated dependencies [3e4f98b]
- Updated dependencies [bc56bf0]
- Updated dependencies [73be2cb]
- Updated dependencies [240a57e]
- Updated dependencies [e4b5533]
- Updated dependencies [2d054b6]
- Updated dependencies [70c6343]
- Updated dependencies [f4898c1]
- Updated dependencies [8ba958c]
- Updated dependencies [982f99b]
- Updated dependencies [6111731]
- Updated dependencies [b9a1fd6]
- Updated dependencies [aae7447]
- Updated dependencies [ed6678e]
- Updated dependencies [5a33515]
- Updated dependencies [78df5ae]
- Updated dependencies [8765f03]
- Updated dependencies [3499020]
- Updated dependencies [1450728]
- Updated dependencies [b72bfbe]
- Updated dependencies [214dec3]
- Updated dependencies [31d82e7]
- Updated dependencies [9224269]
- Updated dependencies [62bc6f0]
- Updated dependencies [3b59865]
- Updated dependencies [5932b7c]
- Updated dependencies [bbb0e01]
- Updated dependencies [047fd2a]
- Updated dependencies [8382613]
- Updated dependencies [6d8357d]
  - @opengeni/observability@6.43.0
  - @opengeni/contracts@6.43.0
  - @opengeni/db@6.43.0
  - @opengeni/core@6.43.0
  - @opengeni/codex@6.43.0
  - @opengeni/network@6.43.0
  - @opengeni/runtime@6.43.0
  - @opengeni/decisions@6.43.0
  - @opengeni/config@6.43.0
  - @opengeni/xai-subscription@6.43.0
  - @opengeni/tool-gateway@6.43.0
  - @opengeni/artifact-tool@6.43.0
  - @opengeni/capabilities@6.43.0
  - @opengeni/codemode@6.43.0
  - @opengeni/documents@6.43.0
  - @opengeni/events@6.43.0
  - @opengeni/github@6.43.0
  - @opengeni/interaction@6.43.0
  - @opengeni/storage@6.43.0
  - @opengeni/vaults@6.43.0
  - @opengeni/vaults-bitwarden@6.43.0
  - @opengeni/vaults-keeper@6.43.0
  - @opengeni/vaults-onepassword@6.43.0
  - @opengeni/vaults-protonpass@6.43.0
  - @opengeni/agent-proto@6.43.0

## 6.42.1

### Patch Changes

- d13b53d: Disconnecting a Google connection (Gmail, Drive, Calendar or a Google Integration) no longer cuts off the same Google account's other connections in other workspaces or organizations. Google ends the whole grant of one account and OAuth client when any one of its tokens is revoked, so a disconnect now ends the grant at the provider only when a deployment-wide check (migration 1611) finds no other live connection that may hold it: same provider, the same or an unknown client, and not provably another account. Otherwise, or while that check is not yet granted to the runtime, the disconnect only destroys Opengeni's stored tokens. The rule is generic for any provider registered as revoking on disconnect, and the check returns only yes or no.

  When a refresh of such a provider is refused with `invalid_grant`, every other active connection that may hold the same grant (same token endpoint, the same known client and the same account) is refreshed with its own token in the background; one the provider refuses too moves to `needs_reauth` through the normal path and its owner is told once, so dead siblings stop showing as connected while ones that still work stay connected. A connection whose account or client can't be matched is left alone. Both checks are created withheld from the runtime role, as new definers must be; a later migration grants them.

- Updated dependencies [a28280a]
- Updated dependencies [7508c74]
- Updated dependencies [d13b53d]
- Updated dependencies [335184d]
  - @opengeni/db@6.42.1
  - @opengeni/core@6.42.1
  - @opengeni/documents@6.42.1
  - @opengeni/events@6.42.1
  - @opengeni/agent-proto@6.42.1
  - @opengeni/artifact-tool@6.42.1
  - @opengeni/capabilities@6.42.1
  - @opengeni/codemode@6.42.1
  - @opengeni/codex@6.42.1
  - @opengeni/config@6.42.1
  - @opengeni/contracts@6.42.1
  - @opengeni/decisions@6.42.1
  - @opengeni/github@6.42.1
  - @opengeni/interaction@6.42.1
  - @opengeni/network@6.42.1
  - @opengeni/observability@6.42.1
  - @opengeni/runtime@6.42.1
  - @opengeni/storage@6.42.1
  - @opengeni/tool-gateway@6.42.1
  - @opengeni/vaults@6.42.1
  - @opengeni/vaults-bitwarden@6.42.1
  - @opengeni/vaults-keeper@6.42.1
  - @opengeni/vaults-onepassword@6.42.1
  - @opengeni/vaults-protonpass@6.42.1
  - @opengeni/xai-subscription@6.42.1

## 6.42.0

### Minor Changes

- bf87544: Support Sign in with Apple as an optional managed sign-in method, including native browser sign-in and personal Security settings. Sign Apple client secrets automatically and expose a token revocation helper for account deletion flows.
- cd461f0: Add versioned AI provider disclosure and consent for native app requests, with authenticated self-service API and SDK methods to review, grant and withdraw permission.

### Patch Changes

- 531532b: The compute agent gateway now renews its open sandbox links in batches. Each tick it groups open sessions by workspace and renews up to 250 of them with a single locked statement, instead of one database transaction per sandbox every 5 seconds. Every claim gets the same answer as before (renewed, superseded, lost or revoked); a lease that is already longer is never shortened. A row another transaction holds is skipped and answered busy, which costs that session one renewal instead of making the batch wait, so overlapping batches never block or deadlock. If a batch fails, its claims are renewed one at a time, so one bad claim ends only its own session. At 2,000 open sandboxes a tick drops from 8,000 statements to 32. On staging, with about 2,100 open sandbox links, these renewals had become the largest write load on the database: about 420 transactions per second.

  `@opengeni/db` exports `renewSandboxAgentLinks` and `SANDBOX_AGENT_LINK_RENEW_BATCH_MAX`. `ComputeAgentLinkStore` gains `renewMany`. `bun scripts/operator/bench-sandbox-link-renewal.ts [sandboxes]` compares the two forms.

- 82de8aa: Billing credit emails name the organization in the subject and body, label deployments other than production with their app host, and list the top workspaces by spend (last hour for unusual spending, last day for low or exhausted credits) with links to each shared workspace in organization Billing. Personal workspaces are grouped without names.
- d8d2b46: The Chrome setup card no longer flashes "Add the extension to Chrome" before it knows whether Chrome is linked. Until the first check finishes it shows a quiet "Checking for Chrome…" with no action, and a card shown again starts from the last known Chrome and computer state for that person and workspace while it refreshes. A failed first check still shows the step. The completed line reads "Connected.", naming the profile only when that adds something (more than one linked Chrome, or a profile with its own name), for example "Connected (Work).".

  A Chrome card that sees Chrome linked now clears its chat's wait on the person, so a finished card no longer marks the chat, or the sub-session bar above it, as needing them. `POST …/capability-continuations` for `api:connected-machine` withdraws that chat's Connected Machine card notice only when the chat's latest machine request is the Chrome one, the chat is still waiting, the caller is the person who was asked, and they have a linked Chrome; it still sends nothing to the agent. `SessionCapabilityFrame` takes a new optional `pending` prop that hides the action while a card is still checking.

- 52c2fea: A sandbox whose workspace was already saved, but whose box was gone before the drain could stop it, now finishes draining on the next reaper tick instead of failing every 30 seconds and staying fenced. Leases already stuck this way recover on their own. Warm time is charged up to an earlier attempt's recorded stop cutoff, and not past the last meter tick when there is none. The drain-failure warning names the thrown error's class, and `opengeni_sandbox_provider_gone_after_save_total` counts these drains. A sandbox refused by a running-box or daily limit answers 429 with `Retry-After` so retrying clients back off: a young organization's spent first-day box time names when it is a day old, and the turnless first-day bound is a non-retryable 429.

  Model calls to a customer's own OpenAI-compatible endpoint whose physical request cannot reach it (connection refused or reset, name not found, TLS, socket or timeout) or that answer a client error other than 400, 404, 405, 413 or 422 now count as `customer_provider` failures instead of platform failures. Our own dispatch checkpoint and resolver failures stay platform.

- 9d0896d: Email sign-in can now require the same Turnstile challenge as email sign-up, to stop scripted password guessing. Turn it on with `OPENGENI_SIGN_IN_CHALLENGE_ENABLED=true` (default off; needs the signup challenge on). The client config then reports `signInChallengeRequired`, the Sign in form shows the widget and sends its token, and refusals use sign-up's error codes.

  Failed rows in the missing quiescence-receipt wake repair now log their error class and PostgreSQL SQLSTATE (no IDs or messages), so the worker's repair failures can be diagnosed.

- 76c072c: Use neutral funding and credit-refusal wording for iOS, without changing model availability or billing.
- 42dc05c: People can put the rail's built-in entries in their own order. "New session", Inbox, Agents, Apps, the Setup group and the pages inside it can be dragged to another place, onto Setup's name to move a page into it, or out of it; Alt+ArrowUp and Alt+ArrowDown move the focused entry one place. The order is saved in the person's own layout as two new options, `navOrder` (the top, with `setup` for the group and `new_session`) and `navSetup` (inside the group). Entries an order doesn't name keep their place, and Reset brings back the default. `sidebar_layout_update` takes the same options.

  `@opengeni/react` exports `RailNewSessionLink`, and a surface that sets the new `primaryNavPlacesNewSession` slot places "New session" among its own entries.

  Insights usage broken down by agent shows each agent's own avatar beside its name, as the Agents page does, and its initials only when it has none.

- b731e71: Sandbox reaper failures are diagnosable from logs. "sandbox reaper: per-sandbox drain failed" and "sandbox reaper: retained-process settlement failed" now record a protected failure diagnostic (throw site, process correlation) and log its `correlationId`, the hashed `sandboxLeaseKey`, lease epoch and backend, the cause's reviewed class, sandbox fence code (`causeFenceCode`) and SQLSTATE, and a one-way `causeFingerprint` of its message that `scripts/resolve-rejection-fingerprint.ts` maps back to the source literal. Before, both lines dropped their error entirely, and the settlement line carried no correlation at all.

  A viewer attach (`POST /v1/workspaces/:workspaceId/sessions/:id/viewers`) whose caller disconnects while the attach waits on a sandbox lifecycle transition now answers 499 with no body, the client-gone convention, instead of logging a 500 `internal_error`.

- Updated dependencies [81c930e]
- Updated dependencies [531532b]
- Updated dependencies [1b8fd9c]
- Updated dependencies [82de8aa]
- Updated dependencies [c79fae8]
- Updated dependencies [52c2fea]
- Updated dependencies [9d0896d]
- Updated dependencies [c00db19]
- Updated dependencies [2f8dd47]
- Updated dependencies [a55b31b]
- Updated dependencies [bf87544]
- Updated dependencies [dda9e3b]
- Updated dependencies [cd461f0]
- Updated dependencies [bf91461]
- Updated dependencies [f88a948]
- Updated dependencies [e042760]
- Updated dependencies [27ba8d2]
- Updated dependencies [42dc05c]
- Updated dependencies [826dcce]
- Updated dependencies [b731e71]
- Updated dependencies [3ace70b]
- Updated dependencies [b70dfb9]
- Updated dependencies [ae08e32]
- Updated dependencies [b7064b0]
- Updated dependencies [d8d2b46]
- Updated dependencies [024d5ee]
- Updated dependencies [962c6d7]
- Updated dependencies [ebca2a8]
- Updated dependencies [df9d061]
  - @opengeni/db@6.42.0
  - @opengeni/core@6.42.0
  - @opengeni/observability@6.42.0
  - @opengeni/runtime@6.42.0
  - @opengeni/config@6.42.0
  - @opengeni/contracts@6.42.0
  - @opengeni/documents@6.42.0
  - @opengeni/events@6.42.0
  - @opengeni/tool-gateway@6.42.0
  - @opengeni/github@6.42.0
  - @opengeni/storage@6.42.0
  - @opengeni/artifact-tool@6.42.0
  - @opengeni/capabilities@6.42.0
  - @opengeni/codemode@6.42.0
  - @opengeni/codex@6.42.0
  - @opengeni/decisions@6.42.0
  - @opengeni/interaction@6.42.0
  - @opengeni/vaults@6.42.0
  - @opengeni/vaults-bitwarden@6.42.0
  - @opengeni/vaults-keeper@6.42.0
  - @opengeni/vaults-onepassword@6.42.0
  - @opengeni/vaults-protonpass@6.42.0
  - @opengeni/agent-proto@6.42.0
  - @opengeni/network@6.42.0
  - @opengeni/xai-subscription@6.42.0

## 6.41.0

### Minor Changes

- dd6dd0b: A meeting recorded in your Personal workspace can be shared with one of your team workspaces (`PATCH …/recordings/:recordingId` with `{ visibility: "workspace", sharedWorkspaceId }`), from any workspace where you see it. Everyone in that workspace can open it read only, and agents there find it with `meetings_search`; `Recording.sharedWorkspaceId` says where it is shared. The meeting page's Share menu lists "Only me" and your team workspaces.

### Patch Changes

- ca5b614: A workspace admin who can turn off someone else's Workspace schedule or agent trigger can now turn it back on. Before, pausing worked but resuming was refused as owner-only. Resuming changes nothing else, so it runs as its owner again; changing or running it still belongs to its owner.
- Updated dependencies [ca5b614]
- Updated dependencies [bbbeecf]
- Updated dependencies [dd6dd0b]
  - @opengeni/core@6.41.0
  - @opengeni/config@6.41.0
  - @opengeni/contracts@6.41.0
  - @opengeni/db@6.41.0
  - @opengeni/documents@6.41.0
  - @opengeni/github@6.41.0
  - @opengeni/runtime@6.41.0
  - @opengeni/storage@6.41.0
  - @opengeni/artifact-tool@6.41.0
  - @opengeni/capabilities@6.41.0
  - @opengeni/codemode@6.41.0
  - @opengeni/codex@6.41.0
  - @opengeni/decisions@6.41.0
  - @opengeni/events@6.41.0
  - @opengeni/interaction@6.41.0
  - @opengeni/observability@6.41.0
  - @opengeni/tool-gateway@6.41.0
  - @opengeni/vaults@6.41.0
  - @opengeni/vaults-bitwarden@6.41.0
  - @opengeni/vaults-keeper@6.41.0
  - @opengeni/vaults-onepassword@6.41.0
  - @opengeni/vaults-protonpass@6.41.0
  - @opengeni/agent-proto@6.41.0
  - @opengeni/network@6.41.0
  - @opengeni/xai-subscription@6.41.0

## 6.40.0

### Minor Changes

- 8a8579a: Add `setSessionModelSettings` and its HTTP endpoint so integration servers can change future session model defaults without sending a message. An optional comparison protects against overwriting a concurrent change, and retrying with the same key does not apply the update twice.

### Patch Changes

- Updated dependencies [2a4f625]
- Updated dependencies [928df9f]
- Updated dependencies [8a8579a]
- Updated dependencies [2a4f625]
- Updated dependencies [2a4f625]
  - @opengeni/core@6.40.0
  - @opengeni/runtime@6.40.0
  - @opengeni/contracts@6.40.0
  - @opengeni/db@6.40.0
  - @opengeni/artifact-tool@6.40.0
  - @opengeni/capabilities@6.40.0
  - @opengeni/codemode@6.40.0
  - @opengeni/codex@6.40.0
  - @opengeni/config@6.40.0
  - @opengeni/decisions@6.40.0
  - @opengeni/documents@6.40.0
  - @opengeni/events@6.40.0
  - @opengeni/github@6.40.0
  - @opengeni/interaction@6.40.0
  - @opengeni/observability@6.40.0
  - @opengeni/storage@6.40.0
  - @opengeni/tool-gateway@6.40.0
  - @opengeni/vaults@6.40.0
  - @opengeni/vaults-bitwarden@6.40.0
  - @opengeni/vaults-keeper@6.40.0
  - @opengeni/vaults-onepassword@6.40.0
  - @opengeni/vaults-protonpass@6.40.0
  - @opengeni/agent-proto@6.40.0
  - @opengeni/network@6.40.0
  - @opengeni/xai-subscription@6.40.0

## 6.39.0

### Patch Changes

- 9012657: A script that keeps calling `ogtool` or the native `codemode` client after its turn ended no longer hammers the API: a bearer refused with 401, or with 403 `agent_attempt_caller_stale`, is remembered across processes in a private per-user marker (a hash, never the bearer), and later calls with it fail locally with the same error. A refused API request now also logs who sent it: the worker's hashed attempt key (`callerCorrelationId`) for an agent-attempt bearer, a hashed credential key otherwise, and the User-Agent product.
- 7b76136: A turn someone else started (such as meeting notes) that waits for Codex usage in your Personal workspace now says it can't use your own ChatGPT account, and offers "Continue on my account" when that account has room. The button takes over the wait as you, also after you paused the chat.

  A ChatGPT account that Opengeni saw used no longer reads "No usage yet". When a live usage check returns no windows (for example a personal account the viewer can't read live), the Codex overview keeps the saved reading, and list rows show an older reading with its age ("Checked 16 hours ago"), or "No recent reading" when none is left.

- a190e2a: A refused site-runtime request now logs which gateway check failed as `rejectionDetail` (for example `missing_headers` for unsigned traffic, `bad_signature` or `skew` for a gateway secret or clock problem), so direct probes are told apart from a real gateway fault from the API log alone.
- Updated dependencies [e4598af]
- Updated dependencies [e4598af]
- Updated dependencies [9012657]
- Updated dependencies [58b1b0e]
- Updated dependencies [1f28f11]
- Updated dependencies [fb71d94]
- Updated dependencies [b8a49e1]
  - @opengeni/contracts@6.39.0
  - @opengeni/codemode@6.39.0
  - @opengeni/runtime@6.39.0
  - @opengeni/core@6.39.0
  - @opengeni/artifact-tool@6.39.0
  - @opengeni/capabilities@6.39.0
  - @opengeni/codex@6.39.0
  - @opengeni/config@6.39.0
  - @opengeni/db@6.39.0
  - @opengeni/decisions@6.39.0
  - @opengeni/documents@6.39.0
  - @opengeni/events@6.39.0
  - @opengeni/github@6.39.0
  - @opengeni/interaction@6.39.0
  - @opengeni/observability@6.39.0
  - @opengeni/storage@6.39.0
  - @opengeni/tool-gateway@6.39.0
  - @opengeni/vaults@6.39.0
  - @opengeni/vaults-bitwarden@6.39.0
  - @opengeni/vaults-keeper@6.39.0
  - @opengeni/vaults-onepassword@6.39.0
  - @opengeni/vaults-protonpass@6.39.0
  - @opengeni/agent-proto@6.39.0
  - @opengeni/network@6.39.0
  - @opengeni/xai-subscription@6.39.0

## 6.38.0

### Minor Changes

- b193d0c: Editable artifacts no longer show a Download button on a deployment that cannot export them. The client configuration now reports `artifactExport` (whether the artifact materializer is deployed), and the web console offers Download only when it is not `false`. Before, the button was always shown: each click saved a named version, then failed with "Download failed. Try again."

### Patch Changes

- 5b2cd0d: A full-page browser screenshot now says when it leaves out content that scrolls inside the page's own areas (an app's main pane or a table), and by how many CSS pixels, with how to capture the rest. It is also exactly as wide as the viewport when the page hides content past its right edge, instead of widening to content no one can scroll to.
- c05ba68: Automations that run an agent with Memory are no longer refused when they start. Microsoft Teams chats with an agent now get its Memory, as Slack and app chats do.
  An automation whose agent was deleted or is no longer shared now stops with a clear reason instead of retrying.
- Updated dependencies [f1289fa]
- Updated dependencies [969cb9b]
- Updated dependencies [f9b646c]
- Updated dependencies [14d9e24]
- Updated dependencies [020a5df]
- Updated dependencies [3e41dc8]
- Updated dependencies [5b2cd0d]
- Updated dependencies [bd4550b]
- Updated dependencies [b193d0c]
- Updated dependencies [66afd96]
- Updated dependencies [279ae6e]
- Updated dependencies [bfe5398]
- Updated dependencies [c05ba68]
- Updated dependencies [b76dd79]
- Updated dependencies [47f4951]
- Updated dependencies [d1ecb10]
- Updated dependencies [b902e4e]
- Updated dependencies [262c8b2]
  - @opengeni/contracts@6.38.0
  - @opengeni/capabilities@6.38.0
  - @opengeni/runtime@6.38.0
  - @opengeni/db@6.38.0
  - @opengeni/config@6.38.0
  - @opengeni/core@6.38.0
  - @opengeni/codemode@6.38.0
  - @opengeni/artifact-tool@6.38.0
  - @opengeni/codex@6.38.0
  - @opengeni/decisions@6.38.0
  - @opengeni/documents@6.38.0
  - @opengeni/events@6.38.0
  - @opengeni/github@6.38.0
  - @opengeni/interaction@6.38.0
  - @opengeni/observability@6.38.0
  - @opengeni/storage@6.38.0
  - @opengeni/tool-gateway@6.38.0
  - @opengeni/vaults@6.38.0
  - @opengeni/vaults-bitwarden@6.38.0
  - @opengeni/vaults-keeper@6.38.0
  - @opengeni/vaults-onepassword@6.38.0
  - @opengeni/vaults-protonpass@6.38.0
  - @opengeni/agent-proto@6.38.0
  - @opengeni/network@6.38.0
  - @opengeni/xai-subscription@6.38.0

## 6.37.3

### Patch Changes

- e93d6d4: Include a bounded error class, code, and reviewed source locations in API fatal logs even when protected diagnostics are disabled. Exception messages and unreviewed paths are never copied to the log. Keep an early Connected Machine replay failure attached to its caller instead of leaking an unhandled rejection while the initial attach is still in progress.
- 556abe5: App server code: `env.tools.call` returns the tool's JSON value, read the same way app syncs read it, and throws `tool_error` when the tool fails. `{ raw: true }` returns the MCP result. Code uploaded before this change keeps getting the MCP result. The chat panel inside an app can copy a link to its conversation.
- 556abe5: A custom MCP server that can't be reached no longer fails calls to other tools. Tool calls without a remembered catalog, approvals, the MCP endpoints, the MCP sign-in consent screen and app tool calls now leave that server out, as the tool list already does. A call to that server's own tool still reports its failure.
- Updated dependencies [e93d6d4]
- Updated dependencies [556abe5]
- Updated dependencies [556abe5]
  - @opengeni/observability@6.37.3
  - @opengeni/runtime@6.37.3
  - @opengeni/contracts@6.37.3
  - @opengeni/db@6.37.3
  - @opengeni/core@6.37.3
  - @opengeni/tool-gateway@6.37.3
  - @opengeni/artifact-tool@6.37.3
  - @opengeni/capabilities@6.37.3
  - @opengeni/codemode@6.37.3
  - @opengeni/codex@6.37.3
  - @opengeni/config@6.37.3
  - @opengeni/decisions@6.37.3
  - @opengeni/documents@6.37.3
  - @opengeni/events@6.37.3
  - @opengeni/github@6.37.3
  - @opengeni/interaction@6.37.3
  - @opengeni/storage@6.37.3
  - @opengeni/vaults@6.37.3
  - @opengeni/vaults-bitwarden@6.37.3
  - @opengeni/vaults-keeper@6.37.3
  - @opengeni/vaults-onepassword@6.37.3
  - @opengeni/vaults-protonpass@6.37.3
  - @opengeni/agent-proto@6.37.3
  - @opengeni/network@6.37.3
  - @opengeni/xai-subscription@6.37.3

## 6.37.2

### Patch Changes

- 3fc742f: Apps can use Your GitHub tools (`github_personal`): each viewer runs them on their own GitHub account with All my repositories, is offered Your GitHub settings to connect or reconnect, and may read the app's stored GitHub data once they have it.
- 9b5daaa: Record why a browser live view stopped getting frames. The browser controller now reports the state of its frame streams and live-view sockets (states, counts and times, never page content), and the API logs `browser.frame_stream.stalled` with that report when an open view's heartbeat finds a stream or view without a frame for ten seconds, so the reason survives the controller's sandbox stopping.
- c78d62c: An agent redeems a ChatGPT usage-limit reset with one call and one approval in the chat, which works however long the person takes to approve it. The web app's prepare step is no longer offered to agents.
- 8ee5e81: Let verified users of an embedding host save secure-question answers to their own Only me vault when the host acts as them with `secrets:write` and their asking turn can use the vault.
- 210d4cd: Allow body-less same-origin browser mutations such as letting an organization Anthropic API key serve again or removing it. Origin and Fetch Metadata checks still apply, and payloads still require JSON.
- Updated dependencies [3fc742f]
- Updated dependencies [9b5daaa]
- Updated dependencies [c78d62c]
- Updated dependencies [8ee5e81]
  - @opengeni/runtime@6.37.2
  - @opengeni/contracts@6.37.2
  - @opengeni/db@6.37.2
  - @opengeni/core@6.37.2
  - @opengeni/artifact-tool@6.37.2
  - @opengeni/capabilities@6.37.2
  - @opengeni/codemode@6.37.2
  - @opengeni/codex@6.37.2
  - @opengeni/config@6.37.2
  - @opengeni/decisions@6.37.2
  - @opengeni/documents@6.37.2
  - @opengeni/events@6.37.2
  - @opengeni/github@6.37.2
  - @opengeni/interaction@6.37.2
  - @opengeni/observability@6.37.2
  - @opengeni/storage@6.37.2
  - @opengeni/tool-gateway@6.37.2
  - @opengeni/vaults@6.37.2
  - @opengeni/vaults-bitwarden@6.37.2
  - @opengeni/vaults-keeper@6.37.2
  - @opengeni/vaults-onepassword@6.37.2
  - @opengeni/vaults-protonpass@6.37.2
  - @opengeni/agent-proto@6.37.2
  - @opengeni/network@6.37.2
  - @opengeni/xai-subscription@6.37.2

## 6.37.1

### Patch Changes

- ae9c227: App server code: publishing refuses tool names that aren't tools in the workspace and names the id to use, and an agent's `app_server_run` and run logs act for the person whose turn it is.
- e71502d: An app's tool list no longer fails when one custom MCP server in the workspace can't be reached. `GET /tools/catalog` and `/tools/declarations` now leave that server out, as an agent turn does, instead of answering 500 for every tool. A call aimed at that server still reports its own failure.
- ae9c227: Require Node.js 22.15 or later (`engines.node`) for the packages that load `@opengeni/storage`, which uses zlib's zstd streams; on older Node versions the import fails.
- e71502d: Require Node.js 22.19 or later (`engines.node`) for the packages that load `@opengeni/runtime`, whose `e2b` dependency requires it; installers that enforce engines refused them on 22.15.
- 2a8b173: Apps (Sites) can call API integrations such as OneDrive and SharePoint again. The last check before a targeted tool call compared the connection's last-used time, which the call itself had just updated, so every such call was refused and shown as "Couldn't confirm this finished".
- Updated dependencies [ae9c227]
- Updated dependencies [3595193]
- Updated dependencies [e71502d]
- Updated dependencies [ae9c227]
- Updated dependencies [e71502d]
- Updated dependencies [bc538e2]
- Updated dependencies [1d7c08a]
- Updated dependencies [17783d3]
- Updated dependencies [e71502d]
  - @opengeni/runtime@6.37.1
  - @opengeni/db@6.37.1
  - @opengeni/core@6.37.1
  - @opengeni/storage@6.37.1
  - @opengeni/documents@6.37.1
  - @opengeni/config@6.37.1
  - @opengeni/events@6.37.1
  - @opengeni/github@6.37.1
  - @opengeni/agent-proto@6.37.1
  - @opengeni/artifact-tool@6.37.1
  - @opengeni/capabilities@6.37.1
  - @opengeni/codemode@6.37.1
  - @opengeni/codex@6.37.1
  - @opengeni/contracts@6.37.1
  - @opengeni/decisions@6.37.1
  - @opengeni/interaction@6.37.1
  - @opengeni/network@6.37.1
  - @opengeni/observability@6.37.1
  - @opengeni/tool-gateway@6.37.1
  - @opengeni/vaults@6.37.1
  - @opengeni/vaults-bitwarden@6.37.1
  - @opengeni/vaults-keeper@6.37.1
  - @opengeni/vaults-onepassword@6.37.1
  - @opengeni/vaults-protonpass@6.37.1
  - @opengeni/xai-subscription@6.37.1

## 6.37.0

### Patch Changes

- 9eee30c: A workspace file uploaded into a page through a browser now keeps its own name in any script. Before, every character other than ASCII letters, digits, spaces, dots, underscores and dashes became `_`, so `Rørføring etg. 2 – rev A (SIM).pdf` reached the page as `R_rf_ring etg. 2 _ rev A _SIM_.pdf`. The staged copy is now named from the file's original name, with only path separators, control characters and characters Windows forbids replaced, a trailing dot or space removed, and the name kept within 240 UTF-8 bytes. A browser controller from before this change refuses such names as invalid; it is sent the ASCII names it has always accepted instead, so uploads keep working while machines update.
- 9f7efdb: Offer only usable save destinations on secure questions, and keep task-scoped answers usable when delegated saved-logins access is off.
- 20daa38: Keep app data that once held shared-account tool data restricted after its sync is switched to a personal account, pointed elsewhere or deleted, until a manager resets the data.
- Updated dependencies [cc649c3]
- Updated dependencies [c778f4a]
- Updated dependencies [9eee30c]
- Updated dependencies [a2ad192]
- Updated dependencies [19fe301]
- Updated dependencies [36f5f96]
- Updated dependencies [cf218c3]
- Updated dependencies [ee17f5d]
- Updated dependencies [9f7efdb]
- Updated dependencies [20daa38]
- Updated dependencies [a0b9135]
  - @opengeni/db@6.37.0
  - @opengeni/contracts@6.37.0
  - @opengeni/runtime@6.37.0
  - @opengeni/capabilities@6.37.0
  - @opengeni/network@6.37.0
  - @opengeni/core@6.37.0
  - @opengeni/documents@6.37.0
  - @opengeni/events@6.37.0
  - @opengeni/codemode@6.37.0
  - @opengeni/artifact-tool@6.37.0
  - @opengeni/codex@6.37.0
  - @opengeni/config@6.37.0
  - @opengeni/decisions@6.37.0
  - @opengeni/github@6.37.0
  - @opengeni/interaction@6.37.0
  - @opengeni/observability@6.37.0
  - @opengeni/storage@6.37.0
  - @opengeni/tool-gateway@6.37.0
  - @opengeni/vaults@6.37.0
  - @opengeni/vaults-bitwarden@6.37.0
  - @opengeni/vaults-keeper@6.37.0
  - @opengeni/vaults-onepassword@6.37.0
  - @opengeni/vaults-protonpass@6.37.0
  - @opengeni/xai-subscription@6.37.0
  - @opengeni/agent-proto@6.37.0

## 6.36.0

### Minor Changes

- 27832fd: Upgrade an existing app from a newer package of it: a dry run returns the plan (new version, tools, collections, migrations, queries and syncs), and applying it publishes the package's version as a new version of the same app and runs only what is new. Nothing is deleted; destructive changes need `allowDestructive: true` and conflicts stop the upgrade. Adds `POST /v1/workspaces/:workspaceId/published-artifacts/:appId/package/upgrade`, `upgradeAppPackage` in the SDK, the `app_upgrade` agent tool and Upgrade from package in the app's menu. Package demo data now carries the app's shared files (`demoData.files`) and SQL blob values (`{ "$base64": "…" }`), and package files `app_export` stores are deleted after 24 hours. Older packages stay readable. See docs/app-packages.md.
- 92fb3ca: The chat's side panel shows only the essentials. Tabs run across the top; in the app the strip shows the PR when one is linked, Changes when there are changes and Artifacts when the chat has some; a "+" menu holds everything else (Files, Terminal, Browser, Desktop, Linked, expand and hide), and a tab opened from it stays on the strip for that chat until closed. Switching tabs keeps each panel's scroll and selection and no longer re-renders every panel. A linked GitHub pull request gets a PR tab: title, one status line, one action (Merge, which asks the agent, or View on GitHub) and a menu for Description, Discussion, Commits and Checks, read from the new `GET .../sessions/:id/links/:linkId/pull-request` route (`client.getSessionPullRequest`). Linked shows only when something else is linked. A chat with nothing to show starts with the panel closed; new content puts a small dot on the panel toggle, and an opened empty panel offers Files, Terminal and Browser (`WorkspaceDock` `landing`/`onStripEmptied`/`headerAccessoryPinned`, `openTabRequest.expand`).

  Changes has one quiet header per file, a folder tree with +/− change bars in the app (`WorkbenchChanges` `navigation="tree"`), and one view menu (comparison and unified/split), and switching files no longer stalls: diff highlighting can run in web workers (`enablePierreDiffs({ worker })` or `enableWorkbench({ diffsWorker })`), and file rows and sections no longer re-render on every scroll or stream update. `WorkspaceTab.optional`, the `essentials` and `tabScope` dock props, `WorkbenchChanges` `comparison`/`hideSummary`/`navigation` and `SandboxWorkspace` `tabVisibility` are new and additive; embedders keep today's tabs by default.

  Opening an app or artifact shows one way back (the window-bar breadcrumb) and restores the list's scroll position on return. The Agents page has one **Add agent** menu at the top with the ready-made agents, a blank agent and import.

### Patch Changes

- 581d1cc: A browser on a Connected Machine can be used by another agent chat working on that machine (a child given its parent's browser, say) after the chat that opened it has moved to another machine, as a Desktop already can. Before, opening, resuming, controlling or saving it was refused with "this task now runs on another machine", even though the calling chat was on the browser's machine, because only the opening chat's route counted. The request now goes through the calling chat's own route when it works on that machine, authorized for that chat. Requests from a chat on another machine are refused as before.
- 1608c81: When computers are already connected, the Connected Machine card result now tells the agent which of the person's computers are connected and their state, instead of a generic "machines are connected" line. It no longer promises that the person can connect another computer from the card, since that depends on the app and the device they're on, and it tells the agent that a computer the person means but isn't listed is not connected. The Chrome extension it names is the deployment's own, linked only when the link is for that extension.
- 7b6eb1d: Log the content-free cause of a browser or computer create that the controller refused, so operators can see the driver error class and code frame without the machine's own logs.
- c5f3f57: A browser or desktop placed on a session's own managed box stays reachable while that session routes to a Connected Machine. Sessions whose home is a machine used to follow the selected machine for every direct operation, so reopening such a browser failed with "home placement is unavailable" even though its box still existed. Requests for a controller placed on the managed box now go to that box, the same way they already do when no machine is selected.
- 55539f1: Show where recordings spend time between Stop and the transcript. The SDK measures storage uploads and finalize, React measures transcript delivery and composer insertion, and the API and worker emit recording stage timings with a shared recording key. Transcript long polling reports its intentional wait separately from active API work.
- f2c07c2: A workspace that its organization shares an Opengeni Slack bot with can now add Slack as an automation event source, and the bot's channel events reach that workspace's automations as well as the home workspace's. Delivery follows the live sharing setting: turning sharing off or leaving the workspace out stops new events there. Migration 1538 adds the one lookup each Slack callback makes for this; the shared workspaces' deliveries never delay Slack's acknowledgement. A workspace's Slack source whose bot is no longer shared with it reads as blocked with "The Slack bot isn't shared with this workspace anymore" until the bot is shared again.
- b7b28cf: Giving a connected account more access is now one clear step. When an action set to Ask first needs access its account doesn't have yet (for example marking Gmail messages as read on a read-only connection), its approval card says so in one line ("Google will ask you to allow Opengeni to organize your Gmail (one time).") and Approve opens Google's consent first, then approves that one call. Later calls still ask according to your approval settings. The action's review carries the missing access as `accessNeeded`.

  When no approval is involved, the access card names the action ("Allow Opengeni to organize your Gmail"), says what it includes and that your approval settings still decide what runs without asking. It shows the service's logo, and its button goes straight to the provider's consent page ("Allow in Google"), shows that it is waiting, and says "Allowed" when done, with no setup dialog in between. Sign-in popups for these cards close themselves when finished instead of loading the app inside the popup. When an agent hits the same missing access more than once, the chat shows one card.

  An email to be sent is still shown in full on that card. If the provider's window is closed, pressing Decline or Approve again stops waiting for it. One consent covers the account's other waiting actions, so they no longer ask the provider again and can be approved together. If the person unticks the added access on Google's page, the sign-in fails and the account is unchanged, instead of showing "Allowed". Slack links an action whose account still needs access to the chat, where it is approved or declined, instead of offering the buttons.

  For hosts: `ApprovalSurface` takes `onAllowAccess(access, approval, signal)`, called in the Approve click for an action with `review.accessNeeded`; the signal aborts when the person presses again. Without it, the card says the access is still missing (`approvalSurface.accessStillMissing`). `MessageTimeline`'s `onReconnect` may now return `{ outcome: "done" }` and receives an abort `signal`; the types are exported as `AuthNeededRecoveryHandler`, `AuthNeededRecoveryOptions`, `AuthNeededRecoveryResult` and `ToolReviewAccessNeeded`. The unused message keys `messageTimeline.accessDraftAndSendEmail`, `accessOrganizeMailbox`, `allowAccess`, `giveProviderMoreAccess` and `itNeedsPermissionTo` were removed; overrides of them no longer apply. `@opengeni/connect/browser-navigation` exports the popup reservation on its own.

  A chat whose agent waits on a connection card (connect, reconnect or more access) now shows as needing you, like an approval: in Needs you, with the orange dot, and on the parent chat's "needs you" bar for a sub-agent. The card stays pinned above the composer meanwhile. It clears when the card is done or the agent works again (for example after your next message); a card it still needs is posted again. Agents can't post or withdraw `connection-card:` notices themselves. Without `onAllowAccess` (for example `SessionConversation` hosts), approving such an action runs it without the access, and the agent then posts the access card as before. Sessions and list entries carry `awaitingConnectionSince`.

- 684587a: Every app opened in the workspace now offers its Opengeni chat beside it: the chat opens by default wherever the window has room for both (until you close it, which is remembered per app), and a closed chat comes back from a labelled Chat button in the app's header or the macOS window bar. A new chat there starts on the app's configured model when the workspace allows it (`SitePublicationLink.agentModel`, `useNewConversation({ defaultModel })`). The app header's publication control reads **Share**, and a published app shows a loading screen until it has loaded. "Let people chat" now says the app's own chat uses the agent, and the apps guidance has the agent add a chat that suits the app when chat is turned on.

  The workbench tab strip shows Changes, Files, Terminal, Browser and Desktop directly while they fit and moves only the ones that don't into "+"; Settings and Debug stay in "+". This changes `WorkspaceTab.optional`: an optional tab now fills spare room on the strip. Add `inMenu: true` to keep a tab in "+" as before. The strip has one maximize/restore button (Esc also restores), and the session header's Pin moved into its … menu.

  The Files tab leaves tool and cache folders (`.bun`, `.cache`, `.npm`, `node_modules` and the like, and the sandbox home's dot folders) out of the tree by default; one Show hidden files toggle in its toolbar brings them back, and opening a file inside one shows them in that view. `hideToolFolders={false}` on `SandboxWorkspace` or `SandboxFiles` turns this off.

- Updated dependencies [f2c07c2]
- Updated dependencies [f2c07c2]
- Updated dependencies [8ace4d4]
- Updated dependencies [27832fd]
- Updated dependencies [23e52db]
- Updated dependencies [27832fd]
- Updated dependencies [bede91b]
- Updated dependencies [59235cb]
- Updated dependencies [b1abd39]
- Updated dependencies [9cfc4b7]
- Updated dependencies [837e58f]
- Updated dependencies [26b0190]
- Updated dependencies [e765d11]
- Updated dependencies [7b6eb1d]
- Updated dependencies [b419673]
- Updated dependencies [4e1a07f]
- Updated dependencies [23e52db]
- Updated dependencies [53320fa]
- Updated dependencies [55539f1]
- Updated dependencies [66fc51d]
- Updated dependencies [db606a9]
- Updated dependencies [f2c07c2]
- Updated dependencies [27832fd]
- Updated dependencies [f2c07c2]
- Updated dependencies [53320fa]
- Updated dependencies [f2c07c2]
- Updated dependencies [b1abd39]
- Updated dependencies [837e58f]
- Updated dependencies [188cef1]
- Updated dependencies [267e190]
- Updated dependencies [b7b28cf]
- Updated dependencies [0b36a4b]
- Updated dependencies [684587a]
  - @opengeni/contracts@6.36.0
  - @opengeni/core@6.36.0
  - @opengeni/config@6.36.0
  - @opengeni/runtime@6.36.0
  - @opengeni/db@6.36.0
  - @opengeni/observability@6.36.0
  - @opengeni/artifact-tool@6.36.0
  - @opengeni/capabilities@6.36.0
  - @opengeni/codemode@6.36.0
  - @opengeni/codex@6.36.0
  - @opengeni/decisions@6.36.0
  - @opengeni/documents@6.36.0
  - @opengeni/events@6.36.0
  - @opengeni/github@6.36.0
  - @opengeni/interaction@6.36.0
  - @opengeni/storage@6.36.0
  - @opengeni/tool-gateway@6.36.0
  - @opengeni/vaults@6.36.0
  - @opengeni/vaults-bitwarden@6.36.0
  - @opengeni/vaults-keeper@6.36.0
  - @opengeni/vaults-onepassword@6.36.0
  - @opengeni/vaults-protonpass@6.36.0
  - @opengeni/agent-proto@6.36.0
  - @opengeni/network@6.36.0
  - @opengeni/xai-subscription@6.36.0

## 6.35.0

### Minor Changes

- 7eda7f0: Export an app as one package file and install it into another workspace as a new app with empty data (or the author's demo data), including its links in the sidebar. Adds the `app_export` and `app_install` agent tools, `exportAppPackage` and `installAppPackage` in the SDK, and Install app and Export app in the console. See docs/app-packages.md.

### Patch Changes

- Updated dependencies [5fe41ba]
- Updated dependencies [7eda7f0]
- Updated dependencies [7eda7f0]
- Updated dependencies [fa938cd]
- Updated dependencies [74f4771]
- Updated dependencies [8bf1ec2]
- Updated dependencies [c36504f]
- Updated dependencies [227502b]
  - @opengeni/contracts@6.35.0
  - @opengeni/core@6.35.0
  - @opengeni/db@6.35.0
  - @opengeni/runtime@6.35.0
  - @opengeni/codemode@6.35.0
  - @opengeni/xai-subscription@6.35.0
  - @opengeni/artifact-tool@6.35.0
  - @opengeni/capabilities@6.35.0
  - @opengeni/codex@6.35.0
  - @opengeni/config@6.35.0
  - @opengeni/decisions@6.35.0
  - @opengeni/documents@6.35.0
  - @opengeni/events@6.35.0
  - @opengeni/github@6.35.0
  - @opengeni/interaction@6.35.0
  - @opengeni/observability@6.35.0
  - @opengeni/storage@6.35.0
  - @opengeni/tool-gateway@6.35.0
  - @opengeni/vaults@6.35.0
  - @opengeni/vaults-bitwarden@6.35.0
  - @opengeni/vaults-keeper@6.35.0
  - @opengeni/vaults-onepassword@6.35.0
  - @opengeni/vaults-protonpass@6.35.0
  - @opengeni/agent-proto@6.35.0
  - @opengeni/network@6.35.0

## 6.34.0

### Patch Changes

- b0922a5: Computer and browser calls, and sandbox file artifacts, now restart a chat's parked sandbox with object storage. They reached the sandbox without it, so the first such call after the sandbox parked with its workspace archive in object storage failed with "sandbox not available (workspace archive object storage is not configured)", for example when a chat opened a computer again after its machine access was turned off and on. The services these calls use now require object storage, so no route can leave it out.
- 79385b6: The Slack "Who should answer in #channel?" picker is now one menu with an Agents group and a Workspaces group, with "Not now" beside it. Agents show their avatar emoji, and workspaces show their plain names instead of "Opengeni in …". A choice in a Slack menu (`static_select`) is read from its selected option. In Opengeni, the Slack channels routing menu groups agents and workspaces the same way, and a closed menu says whether the chosen name is an agent or a workspace.
- e292b4a: Add SuperOffice CRM to the catalog: SuperOffice's hosted MCP server, with its six update tools asking for approval by default. When a service refuses a connection's sign-in setup, the connect dialog now says why, for example that the service only accepts apps it has approved, instead of a generic failure; the API passes the provider's OAuth error in the error details, and a provider outage during registration is now a retryable `upstream_unavailable` error. A refused sign-in that returns a standard OAuth code with a plain meaning (`invalid_redirect_uri`, `unauthorized_client`, `unapproved_software_statement`, `invalid_scope`, `server_error`, `temporarily_unavailable`) now keeps that code as the attempt's `error.code` instead of `provider_denied`. Admins can remove a custom MCP server that never connected, through the new `DELETE /v1/workspaces/:workspaceId/capabilities/:capabilityId` route and `deleteCustomMcpServer` on the SDK.
- Updated dependencies [393f876]
- Updated dependencies [71c05a3]
- Updated dependencies [9a84b63]
- Updated dependencies [17ae971]
- Updated dependencies [e292b4a]
- Updated dependencies [8f1d49b]
  - @opengeni/db@6.34.0
  - @opengeni/config@6.34.0
  - @opengeni/contracts@6.34.0
  - @opengeni/core@6.34.0
  - @opengeni/runtime@6.34.0
  - @opengeni/documents@6.34.0
  - @opengeni/events@6.34.0
  - @opengeni/github@6.34.0
  - @opengeni/storage@6.34.0
  - @opengeni/artifact-tool@6.34.0
  - @opengeni/capabilities@6.34.0
  - @opengeni/codemode@6.34.0
  - @opengeni/codex@6.34.0
  - @opengeni/decisions@6.34.0
  - @opengeni/interaction@6.34.0
  - @opengeni/observability@6.34.0
  - @opengeni/tool-gateway@6.34.0
  - @opengeni/vaults@6.34.0
  - @opengeni/vaults-bitwarden@6.34.0
  - @opengeni/vaults-keeper@6.34.0
  - @opengeni/vaults-onepassword@6.34.0
  - @opengeni/vaults-protonpass@6.34.0
  - @opengeni/agent-proto@6.34.0
  - @opengeni/network@6.34.0
  - @opengeni/xai-subscription@6.34.0

## 6.33.0

### Patch Changes

- d58967a: When a connector isn't turned on in a workspace but the person already has their one own login for it, `capability_catalog_search` and `capability_authorization_request` now say so (`reason: "not_enabled"`) and that the card uses that login here without a new sign-in, instead of describing a first connection.
- 0d394ec: Web-search citation handles no longer show on any surface that displays an answer. OpenAI models that search the web through a Codex or ChatGPT subscription write citations as private-use handles (U+E200 `cite` U+E202 `turn0search3` U+E201). The responses carry nothing that maps a handle to a page, so people saw `citeturn0search3` in the text. The chat timeline and Slack already removed them. Now the notification inbox (web, desktop banners and mobile, through the inbox API), phone push text, Teams replies, shared chat links and a worker's report in its manager's chat remove them too. Stored history and anything sent to a model keep the exact text. `@opengeni/contracts/provider-citation-handles` exports `withoutProviderCitationHandles` for other surfaces, such as products that render the raw chat stream.
- Updated dependencies [176ccd5]
- Updated dependencies [03d58fd]
- Updated dependencies [3091618]
- Updated dependencies [0d394ec]
- Updated dependencies [eb58354]
- Updated dependencies [a204fd7]
- Updated dependencies [617fa38]
- Updated dependencies [316a815]
- Updated dependencies [d6b29a4]
  - @opengeni/runtime@6.33.0
  - @opengeni/config@6.33.0
  - @opengeni/contracts@6.33.0
  - @opengeni/core@6.33.0
  - @opengeni/db@6.33.0
  - @opengeni/codex@6.33.0
  - @opengeni/tool-gateway@6.33.0
  - @opengeni/network@6.33.0
  - @opengeni/documents@6.33.0
  - @opengeni/github@6.33.0
  - @opengeni/storage@6.33.0
  - @opengeni/artifact-tool@6.33.0
  - @opengeni/capabilities@6.33.0
  - @opengeni/codemode@6.33.0
  - @opengeni/decisions@6.33.0
  - @opengeni/events@6.33.0
  - @opengeni/interaction@6.33.0
  - @opengeni/observability@6.33.0
  - @opengeni/vaults@6.33.0
  - @opengeni/vaults-bitwarden@6.33.0
  - @opengeni/vaults-keeper@6.33.0
  - @opengeni/vaults-onepassword@6.33.0
  - @opengeni/vaults-protonpass@6.33.0
  - @opengeni/xai-subscription@6.33.0
  - @opengeni/agent-proto@6.33.0

## 6.32.0

### Minor Changes

- afb7be7: Organization agent Runs on is checked where a chat finally lands: a Personal (Only me) machine is refused whether the request names it, a default would pick it or a worker would join its parent's box on it, a person's own default machine is not used for organization agent chats, and a machine the caller can't read is refused as unavailable. A version now keeps the id of the machine or Sandbox Environment its `runsOn` named when it was saved (migration 1512 adds `agent_revisions.runs_on_target`), so renaming one, or adding another with the same name, no longer moves or breaks the agent; the written name stays for display and YAML. The reach dialog's "All product-managed workspaces" option says that every end customer's chats share the machine. Clients that predate `allowManagedWorkspaces` keep it unchanged when they narrow a machine's or environment's workspaces, so turn it off in Console or with a current SDK.
- afb7be7: Console agents can say where their chats run with `runsOn`: no computer (`none`), each chat in its own cloud sandbox, optionally from an organization Sandbox Environment (`sandbox`), or one organization machine shared by every chat (`machine`). Omitted keeps today's placement. Saving or deploying refuses machines and environments that are not the organization's (Personal machines included), chat creation checks that the machine or environment is available in the chat's workspace, and a request's own `sandboxBackend`, `targetSandboxId` or `rigId` still wins within the usual checks and is recorded as the `runsOn` override; a Personal machine is never used for an organization agent chat. Organization machines and Sandbox Environments get an "All product-managed workspaces" reach option (`allowManagedWorkspaces`) that covers every workspace the organization's product manages, including ones created later. Console's agent editor has a "Runs on" setting and the reach picker the new option; `GET /v1/organizations/:organizationId/agents/compute` and the SDK's `listOrganizationAgentCompute` list the choices. The agent file JSON Schema includes `runsOn`.
- afb7be7: Session create over HTTP accepts an organization agent named as `agent: "<key or id>"` or `agent: { ref, ... }`; the route's early body check no longer refuses it as an invalid agent object. The Console test chat route now reads its inner session create correctly when the caller accepts compressed responses. A fork of a chat that runs an organization agent runs the same agent version with the same recorded overrides.
- afb7be7: Chats can run an organization (Console) agent. When Console agents are on for the organization, session create accepts `agent: "<key or id>"` or `agent: { ref, ... }`: the chat runs the agent's published version (a draft or `version` only in the organization's Console test workspace), its tool servers are attached as session MCP servers, and settings the request changes are recorded as `Session.orgAgent.overrides`; `agentOverrides: "reject"` refuses them with 422 `agent_override_rejected`. Inline `config` saves a version of a code-managed agent by config hash. Worker chats inherit the agent version, and its Instructions only when the version shares them. Turns resolve tool server logins from the credential provider, the end user's stored login (refreshed when it is about to expire) or the chat's own headers, never a shared key for per-user servers; a server without a login is attached as unavailable and the chat records `session.tool_server.unavailable`. A publish that moves running chats re-materializes each chat's tool servers on the new version and delivers its Instructions on the next turn. Chats that name no organization agent are unchanged.
- afb7be7: Organization agents: changing "Ask first" on one of the agent's own tool servers after create may only ask first for more unless the caller holds `agents:manage` for the organization (403, `details.code` `agents_manage_required`). A chat's own tool login headers run only for turns its creator or its end user started, or that no person started; another person's turn needs their own login. Without `agents:manage`, an inline `config` matching a saved version runs only when that version is published (any version in the Console test workspace).
- afb7be7: Organization agents: each turn re-checks that the agent is not archived and still reaches the chat's workspace; otherwise its shared-key tool servers and stored end-user logins are unavailable for that turn. An end user acting through an organization key no longer holds the key's `agents:manage` when changing "Ask first" on the agent's tool servers (403 `agents_manage_required`); the key without an actor still does.
- afb7be7: Organization agents: saving an agent from an inline `config` on session create, turning on tools the agent left off, removing its "Ask first" tools, or replacing one of its tool servers through `mcpServers` now needs `agents:manage` for the organization (an organization key, or an owner or admin); workspace roles and keys never count, and other callers may only narrow the agent's tool servers (403 `agents_manage_required`). Inline saves are recorded in Console's audit log. A turn uses the stored tool login of the end user who sent it, never another person's. Stored OAuth logins refresh without holding a database lock during the token request. Per-chat tool logins under `agent.toolServers[].headers` are marked secret in the app action catalog. Session create refusals for an organization agent now use the route's envelope (`code` `SESSION_CREATE_FORBIDDEN` or `SESSION_CREATE_REJECTED`, the reason in `details.code`). A keyed retry of an organization agent create returns the original chat even after the agent was republished or archived, and an inline `config` retry saves nothing again. Live tool lists are read in parallel under one deadline. A worker chat moved to a version that does not share Instructions with workers keeps the ones it has.

### Patch Changes

- afb7be7: Console agents roles: Editors can't save drafts of, publish or roll back an agent that an owner or admin made available in team workspaces (403 `agent_in_team_workspaces`; Console shows it read-only for them). Counting the chats a publish would move needs Editor (or `agents:manage` for keys), and only callers who may publish re-drive a stalled move when listing publish operations; a start error there leaves it pending. Console roles and an agent's team workspaces are written only from the organization's account context.
- afb7be7: Console test chats can answer "Ask first" approvals (`POST /v1/organizations/:id/agents/:agentId/test-chats/:sessionId/approvals/:approvalId`) and be stopped and resumed (`POST .../test-chats/:sessionId/control` with `pause` or `resume`; `GET .../test-chats/:sessionId` reports `paused`), only by the chat's own tester. `POST .../test-chats` takes an `idempotencyKey`, so starting twice with the same key returns the same chat. The Console test chat shows approval cards and a Stop control, and polls only new events. `PUT .../console/member-roles` now sets members' roles only; an invitation's Console role is chosen when inviting.
- afb7be7: Console test chats are isolated from each other: they are created with `agentAccess: "session"` and Memory off, so one tester's agent can't read or message another tester's test chats; a test chat's own login headers run only for turns its tester's principal started; and `x-opengeni-service-initiator` refuses the server-reserved `console-test:` prefix (422).
- afb7be7: Console test chats make nobody a member of the Console test workspace: a test chat runs as the tester's own test chat principal (only `workspace:read` and `sessions:create`, `sessions:read` and `sessions:control` there), and only its tester reads and continues it, through `GET /v1/organizations/:id/agents/:agentId/test-chats/:sessionId[/events]` and `POST .../test-chats/:sessionId/messages`, while their Console access is Editor or more. Console roles are reset in the same transaction as an organization role change or offboarding, set (to the invitation's role or none) when an invitation is accepted, written under a per-person lock that a concurrent offboarding can't overtake, only put on pending member invitations, and an invitation's Console role is written in the invitation's own transaction.
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [01663b4]
  - @opengeni/contracts@6.32.0
  - @opengeni/db@6.32.0
  - @opengeni/core@6.32.0
  - @opengeni/observability@6.32.0
  - @opengeni/artifact-tool@6.32.0
  - @opengeni/capabilities@6.32.0
  - @opengeni/codemode@6.32.0
  - @opengeni/codex@6.32.0
  - @opengeni/config@6.32.0
  - @opengeni/decisions@6.32.0
  - @opengeni/documents@6.32.0
  - @opengeni/events@6.32.0
  - @opengeni/github@6.32.0
  - @opengeni/interaction@6.32.0
  - @opengeni/runtime@6.32.0
  - @opengeni/storage@6.32.0
  - @opengeni/tool-gateway@6.32.0
  - @opengeni/vaults@6.32.0
  - @opengeni/vaults-bitwarden@6.32.0
  - @opengeni/vaults-keeper@6.32.0
  - @opengeni/vaults-onepassword@6.32.0
  - @opengeni/vaults-protonpass@6.32.0
  - @opengeni/agent-proto@6.32.0
  - @opengeni/network@6.32.0
  - @opengeni/xai-subscription@6.32.0

## 6.31.1

### Patch Changes

- Updated dependencies [23f4d6c]
  - @opengeni/db@6.31.1
  - @opengeni/core@6.31.1
  - @opengeni/documents@6.31.1
  - @opengeni/events@6.31.1
  - @opengeni/agent-proto@6.31.1
  - @opengeni/artifact-tool@6.31.1
  - @opengeni/capabilities@6.31.1
  - @opengeni/codemode@6.31.1
  - @opengeni/codex@6.31.1
  - @opengeni/config@6.31.1
  - @opengeni/contracts@6.31.1
  - @opengeni/decisions@6.31.1
  - @opengeni/github@6.31.1
  - @opengeni/interaction@6.31.1
  - @opengeni/network@6.31.1
  - @opengeni/observability@6.31.1
  - @opengeni/runtime@6.31.1
  - @opengeni/storage@6.31.1
  - @opengeni/tool-gateway@6.31.1
  - @opengeni/vaults@6.31.1
  - @opengeni/vaults-bitwarden@6.31.1
  - @opengeni/vaults-keeper@6.31.1
  - @opengeni/vaults-onepassword@6.31.1
  - @opengeni/vaults-protonpass@6.31.1
  - @opengeni/xai-subscription@6.31.1

## 6.31.0

### Minor Changes

- 993bd7b: Sites hear about data changes live (behind `OPENGENI_SITES_LIVE_ENABLED`, off by default, plus the gateway's `SITE_LIVE` Durable Object binding). Site Data writes take a per-Site change number in the write transaction and, while a page follows changes, record a small outbox row; pages connect only once their code calls `onChange`, notices are coalesced per Site, and hidden pages let the connection go; the gateway pushes `{collections, seq}` hints (never records) over a WebSocket held by a per-Site Durable Object, and Site code follows them with `site.data.onChange` / `collection.onChange`. The console's Site view uses the same connection for new versions, backs off its fallback checks while nothing changes, and makes none while hidden.

  Site Data inserts accept an `idempotencyKey` (a retry returns the original record), and filters accept `$now` (server time, optionally offset) for lease expiry. Site speed is measured: per-operation API histograms with `Server-Timing`, Site SQL round trips, and sampled page timings (app load, first data, bridge calls) batched through the gateway. The sites Skill asks agents to review who sees what before publishing or sharing.

### Patch Changes

- 6235287: A Desktop on a Connected Machine can be used by another agent chat working on that machine (a child given its parent's Desktop, say) after the chat that opened it has moved to another machine. Before, every request was refused with "this task now runs on another machine", even after the calling chat moved to the Desktop's machine, because only the opening chat's route counted. The request now goes through the calling chat's own route when it works on that machine. Requests from a chat on another machine are refused as before.
- cafa73f: Your own connector login now has one switch per workspace. Turning it on in "Where it works" for a workspace that hasn't turned that connector on also turns the connector on there, for each person's own account. This happens in the same request, as the connect card's "Use it here" does it. Where only an admin may turn the connector on, nothing changes: the request is refused with `details.code` `own_login_connector_needs_admin`, and the row says an admin has to turn it on. Turning a login off never turns its connector off.

  Each reach row carries an optional `connectorOff` flag. A login that is on where its connector isn't (for example a standing grant) reads as off, with a line saying the switch turns the connector on too. My things doesn't count such a workspace as one where the login works.

  The OAuth connect card now offers your one own login first, as "Use my <service> here", without asking "Who can use this connection?". Connecting a new account for everyone stays a secondary choice.

- 443b97b: Store Site SQL databases in Cloudflare's EU jurisdiction. Databases created before this move to the EU on first use (or with `scripts/move-site-databases-to-eu.ts`), verified against the original before they switch; a database that cannot move keeps working from its original object, and original objects are never deleted automatically (a reset or rebuild erases their data). The API treats a "moving" 503 as retryable with nothing run and logs databases not yet in the EU.
- Updated dependencies [e75ea20]
- Updated dependencies [c2fe398]
- Updated dependencies [a0fb1c6]
- Updated dependencies [5fb457f]
- Updated dependencies [d07d727]
- Updated dependencies [9ecc26c]
- Updated dependencies [047b487]
- Updated dependencies [cafa73f]
- Updated dependencies [890c910]
- Updated dependencies [1f5ea5b]
- Updated dependencies [ea21b19]
- Updated dependencies [993bd7b]
- Updated dependencies [443b97b]
- Updated dependencies [4fdd778]
- Updated dependencies [46d677b]
- Updated dependencies [0531626]
- Updated dependencies [9ca567a]
- Updated dependencies [8e1f06d]
  - @opengeni/db@6.31.0
  - @opengeni/contracts@6.31.0
  - @opengeni/runtime@6.31.0
  - @opengeni/core@6.31.0
  - @opengeni/config@6.31.0
  - @opengeni/network@6.31.0
  - @opengeni/codex@6.31.0
  - @opengeni/documents@6.31.0
  - @opengeni/events@6.31.0
  - @opengeni/artifact-tool@6.31.0
  - @opengeni/capabilities@6.31.0
  - @opengeni/codemode@6.31.0
  - @opengeni/decisions@6.31.0
  - @opengeni/github@6.31.0
  - @opengeni/interaction@6.31.0
  - @opengeni/observability@6.31.0
  - @opengeni/storage@6.31.0
  - @opengeni/tool-gateway@6.31.0
  - @opengeni/vaults@6.31.0
  - @opengeni/vaults-bitwarden@6.31.0
  - @opengeni/vaults-keeper@6.31.0
  - @opengeni/vaults-onepassword@6.31.0
  - @opengeni/vaults-protonpass@6.31.0
  - @opengeni/xai-subscription@6.31.0
  - @opengeni/agent-proto@6.31.0

## 6.30.1

### Patch Changes

- 9cd3256: A workspace whose Microsoft Teams bot was disconnected can now be connected to a different Teams organization through the normal setup. Setup releases the old organization's binding in the same transaction: its account links, stored chat choices, routes, pending deliveries and chat context in the workspace are removed, the old organization can no longer reach the workspace, and the release is audited. A workspace that is still connected to another organization is refused with a message that says to disconnect the bot first.
- Updated dependencies [24939b2]
- Updated dependencies [c3d6b66]
- Updated dependencies [9cd3256]
  - @opengeni/db@6.30.1
  - @opengeni/core@6.30.1
  - @opengeni/documents@6.30.1
  - @opengeni/events@6.30.1
  - @opengeni/agent-proto@6.30.1
  - @opengeni/artifact-tool@6.30.1
  - @opengeni/capabilities@6.30.1
  - @opengeni/codemode@6.30.1
  - @opengeni/codex@6.30.1
  - @opengeni/config@6.30.1
  - @opengeni/contracts@6.30.1
  - @opengeni/decisions@6.30.1
  - @opengeni/github@6.30.1
  - @opengeni/interaction@6.30.1
  - @opengeni/network@6.30.1
  - @opengeni/observability@6.30.1
  - @opengeni/runtime@6.30.1
  - @opengeni/storage@6.30.1
  - @opengeni/tool-gateway@6.30.1
  - @opengeni/vaults@6.30.1
  - @opengeni/vaults-bitwarden@6.30.1
  - @opengeni/vaults-keeper@6.30.1
  - @opengeni/vaults-onepassword@6.30.1
  - @opengeni/vaults-protonpass@6.30.1
  - @opengeni/xai-subscription@6.30.1

## 6.30.0

### Minor Changes

- 133db2c: A card verification gate for the Free plan, off until an operator turns it on (`--card-verification-mode enforce`). While it is on, an unpaid organization needs a card its owner verified through Stripe Checkout (a SetupIntent, no charge) before it starts a sandbox box or receives Free monthly credit; chat without a box keeps working. One card and one person get Free credit for one organization, and another organization of the same owner inherits the card for sandboxes only. A refused box start has code `sandbox_card_required`, and the console offers one Add a card action that continues the chat once the card is added. Paid, Enterprise, host-provisioned and credit-buying organizations are unaffected; nothing is deleted and the Free amount is unchanged. New routes: `GET /v1/billing/card-verification`, `POST /v1/billing/card-verification/setup` and `POST /v1/billing/card-verification/confirm`.
- df0c5ac: Each turn reports the Opengeni credits it charged. `turn.completed`, `turn.failed`, `turn.cancelled` and `turn.superseded` carry `usage` (`{ creditsMicros, tokens: { input, output }, breakdown: { model, webSearch, imageGeneration, other } }`, USD micros) in the event payload, in the turn webhooks' `data`, and on each turn from the turns API (`TurnUsage` in `@opengeni/contracts` and `@opengeni/sdk`). It is computed from durable usage and ledger records when the terminal event is written (migrations 1496 and 1497), so it holds after worker recovery or a new attempt; `creditsMicros` is `null` when a charge has no known price, and turns from before this release return `usage: null`. Chat completions add OpenRouter's `usage.cost` (USD) to non-streamed responses and the final usage chunk. Opengeni leaves both out of reads a session proxy relays and of published Sites, and `sessionEventsToSseStream` drops turn `usage` unless `includeCreditUsage: true` is passed, and the Console shows each answer's cost beside the reply.

### Patch Changes

- Updated dependencies [133db2c]
- Updated dependencies [df0c5ac]
  - @opengeni/db@6.30.0
  - @opengeni/contracts@6.30.0
  - @opengeni/core@6.30.0
  - @opengeni/documents@6.30.0
  - @opengeni/events@6.30.0
  - @opengeni/artifact-tool@6.30.0
  - @opengeni/capabilities@6.30.0
  - @opengeni/codemode@6.30.0
  - @opengeni/codex@6.30.0
  - @opengeni/config@6.30.0
  - @opengeni/decisions@6.30.0
  - @opengeni/github@6.30.0
  - @opengeni/interaction@6.30.0
  - @opengeni/observability@6.30.0
  - @opengeni/runtime@6.30.0
  - @opengeni/storage@6.30.0
  - @opengeni/tool-gateway@6.30.0
  - @opengeni/vaults@6.30.0
  - @opengeni/vaults-bitwarden@6.30.0
  - @opengeni/vaults-keeper@6.30.0
  - @opengeni/vaults-onepassword@6.30.0
  - @opengeni/vaults-protonpass@6.30.0
  - @opengeni/agent-proto@6.30.0
  - @opengeni/network@6.30.0
  - @opengeni/xai-subscription@6.30.0

## 6.29.2

### Patch Changes

- 2c58048: Per-tool approvals work for connectors served through Nango, the same as for native ones.

  - A connector's approvals page resolves the connector exactly as a session does, including the integration backend switch. A Gmail, Calendar or Drive account connected through Nango is the account its approvals are managed for, with the same tools and defaults (Drive: the tools its bridge serves), instead of the page asking to connect an account. Choices are stored for that account and apply to its calls.
  - Choices belong to the provider account, not the backend. When the same person connects the same account under the other backend, its connection starts with the choices already made, and every later change is mirrored to both. Switching a connector between native and Nango no longer resets "Ask first" or "Always allow".
  - Drive through Nango lists the tools its REST bridge serves.
  - A Personal workspace carries a connector its owner connected through Nango in another workspace, as it does for a native account.
  - Site tools and the workspace tool gateway read a personal account's choices from the workspace it was connected from, as an agent turn does, so a choice applies wherever the account is used.
  - Gmail approvals through Nango get the same review titles as native Gmail.

- Updated dependencies [2c58048]
  - @opengeni/core@6.29.2
  - @opengeni/db@6.29.2
  - @opengeni/runtime@6.29.2
  - @opengeni/documents@6.29.2
  - @opengeni/events@6.29.2
  - @opengeni/agent-proto@6.29.2
  - @opengeni/artifact-tool@6.29.2
  - @opengeni/capabilities@6.29.2
  - @opengeni/codemode@6.29.2
  - @opengeni/codex@6.29.2
  - @opengeni/config@6.29.2
  - @opengeni/contracts@6.29.2
  - @opengeni/decisions@6.29.2
  - @opengeni/github@6.29.2
  - @opengeni/interaction@6.29.2
  - @opengeni/network@6.29.2
  - @opengeni/observability@6.29.2
  - @opengeni/storage@6.29.2
  - @opengeni/tool-gateway@6.29.2
  - @opengeni/vaults@6.29.2
  - @opengeni/vaults-bitwarden@6.29.2
  - @opengeni/vaults-keeper@6.29.2
  - @opengeni/vaults-onepassword@6.29.2
  - @opengeni/vaults-protonpass@6.29.2
  - @opengeni/xai-subscription@6.29.2

## 6.29.1

### Patch Changes

- 825e714: Chats started for a person from Slack, Teams, a schedule or the API now freeze that person's name like chats started in the app, and the sidebar resolves older unlabeled chats to the person's name instead of showing an id fragment. Session list entries carry `agentId`, so agent chats show the agent's icon in the sidebar and chat switcher. Agents' Slack installs report `postsAsAgent`; when the Slack app lacks `chat:write.customize`, the Slack integration page and the agent's Slack row say replies show as Opengeni, with one Update action.
- Updated dependencies [c6c1d63]
- Updated dependencies [5b05b73]
- Updated dependencies [b23ec3f]
- Updated dependencies [a641523]
- Updated dependencies [4884618]
- Updated dependencies [825e714]
  - @opengeni/artifact-tool@6.29.1
  - @opengeni/contracts@6.29.1
  - @opengeni/core@6.29.1
  - @opengeni/db@6.29.1
  - @opengeni/config@6.29.1
  - @opengeni/capabilities@6.29.1
  - @opengeni/codemode@6.29.1
  - @opengeni/codex@6.29.1
  - @opengeni/decisions@6.29.1
  - @opengeni/documents@6.29.1
  - @opengeni/events@6.29.1
  - @opengeni/github@6.29.1
  - @opengeni/interaction@6.29.1
  - @opengeni/observability@6.29.1
  - @opengeni/runtime@6.29.1
  - @opengeni/storage@6.29.1
  - @opengeni/tool-gateway@6.29.1
  - @opengeni/vaults@6.29.1
  - @opengeni/vaults-bitwarden@6.29.1
  - @opengeni/vaults-keeper@6.29.1
  - @opengeni/vaults-onepassword@6.29.1
  - @opengeni/vaults-protonpass@6.29.1
  - @opengeni/agent-proto@6.29.1
  - @opengeni/network@6.29.1
  - @opengeni/xai-subscription@6.29.1

## 6.29.0

### Patch Changes

- 59e5248: A parent that reads a child's complete answer through Codemode (for example `ogtool call` in a shell command) no longer gets that child's terminal result delivered again after its turn ends. The read is recorded on the turn and counts once the turn's own tool results hold the whole answer, so the result is superseded as `consumed_by_parent_read` instead of starting a turn that repeats the answer. A script that returned only a summary still delivers the result normally.
- c64d1e4: Follow-ups to one Nango connection per account.

  - **Missing connections:** the Nango sweep now asks an active row to reconnect (`nango_connection_missing`) when Nango confirms its connection is gone (a 404 for that connection), for example after an older release deleted a shared connection during a rollout or rollback. A row whose account has another healthy connection that covers its scopes is moved onto that one instead. People whose only connection is gone are found through a new deployment-wide listing (migration 1487) once a later migration grants it; until then only people with a connection Nango lists for this deployment are visited. Too many missing connections at once (as with a wrong Nango environment), or a pass that could not plan everyone, marks none; the worker reports the former as `missingBreakerTripped`. When nothing listed carries this deployment's tag, the deployment-wide listing is not used.
  - **Legacy duplicates keep running turns:** a legacy duplicate row moved onto the shared connection without its account key keeps its `authority_generation`, so turns already running on it keep working.
  - **Scopes count as a grant only when confirmed:** a row's scopes count as a grant for sharing only when it carries `nangoScopesConfirmed` naming its own Nango connection (Nango reported them for that connection). Rows without reported scopes still carry the older `nangoScopesUnconfirmed` for the previous release during a rollout or rollback. Rows saved before the marker no longer move another organization's row onto their connection on their stored scopes; for such connections the scopes Nango reports count instead, so older duplicates still merge.
  - **Deletes after commit:** the sweep deletes connections Nango can no longer refresh only after the rows' writes commit, under the person lock in a transaction that writes no connection rows.
  - **Deployment tag mismatch:** a worker whose deployment tag matches none of the listed connections logs once that its tag is possibly mismatched.
  - **Reconnect attempts:** reconnecting a Nango-backed account through `POST /v1/workspaces/:workspaceId/connect/attempts` with `reconnectAccountId` no longer answers 404 while the integration is served through Nango; the attempt starts Nango Connect. A reconnect must name the person's own account of that same integration.

- 60f6dea: Plan-less organizations on a deployment without subscription plans are no longer bounded like Free, and turns parked at an organization's running-box limit no longer count as sandbox recoveries.

  - **`none` without subscription plans:** with `OPENGENI_SUBSCRIPTION_PLANS_ENABLED` off, no organization ever gets a plan row, so `none` is every organization's ordinary tier. It is no longer unpaid: the default plan limits leave it unbounded (`DEFAULT_SANDBOX_PLAN_LIMITS_WITHOUT_SUBSCRIPTION_PLANS`), and none of the free compute bounds, unpaid fleet limits or unpaid Modal ceilings apply to it. With subscription plans on, `none` is still a self-serve organization waiting for Free enrollment and stays bounded like Free. Promotion decisions (`restricted`, linked restriction, suspension) apply either way. Operators can still bound `none` in `OPENGENI_SANDBOX_PLAN_LIMITS_JSON`. New `sandboxPlanTierUnpaid`; `parseSandboxPlanLimitsJson` takes `{ subscriptionPlansEnabled }`, `settingsForSandboxPlanTier` reads `subscriptionPlansEnabled` from its settings, and `acquireLease` accepts `subscriptionPlansEnabled` (omitted means on).
  - **Recovery cause `organization_limit`:** a turn parked because its organization already runs as many boxes as its plan allows counts in `opengeni_turn_recoveries_total` as `cause="organization_limit"` instead of `sandbox`, and `OpenGeniTurnRecoveryRatioHigh` excludes it like `route_change`.

- Updated dependencies [7b590d3]
- Updated dependencies [59e5248]
- Updated dependencies [c5a628c]
- Updated dependencies [30bd11c]
- Updated dependencies [6581a0f]
- Updated dependencies [b34167e]
- Updated dependencies [c64d1e4]
- Updated dependencies [088561b]
- Updated dependencies [60f6dea]
- Updated dependencies [bdecc33]
- Updated dependencies [41414cf]
- Updated dependencies [7b590d3]
- Updated dependencies [7b590d3]
- Updated dependencies [ea75565]
  - @opengeni/db@6.29.0
  - @opengeni/config@6.29.0
  - @opengeni/runtime@6.29.0
  - @opengeni/codex@6.29.0
  - @opengeni/capabilities@6.29.0
  - @opengeni/core@6.29.0
  - @opengeni/xai-subscription@6.29.0
  - @opengeni/documents@6.29.0
  - @opengeni/events@6.29.0
  - @opengeni/github@6.29.0
  - @opengeni/storage@6.29.0
  - @opengeni/agent-proto@6.29.0
  - @opengeni/artifact-tool@6.29.0
  - @opengeni/codemode@6.29.0
  - @opengeni/contracts@6.29.0
  - @opengeni/decisions@6.29.0
  - @opengeni/interaction@6.29.0
  - @opengeni/network@6.29.0
  - @opengeni/observability@6.29.0
  - @opengeni/tool-gateway@6.29.0
  - @opengeni/vaults@6.29.0
  - @opengeni/vaults-bitwarden@6.29.0
  - @opengeni/vaults-keeper@6.29.0
  - @opengeni/vaults-onepassword@6.29.0
  - @opengeni/vaults-protonpass@6.29.0

## 6.28.0

### Patch Changes

- ca9d5a0: Channel-A failure telemetry now reports a compute admission refusal (the organization's running-box limit as 429 or 403, insufficient credits as 402) as a request rejection with the status the route returns, instead of an unexpected 500, so the `opengeni_channel_a_operation_failures_total` counter and its log line agree with the HTTP response for these refusals.
- e09a38b: Unpaid sandboxes are now bounded across the whole fleet, not only per organization and person, so many new accounts cannot add up to a large fleet. All unpaid organizations together share a running-box cap (default 40) and a daily box-time budget (default 300 box-hours per UTC day); an unpaid organization in its first 24 hours runs one box and gets 6 box-hours; and when more than 50 boxes of every plan are warm, unpaid boxes are capped at 15 until the warm count stays below 40 for 15 minutes. A refused start says the shared free capacity is busy (`sandbox_capacity_unpaid_busy`); an agent turn fails with that message instead of retrying, and a turn already on a running box keeps working. Unpaid admissions fail closed when the fleet cannot be read. Paid, Enterprise, host-provisioned and credit-buying organizations are never counted or limited.

  Values are runtime settings in `OPENGENI_SANDBOX_FLEET_LIMITS_JSON`, separate from the plan limits; unknown fields are ignored, so it can be set during a rolling deploy. The reaper records the fleet's state as metrics, with a page while the daily budget is spent. The running caps (including the pressure cap) and the daily budget read a new database function (migration 1486) that a later release grants; until then the young-organization limits apply, and pressure only with a cap of 0.

- Updated dependencies [d5cadac]
- Updated dependencies [515bc72]
- Updated dependencies [4ef5ef6]
- Updated dependencies [e09a38b]
  - @opengeni/contracts@6.28.0
  - @opengeni/runtime@6.28.0
  - @opengeni/codemode@6.28.0
  - @opengeni/tool-gateway@6.28.0
  - @opengeni/db@6.28.0
  - @opengeni/config@6.28.0
  - @opengeni/artifact-tool@6.28.0
  - @opengeni/capabilities@6.28.0
  - @opengeni/codex@6.28.0
  - @opengeni/core@6.28.0
  - @opengeni/decisions@6.28.0
  - @opengeni/documents@6.28.0
  - @opengeni/events@6.28.0
  - @opengeni/github@6.28.0
  - @opengeni/interaction@6.28.0
  - @opengeni/observability@6.28.0
  - @opengeni/storage@6.28.0
  - @opengeni/vaults@6.28.0
  - @opengeni/vaults-bitwarden@6.28.0
  - @opengeni/vaults-keeper@6.28.0
  - @opengeni/vaults-onepassword@6.28.0
  - @opengeni/vaults-protonpass@6.28.0
  - @opengeni/agent-proto@6.28.0
  - @opengeni/network@6.28.0
  - @opengeni/xai-subscription@6.28.0

## 6.27.1

### Patch Changes

- afcb2d6: `goal_update` with the goal's own text, success criteria and policy is now an idempotent no-op: it writes no revision, proposal or event and returns `outcome: "unchanged"` with a plain message, instead of failing on the objective-revision trigger. The files and Knowledge MCP surfaces now share the first-party guard that turns raw database errors into typed tool results, which name the kind of refusal (conflict, missing reference, broken data rule, value too long, not allowed) and log the error server-side only.
- d9fe279: `github_repository_attach` no longer refuses a repository that has commits as "empty". It decided emptiness from GitHub's repository `size`, which GitHub computes lazily and can report as 0 long after the first push, so a freshly pushed repository could not be attached for a long time. A repository now counts as empty only when GitHub lists no branch for it; when the branch list cannot be read, the repository is attached as before. Slack tasks likewise no longer skip a repository from the person's new-chat form because GitHub reports its size as 0; an empty one is kept, as a new chat in the app keeps it, and the sandbox starts it on an unborn branch.
- Updated dependencies [afcb2d6]
- Updated dependencies [02804ec]
  - @opengeni/db@6.27.1
  - @opengeni/contracts@6.27.1
  - @opengeni/core@6.27.1
  - @opengeni/documents@6.27.1
  - @opengeni/events@6.27.1
  - @opengeni/artifact-tool@6.27.1
  - @opengeni/capabilities@6.27.1
  - @opengeni/codemode@6.27.1
  - @opengeni/codex@6.27.1
  - @opengeni/config@6.27.1
  - @opengeni/decisions@6.27.1
  - @opengeni/github@6.27.1
  - @opengeni/interaction@6.27.1
  - @opengeni/observability@6.27.1
  - @opengeni/runtime@6.27.1
  - @opengeni/storage@6.27.1
  - @opengeni/tool-gateway@6.27.1
  - @opengeni/vaults@6.27.1
  - @opengeni/vaults-bitwarden@6.27.1
  - @opengeni/vaults-keeper@6.27.1
  - @opengeni/vaults-onepassword@6.27.1
  - @opengeni/vaults-protonpass@6.27.1
  - @opengeni/agent-proto@6.27.1
  - @opengeni/network@6.27.1
  - @opengeni/xai-subscription@6.27.1

## 6.27.0

### Minor Changes

- 5d63995: Sites can ask what each of their tools needs for the current viewer before a click: `site.tools.$readiness(targets)` (`POST /v1/workspaces/:id/tools/readiness`) answers `ready`, `confirm`, `choose_account`, `connect`, `reconnect`, `blocked`, `open_in_opengeni` or `unavailable`, with the account the tool runs as, and `site.tools.$onReadinessChange` fires after a connect, a reconnect, an "Always allow" or a reset. It reads the same authority as a call and never reaches the provider; calls still enforce everything.

  The Site tool confirmation shows which account the action runs as ("Shared with workspace" for a workspace account, "You" when none is involved). The checkbox now reads "Always allow on this Site from this account". The Site menu has "Reset allowed actions" (`POST /v1/workspaces/:id/tools/site-allowances/reset`).

  Typed failures: a tool set to Block answers 403 with `details.code` `tool_blocked` (Site code: `site_tool_blocked`); a confirmation a published address can't show is `site_tool_open_in_opengeni`. A tool server that couldn't be reached before anything was sent (refused connection, DNS failure, a tunnel that is gone, decided only at the MCP transport's own request) now answers 503 `upstream_unavailable` with `details.code` `tool_server_unreachable`, `retryable: true` and `outcomeUnknown: false` for every gateway caller instead of a 500 (Site code: `site_tool_upstream_unavailable`).

### Patch Changes

- 67d2dc5: The background renewal that keeps an agent's held browsers running no longer counts toward `opengeni_attached_browser_unavailable_total`. When a held browser sits in a person's own Chrome whose machine has gone offline, every two-minute renewal pass was counted as a refused browser operation, so the attached-browser alert fired although no agent or person saw a refusal. The renewal still skips such a browser and logs `browser.hold_failed`; refusals that an agent or person sees are counted as before.
- 5d63995: A connected account that needs more access for a tool now shows "Give {provider} more access" with Allow in the chat instead of a connect card, and Allow finds the account even when it is homed in another workspace. Site tool readiness reports `grant` (with the scopes needed) for such tools, and `unavailable` with reason `account` when the account's access is fixed and cannot be extended.
- 5d63995: An active account on either backend of a connector (its own sign-in or Nango) now counts as that connector's account. Connection health, the connector's account list and `GET /connect/accounts` match a Nango account to the connector it serves, so a working Nango account reads Connected, and removed or replaced native accounts no longer raise "Needs attention". `GET /connect/accounts` also lists Nango accounts and reads native accounts of a Nango-backed connector as needing sign-in, as the account inventory does. Your own account from another workspace that is off here and signed out now reads "Signed out" with Reconnect instead of offering a new sign-in.
- 8f1f5e2: Free compute is bounded for every kind of sandbox use, not only viewers. A held or denied Free or plan-less organization that has not bought credit or paid for a plan gets no sandbox at all: terminals, commands, background processes, browser and desktop sessions, viewers and new boxes for agent turns are refused, a turn that needs a box fails with a clear message instead of waiting forever, an already running box stays usable only while a turn holds it, and the reaper drains boxes no turn holds. A person who owns or administers such an organization carries the restriction into their other unpaid organizations.

  Free, young Free and plan-less organizations share one running-box budget of 2 across every holder kind, plus 2 running boxes and 12 box-hours per UTC day per organization and per person across their organizations. Past the daily budget no box starts and the reaper drains boxes no turn holds, while an in-flight turn finishes. Boxes that nothing uses drain after the viewer idle window, whatever holds them. All values are plan-limit settings (`OPENGENI_SANDBOX_PLAN_LIMITS_JSON`).

  Every new Modal box carries hard CPU and memory ceilings (2 cores / 4096 MiB for unpaid organizations, 16 cores / 32768 MiB for paid, Enterprise, host-provisioned and credit-buying organizations), and a create without them is refused. Unpaid boxes can be limited to an outbound CIDR/domain allowlist; Modal has no per-port egress rule, so SMTP cannot be blocked by port alone.

  A denied Free organization with no paid history is suspended from sandboxes, Site publishing, invitations, uploads and API keys until the decision is reversed or it buys credit; sign-in keeps working. Creating an additional organization now goes through the signup network checks and rate limit, and inherits its owner's review hold.

  An unpaid organization that bought credit is treated as paying: no per-person, daily or all-holder idle bounds. Paid, Enterprise and host-provisioned organizations are unaffected.

  Rollout: set the new plan-limit fields in `OPENGENI_SANDBOX_PLAN_LIMITS_JSON` only after this release runs everywhere, because older pods reject unknown fields. Defaults for `free`, `new` and `none`: `runningBoxesPerOrganization` 2, `runningBoxesPerPerson` 2, `boxSecondsPerOrganizationPerDay` 43200, `boxSecondsPerPersonPerDay` 43200, `idleDrainAllHolders` true; `restricted` is 0 for every count.

- 5d63995: Accounts held by Nango are listed by `GET /connect/accounts` with `backend: "nango"`, and the chat and Settings never start a native reconnect for them; a chat Reconnect opens the connector's own Connect instead. A workspace-shared Nango Google account reads as connected.
- 5d63995: A Site tool on an account with fixed access is refused as unavailable for that account instead of asking to reconnect, and a signed-out integration-platform account in the embeddable accounts list never starts a native sign-in: it reconnects through the host's `onReconnectViaConnector`, or says to sign in again from its connector.
- 5d63995: Site tools now run on a person's own account that was added in another workspace and turned on here ("Use it here"), the same account a chat in this workspace uses. Before, the Site's tool gateway read that credential in the current workspace, found nothing, and the call failed with `tool_unavailable`.

  When the provider can't read what an action would do because the account must allow more access, the confirmation now answers 409 with `details.code` `tool_connection_needs_more_access` (with the connection and scopes) instead of a generic 422; signing in again answers `tool_connection_needs_attention`, and a provider refusal for that account answers 403 `tool_unavailable_for_account`. Site code receives the new typed code `site_tool_grant_required`, or `site_tool_reconnect_required` and `site_tool_permission_denied`.

- Updated dependencies [5d63995]
- Updated dependencies [c3ca657]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [8f1f5e2]
- Updated dependencies [5d63995]
- Updated dependencies [d85f57f]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [d51e6e5]
  - @opengeni/runtime@6.27.0
  - @opengeni/capabilities@6.27.0
  - @opengeni/contracts@6.27.0
  - @opengeni/db@6.27.0
  - @opengeni/core@6.27.0
  - @opengeni/config@6.27.0
  - @opengeni/artifact-tool@6.27.0
  - @opengeni/codemode@6.27.0
  - @opengeni/codex@6.27.0
  - @opengeni/decisions@6.27.0
  - @opengeni/documents@6.27.0
  - @opengeni/events@6.27.0
  - @opengeni/github@6.27.0
  - @opengeni/interaction@6.27.0
  - @opengeni/observability@6.27.0
  - @opengeni/storage@6.27.0
  - @opengeni/tool-gateway@6.27.0
  - @opengeni/vaults@6.27.0
  - @opengeni/vaults-bitwarden@6.27.0
  - @opengeni/vaults-keeper@6.27.0
  - @opengeni/vaults-onepassword@6.27.0
  - @opengeni/vaults-protonpass@6.27.0
  - @opengeni/agent-proto@6.27.0
  - @opengeni/network@6.27.0
  - @opengeni/xai-subscription@6.27.0

## 6.26.0

### Minor Changes

- c8efcb0: The Excel add-in on Mac and Windows now signs in through the person's own browser, where their saved sign-ins, passwords and passkeys work, instead of Office's embedded window. The pane shows "Continue in your browser" with a short code; the person types it on the browser page and chooses Allow. The new `/v1/native-app/relays` routes carry the sign-in back to the pane: relays last five minutes, are single-use and rate-limited, release the code only to the pane's PKCE verifier, and are approved only with the pane's code. The SDK adds `createNativeAppRelay`, `approveNativeAppRelay` and `pollNativeAppRelay`. Excel on the web keeps its sign-in window. The Mac install steps on `/excel` now say that the `wef` folder usually has to be created.

### Patch Changes

- 8fae328: Connected tools that can do a task now win over a Connect card for an unconnected alternative. Tool search no longer shows an integration's Connect card by itself when the chat already has a connected account of the same kind (Outlook Mail beside an unconnected Gmail); the search result still names the integration, and the agent can show its card when the person asked for it. In the agent's integration catalog search, a service the person can already use in the chat comes before a same-category service they would still have to connect, unless the request names the unconnected service. The per-turn connector availability notice now says that a configured but unavailable connector is needed only when the person named it or no loaded tool can do the task.
- c8efcb0: Reconnect works again for MCP sign-ins whose catalog domain differs from their server's host, such as Sentry (sentry.io, mcp.sentry.dev) and Stripe (stripe.com, mcp.stripe.com). Connect saves an account under the server's host, while Reconnect on the Capabilities page sent the catalog's domain, and the sign-in start only accepted an exact match, so it answered "connection not found" ("It may have been removed"). Reconnect now signs in to the exact connection it names, for the same server, under the provider domain that connection was saved with; a built-in profile's fixed domain is still required. Turning the connector off and connecting again is no longer needed.
- 47eb375: One verified account is now one connection, on every backend. Connections record a server-owned `account_identity_key` (the integration and the verified provider account), and the database allows one live connection per organization, owner and key, so a racing or legacy writer can no longer save a second connection to the same account; it fails as "already connected" instead. OAuth MCP logins, Nango connections and provider OAuth connections (personal GitHub and others) set it.

  Opengeni also no longer pays for two Nango connections for the same account. When a person connects the same verified account to the same Nango integration in several organizations, every organization's row now points at one shared Nango connection, and that connection is deleted in Nango only when the last row referencing it is gone. Reconnects, refused or failed connect attempts and disconnects release the replaced connection through the same reference check, and the worker now sweeps Nango every 15 minutes: for connections this release made (tagged with the deployment), it merges leftover duplicates, deletes abandoned and cascade-orphaned connections, and deletes connections whose refresh has failed for 24 hours. Older, untagged connections are left to `integrations:nango orphans`. Disconnecting a Nango-managed Google app still does not revoke the grant at Google, because Nango's OAuth client is shared across the person's connections.

  Email accounts are matched case-insensitively, and scopes Nango could not report never move another organization's connection onto a narrower one.

  Reconnecting the same verified account no longer breaks running turns: the connection keeps its authority generation when the new grant includes every scope it had, so tool calls in a turn accepted before the reconnect no longer fail with "Authentication required". A different account, fewer scopes, a revoke or a status change still end that authority.

  While a release rolls out, or after a rollback to an older release, pods of the older release still delete a replaced Nango connection directly; a connection shared by this release can then be revoked in another organization and must be reconnected there.

- c8efcb0: A provider that refuses a connection now says so, instead of "This connection link is no longer valid or was already used". Some providers redirect a refusal back with only an error and no state; Fiken does when the signed-in Fiken user is not approved for the app. Every OAuth callback (Fiken, curated provider OAuth, MCP, social, personal GitHub and the Slack bot install) treated the missing state as a stale link. They now report the provider's refusal (cancelled for `access_denied`, refused otherwise), and Fiken says the Fiken user may not be approved for the app yet.
- Updated dependencies [6d7ea1e]
- Updated dependencies [b6b3579]
- Updated dependencies [8fae328]
- Updated dependencies [8fae328]
- Updated dependencies [47eb375]
- Updated dependencies [c8efcb0]
- Updated dependencies [33dd6da]
- Updated dependencies [5e3441a]
- Updated dependencies [c8efcb0]
- Updated dependencies [e1199c0]
  - @opengeni/contracts@6.26.0
  - @opengeni/db@6.26.0
  - @opengeni/core@6.26.0
  - @opengeni/runtime@6.26.0
  - @opengeni/tool-gateway@6.26.0
  - @opengeni/codemode@6.26.0
  - @opengeni/xai-subscription@6.26.0
  - @opengeni/artifact-tool@6.26.0
  - @opengeni/capabilities@6.26.0
  - @opengeni/codex@6.26.0
  - @opengeni/config@6.26.0
  - @opengeni/decisions@6.26.0
  - @opengeni/documents@6.26.0
  - @opengeni/events@6.26.0
  - @opengeni/github@6.26.0
  - @opengeni/interaction@6.26.0
  - @opengeni/observability@6.26.0
  - @opengeni/storage@6.26.0
  - @opengeni/vaults@6.26.0
  - @opengeni/vaults-bitwarden@6.26.0
  - @opengeni/vaults-keeper@6.26.0
  - @opengeni/vaults-onepassword@6.26.0
  - @opengeni/vaults-protonpass@6.26.0
  - @opengeni/agent-proto@6.26.0
  - @opengeni/network@6.26.0

## 6.25.0

### Minor Changes

- 61abc98: Opengeni Console on its own host now signs in with the person's Opengeni account on the app host: signed in to the app, they reach Console without a second sign-in; signed out, the app's sign-in runs first (email, Google, GitHub and passkeys) and brings them back to the Console page and organization they were opening. The app hands Console a single-use code that expires in sixty seconds, is stored only as a hash, and is bound to the person, a verifier in a host-only Console cookie and a configured Console origin; Console redeems it for its own session (`/v1/console-sign-in/start`, `/authorize`, `/callback`) and records each handoff in the audit log as `auth.console_sign_in_handoff`. Console's Sign out waits on a signed-out page with Continue, so it never signs straight back in. Console's own email and Google sign-in stay available as a fallback. No new settings; the handoff is off in the `dual` and `broker` browser session-set modes.

### Patch Changes

- e126cb5: Documents, spreadsheets and presentations can now be deleted from the Artifacts list. Their ⋯ menu has **Delete…**, which asks first. Deleting archives the artifact: it leaves the Artifacts list and the chat's artifact panel and no longer opens. The new `POST /v1/workspaces/:workspaceId/editable-artifacts/:artifactId/archive` route and `client.archiveEditableArtifact` do the same and need `artifacts:publish`.
- f99f940: The agent offers each service's Connect card once. When the deployment has its own integration for a service (Gmail, Google Calendar, Google Drive, Slack, X, Reddit, or one served through Nango), a public-registry entry for the same service is no longer listed beside it, and a card requested for that entry is the built-in's card. When the organization's integration policy turns a built-in integration off, the agent gets no card for it or its registry duplicate and is told the integration is turned off for the organization. The same applies to a marketplace plugin that adds nothing but such an integration's own MCP endpoint (for example the Gmail plugin). Signing in to Gmail's, Google Calendar's, Google Drive's or Slack's own MCP endpoint as a custom MCP server is refused the same way while the organization has that integration turned off. Google connectors served through Nango can be connected even when this deployment's own Google sign-in setup is unavailable. Registry entries for other services, entries already turned on in a workspace, and deployments without the built-in integration are unchanged.
- 81570f9: Several connections to the same tool server can now be told apart by people and agents. A connection has an optional `label`, a name its owner sets when connecting (`label` on create, an optional Name field in the key form and Connect's credential step) and changes or clears later (`PATCH .../connections/{id}` with `{ "label": … }`, or Rename on the connector page). Labels follow one rule everywhere: the provider's verified identity, else the person's name, else `<domain> account`; when two accounts with the same scope would still read the same, agents and account lists add when each was connected (then the time, then a short ID). A rename is display only: it changes neither the connection's version nor its authority, and reaches agents from the next turn.
- f99f940: Connecting an integration no longer gets stuck on a sign-in client the provider has forgotten. Opengeni reuses the OAuth client it registered with a provider such as Supabase, and when that provider has since deleted it, Connect ended on the provider's "Unrecognized client_id" page every time. Opengeni now checks that the provider still knows the client before reusing it, and registers a new one when the provider says it doesn't.

  A connection this deployment can't connect, because the provider only accepts apps it has approved (Dropbox, for one) and no client is registered with it here, now shows up when you search Capabilities for it. It's marked Unavailable and its page says why, instead of the search saying nothing matches. Other listings of the same provider, such as a server a plugin brings, are marked the same way and no longer offer a Connect that can't finish, and a provider that refuses to let apps register now gets a plain explanation instead of "dynamic client registration failed with HTTP 403".

- f99f940: Adding a second account of a service such as Linear no longer fails with "Reconnect your existing account once, then add another" just because the service was slow to say which account the first login belonged to. The account check is tried once more when it times out or fails briefly, and before a new account is refused, the person's earlier logins whose account was never confirmed are checked again with their own saved sign-in. If an earlier login still can't be confirmed, the refusal stays as before.
- f99f940: Sentry and Apollo connections now show the signed-in account (email or name, plus the Sentry organization when there is only one) instead of a generic "Sentry account" or "Apollo.io account", and you can connect more than one account of each. Stripe connections are recognised again with Stripe's current account answer and are labelled with the account's email and business name when it has them. When an Atlassian tool needs a site and several are available, the message the agent gets now lists each site's URL next to its name and cloud ID.
- f99f940: Opengeni now says correctly who sent a Slack message. A message sent with your own Slack account is posted under your name, but Slack also marks the Opengeni app it went through, so Opengeni sometimes said the bot had sent it. The send result now says which account a message was posted as (`postedAs`: your own account, naming the app only as the route it went through, or the Opengeni Slack bot). Channel and thread reads with your own account mark your own messages with `postedByYou`.

  When you mention Opengeni, it now sees messages that apps and bots posted. The surrounding channel or thread messages, and the `slack_bot_*` history reads, name the app that posted each message and include text an app put in attachments or blocks. Replies that apps post in a thread, and posts people send through an app, are kept as context for the next mention in that thread. They never start or stop a task, and Opengeni's own posts are still left out.

- bfd2970: Boxes kept warm only by open session pages are now also bounded after admission. A box a turn, process or readiness hold kept warm becomes viewer-only when that holder leaves, and a viewer-only hold had no end. The sandbox reaper now drains a warm box whose every holder is a viewer and whose sessions have no open work after 30 minutes without use (`OPENGENI_SANDBOX_VIEWER_IDLE_DRAIN_MS`, `0` disables): the server measures use from viewer attaches and turns, and the web client extends it by reporting on each attach and heartbeat how long ago the person last used the page (`lastInteractionAgeMs`), so an active person with an open tab keeps their box. Only a person's own signed-in session can report interaction; the API ignores it from API keys (including personal ones) and delegated or service callers, so their viewers are bounded by server-observed activity. For one more idle window after an idle drain, a re-attach without newer interaction or session activity is refused, so an unattended page cannot keep a box warm; the person's next interaction re-attaches and the box resumes from its saved workspace. The reaper also drains the least recently active viewer-only boxes over `OPENGENI_SANDBOX_MAX_VIEWER_ONLY_BOXES_PER_WORKSPACE` or the plan tier's `viewerOnlyBoxesPerOrganization`, taking only boxes nobody used for five minutes. Drains are logged with their reason and counted in `opengeni_sandbox_viewer_only_drains_total{reason}`.

  Organizations a host provisioned (the organization's own external source is set and is not a signup one; a workspace's external source never counts, since members can set it) resolve to a new `embedded` plan tier, unbounded by default and configurable in `OPENGENI_SANDBOX_PLAN_LIMITS_JSON`. `embedded` and `enterprise` organizations are also outside the per-workspace viewer-only limit and the reaper's drains; operators put other organizations that must not be bounded on `enterprise`. The `restricted` tier now applies only while promotion enforcement is on. A new `new` tier covers Free self-serve organizations in their first three days (`organizationsYoungerThanMs` in the tier; 1 viewer-only box per organization and per member, 3 running boxes), and tiers apply whatever credential the caller uses. Joining a box that a live process or Browser/ComputerSession keeps warm no longer counts as one more viewer-only box, and a 429 for a computer limit gets its own message in the web client instead of the viewer-limit one. Viewer attach refusals (429) now carry a machine-readable `details.viewerRefusal` (`viewer_idle`, `computer_limit`, `warm_allowance`), which the web client uses instead of the message.

- Updated dependencies [e126cb5]
- Updated dependencies [f99f940]
- Updated dependencies [43435d5]
- Updated dependencies [61abc98]
- Updated dependencies [81570f9]
- Updated dependencies [f99f940]
- Updated dependencies [bb55e5d]
- Updated dependencies [43435d5]
- Updated dependencies [7f09ad6]
- Updated dependencies [e126cb5]
- Updated dependencies [f99f940]
- Updated dependencies [f99f940]
- Updated dependencies [43435d5]
- Updated dependencies [bfd2970]
  - @opengeni/contracts@6.25.0
  - @opengeni/core@6.25.0
  - @opengeni/db@6.25.0
  - @opengeni/capabilities@6.25.0
  - @opengeni/config@6.25.0
  - @opengeni/runtime@6.25.0
  - @opengeni/artifact-tool@6.25.0
  - @opengeni/codemode@6.25.0
  - @opengeni/codex@6.25.0
  - @opengeni/decisions@6.25.0
  - @opengeni/documents@6.25.0
  - @opengeni/events@6.25.0
  - @opengeni/github@6.25.0
  - @opengeni/interaction@6.25.0
  - @opengeni/observability@6.25.0
  - @opengeni/storage@6.25.0
  - @opengeni/tool-gateway@6.25.0
  - @opengeni/vaults@6.25.0
  - @opengeni/vaults-bitwarden@6.25.0
  - @opengeni/vaults-keeper@6.25.0
  - @opengeni/vaults-onepassword@6.25.0
  - @opengeni/vaults-protonpass@6.25.0
  - @opengeni/agent-proto@6.25.0
  - @opengeni/network@6.25.0
  - @opengeni/xai-subscription@6.25.0

## 6.24.1

### Patch Changes

- e4c5c29: Free-credit farm detection now sees organizations created through the legacy `POST /v1/organizations` route, and counts the networks new owners sign in from. That route writes the same self-serve setup receipt and Free eligibility as organization onboarding but never passed the signup network, so the per-network rate limit, the velocity rule and its observations never saw it; a farm used it for 664 organizations from 52 addresses in one evening without a single hold. The route now records the trusted client network, applies the same rate limit (HTTP 429) and evaluates the new and recent same-network organizations after commit. The velocity rule (`ip-velocity-v1`) also counts, per exact network an owner signed in from around setup, the new organizations whose owners signed in from it around their own setup, and holds at the existing threshold (rule `ip-velocity-sign-in-v1`), so a setup without a signup network or from a rotating address is still caught. Same mode, window and threshold; manual decisions and operator releases kept; invited members never counted; prefixes alone never hold; keyed hashes only; bounded and fail-open.
- Updated dependencies [f041392]
- Updated dependencies [5fd2c21]
- Updated dependencies [e4c5c29]
  - @opengeni/db@6.24.1
  - @opengeni/config@6.24.1
  - @opengeni/contracts@6.24.1
  - @opengeni/core@6.24.1
  - @opengeni/documents@6.24.1
  - @opengeni/events@6.24.1
  - @opengeni/github@6.24.1
  - @opengeni/runtime@6.24.1
  - @opengeni/storage@6.24.1
  - @opengeni/codemode@6.24.1
  - @opengeni/artifact-tool@6.24.1
  - @opengeni/capabilities@6.24.1
  - @opengeni/codex@6.24.1
  - @opengeni/decisions@6.24.1
  - @opengeni/interaction@6.24.1
  - @opengeni/observability@6.24.1
  - @opengeni/tool-gateway@6.24.1
  - @opengeni/vaults@6.24.1
  - @opengeni/vaults-bitwarden@6.24.1
  - @opengeni/vaults-keeper@6.24.1
  - @opengeni/vaults-onepassword@6.24.1
  - @opengeni/vaults-protonpass@6.24.1
  - @opengeni/agent-proto@6.24.1
  - @opengeni/network@6.24.1
  - @opengeni/xai-subscription@6.24.1

## 6.24.0

### Patch Changes

- 8924854: Connecting an API integration (OpenAPI, GraphQL or built-in definition) no longer fails with a 500 when another person in the workspace already has a personal instance of it at an older revision. A new revision moves every instance to it, and the facet binding check looked up the other person's personal Connection as the caller, who cannot see it; an update that keeps a binding's Connection and tenant is no longer checked again (migration 1453). Inserts and Connection changes are checked as before.

  A failed preview or install in Connect now frees the attempt, so "Add selected tools" can be tried again instead of answering 409 "in flight or uncertain". Only operations that read their source and write in one transaction opt in (`releaseClaimOnFailure`); operations with provider effects keep their claim.

- 8924854: Outlook Mail, Outlook Calendar, Outlook Contacts and OneDrive now offer a reviewed set of tools with hand-written names and descriptions (25, 20, 13 and 19 operations, down from 150, 177, 76 and 452), instead of every Graph operation under their path prefixes. Retained operations keep their tool ids. When an install moves to a new revision (including other people's instances moved by someone else's install), one that had every tool gets every tool of the new revision, and one whose chosen tools left the set gets the generic tools so those operations stay reachable; other choices are kept as they were. Free/busy schedules no longer need approval (they only read).

  A reviewed definition can opt in to `genericPathScope`: a find tool searches the reviewed document's operations under its prefixes, and a read tool (GET) and a change tool (other methods, Ask by default) call one of them by its concrete path, which must match an in-scope operation segment by segment. The four Graph definitions above opt in with their earlier prefixes, so rare operations stay reachable.

  Reviewed allowlist entries accept `put` and `delete`, a reviewed `summary` and `operationId`, and a `requestPath` naming other path parameters than the provider's (unnamed ones are dropped, new ones described with `pathParameterDescriptions`).

  Every Microsoft Graph definition now reads a commit-pinned Graph OpenAPI document checked against its SHA-256 (`source.pinned`), not msgraph-metadata's moving master branch, so upstream changes no longer create new revisions on their own. `bun scripts/graph-openapi-pin.ts --diff <commit>` shows the operation changes before the pin is moved.

- Updated dependencies [8924854]
- Updated dependencies [0ad29b9]
- Updated dependencies [24104b1]
- Updated dependencies [8924854]
- Updated dependencies [e6c9e45]
- Updated dependencies [b9baad4]
- Updated dependencies [8924854]
- Updated dependencies [c0248a5]
- Updated dependencies [1b544b0]
- Updated dependencies [477f1db]
  - @opengeni/core@6.24.0
  - @opengeni/db@6.24.0
  - @opengeni/codex@6.24.0
  - @opengeni/runtime@6.24.0
  - @opengeni/capabilities@6.24.0
  - @opengeni/contracts@6.24.0
  - @opengeni/config@6.24.0
  - @opengeni/documents@6.24.0
  - @opengeni/events@6.24.0
  - @opengeni/artifact-tool@6.24.0
  - @opengeni/codemode@6.24.0
  - @opengeni/decisions@6.24.0
  - @opengeni/github@6.24.0
  - @opengeni/interaction@6.24.0
  - @opengeni/observability@6.24.0
  - @opengeni/storage@6.24.0
  - @opengeni/tool-gateway@6.24.0
  - @opengeni/vaults@6.24.0
  - @opengeni/vaults-bitwarden@6.24.0
  - @opengeni/vaults-keeper@6.24.0
  - @opengeni/vaults-onepassword@6.24.0
  - @opengeni/vaults-protonpass@6.24.0
  - @opengeni/agent-proto@6.24.0
  - @opengeni/network@6.24.0
  - @opengeni/xai-subscription@6.24.0

## 6.23.0

### Patch Changes

- c0089e1: The agent editor shows an agent's image icon and keeps it when other fields are saved, instead of clearing it.

  An agent's Slack rows (`GET /agents/:id/slack`) carry the Opengeni app's name in each Slack workspace as optional `botDisplayName`, so the agent page shows how people really ask it there (for example `@Opengeni Staging Release Scribe`); without it, clients use `@Opengeni`.

- adc2409: A Business Central address is never read by dropping part of its path. An address such as `businesscentral.dynamics.com/opengenitest2026/Production`, whose first segment is neither a tenant ID nor a domain, used to connect an environment named `opengenitest2026` and ignore `Production`, so every query failed with "Environment does not exist". Such addresses, and addresses with more after the environment than a web client page, are now refused with what to paste instead: the address bar while Business Central is open, or `businesscentral.dynamics.com/<tenant>.onmicrosoft.com/<environment>`. Tenant ID or domain with environment, environment only, and `?company=` addresses work as before. `microsoftDynamicsAddressProblem` returns that explanation; `custom_mcp_setup_request` answers with it and adding such an address as an MCP server is refused with 422.

  When an agent publishes a Site and its turn's account bindings can't be read, the publication is now refused with a clear error instead of declaring only the publisher's own account routes (which left the Site's tools working only for the publisher).

- f6a7c28: Connect cards can ask for connect-time inputs. An integration whose connections each need a value first (Microsoft Dynamics: the environment's address) declares those inputs in `@opengeni/contracts/capability-connect-inputs`. `capability_authorization_request` and tool discovery now post its Connect card, which asks the person for the value in one field with one Connect action, instead of answering `input_required` with no card. The agent can prefill a value with the tool's new `inputs` argument; it is used only when it follows the entry's rule. Catalog matches list the inputs as `setup.connectInputs`, the card payload carries them as `capability.inputs`, and capability creation takes `connectFor` with `connectInputs`, so the API applies the same rule to what the person entered and returns the connection already in the workspace for the same endpoint.

  A runtime guard stops repeated identical tool calls. Once one exact call has returned the same result 8 times in a row in a turn, an identical call started within 30 seconds of the last one returns a short notice instead of running, and the run continues. Calls whose results change, and polling slower than 30 seconds, are unaffected.

- 892b27b: An agent attempt's request no longer fails with HTTP 500 when the attempt's turn moves on while the request is in flight. This covers the first-party MCP routes (`/mcp`, `/mcp/docs`, `/mcp/files`), the `/files/*` and artifact routes, and every other workspace route that enters the agent's request context. The live-attempt check passed, but the attempt's learning-policy read then went through the database's own attempt fence, which refused ("Knowledge turn attempt is stale"), and that refusal escaped as an internal error. The same happened when a route's own file-owner check found the attempt stale after the request context was entered. These cases now get the same 403 `agent_attempt_caller_stale` answer as any other stale attempt.
- dd981d4: A Site's direct call to a tool set to Ask first now shows the in-Site Send/Cancel confirmation for a signed-in person instead of failing with HTTP 500 ("The workspace could not complete the request"). The confirmation prompt (`POST /v1/workspaces/{workspaceId}/tools/site-consent`) reads what the call would do on the viewer's own account under the same request fence as the call, and that fence requires the person's fresh grant, which only the other targeted tool routes passed. The prompt route now passes it too, so Send approves and runs the call once and Cancel runs nothing.
- 37c35ed: Task-note tools now explain a refused call instead of returning the raw database error. A save into a task tree that already holds its 500 active notes says so and points to task_note_archive; an unknown note, a reused operation ID, a note that is no longer active, a superseded attempt, invalid input and a brief database outage each get their own typed error code and next step. Any other first-party tool that fails with a raw database error now returns a short typed error with its SQLSTATE, and never the query, its parameters or the caller's own text.
- f0cc559: Listing workspace files now costs about one page instead of the whole account. The listing filtered every ready file in the account with one OR predicate (shared files in this workspace, or the reader's private files that reach it), so Postgres could not use the workspace creation-time index; it ran the Google Drive authorization function on every row, then sorted and limited. That function writes and deletes a runtime row per call, so an account with about 100k files took many minutes for a page of five. The listing now reads newest-first candidates from separate ordered index walks (shared files, the reader's own private files in this workspace, and the reader's own private files that reach it from elsewhere), merges them, and runs the authorization only on the page's candidates, fetching more only when a candidate is rejected. Visibility rules and the cursor format are unchanged. Four partial indexes are built concurrently, and a CHECK records that a private file has exactly one owner (added NOT VALID, then validated). A cancelled or abandoned files request now cancels its database query and returns 499 instead of leaving the query running.
- Updated dependencies [c0089e1]
- Updated dependencies [c0089e1]
- Updated dependencies [982cce9]
- Updated dependencies [9dd96b0]
- Updated dependencies [adc2409]
- Updated dependencies [f6a7c28]
- Updated dependencies [1d7e007]
- Updated dependencies [892b27b]
- Updated dependencies [5ba261b]
- Updated dependencies [cfde5ba]
- Updated dependencies [37c35ed]
- Updated dependencies [32a19a3]
- Updated dependencies [621f4d2]
- Updated dependencies [92a5650]
- Updated dependencies [f0cc559]
  - @opengeni/contracts@6.23.0
  - @opengeni/db@6.23.0
  - @opengeni/runtime@6.23.0
  - @opengeni/core@6.23.0
  - @opengeni/capabilities@6.23.0
  - @opengeni/artifact-tool@6.23.0
  - @opengeni/vaults-protonpass@6.23.0
  - @opengeni/codemode@6.23.0
  - @opengeni/codex@6.23.0
  - @opengeni/config@6.23.0
  - @opengeni/decisions@6.23.0
  - @opengeni/documents@6.23.0
  - @opengeni/events@6.23.0
  - @opengeni/github@6.23.0
  - @opengeni/interaction@6.23.0
  - @opengeni/observability@6.23.0
  - @opengeni/storage@6.23.0
  - @opengeni/tool-gateway@6.23.0
  - @opengeni/vaults@6.23.0
  - @opengeni/vaults-bitwarden@6.23.0
  - @opengeni/vaults-keeper@6.23.0
  - @opengeni/vaults-onepassword@6.23.0
  - @opengeni/agent-proto@6.23.0
  - @opengeni/network@6.23.0
  - @opengeni/xai-subscription@6.23.0

## 6.22.0

### Patch Changes

- 3bf1c71: A Connected Machine command's completion no longer reaches its session minutes late on a slow uplink. The agent sent the few-byte completion notice, its retries and its operation inventory through the same first-in-first-out connection as command output, so the notice waited behind every output frame already queued (or was dropped from a full queue) until the next reconnect. The agent now sends them on its control connection, repeating an unacknowledged completion with every heartbeat. Opengeni's collector also used to give up on a completed command's output after five seconds without it, attach again (queuing the same frames once more) and back off for up to five minutes; it now follows one attachment until the exit arrives or its claim budget ends. `replayConnectedCommandOutput` requires a deadline for terminal replays. Failed completion, inventory collection, probe, settlement and output release warnings now carry a closed `reason` code (`claim_deadline`, `exit_frontier_not_reached`, `exit_frontier_mismatch`, `output_transport_unavailable`, `control_<code>`, `database_<sqlstate>` or `unclassified`), exported by the new `connectedCommandFailureReason`, since telemetry does not export error text.
- c36183c: Disconnecting a Google account (Gmail, Drive, Calendar or a Google integration) now ends Opengeni's access at Google too: the disconnected connection no longer keeps any Google tokens, and the grant is revoked with Google once the disconnect is saved. Google revokes a grant for every connection of that Google account, so while another of your connections of the same account is still connected, the grant stays at Google and only the disconnected connection's tokens are deleted. When Google can't be reached, the stored tokens are still deleted. Other services disconnect as before.

  `revokeConnection` accepts `replacementCredentialEncrypted` to replace the stored credential in the same write.

- 07ecbcc: Skills whose SKILL.md description is a multi-line YAML block install again: the installed Skill's summary folds line breaks into spaces, and any remaining invalid Skill metadata returns a 422 instead of a server error. Chat titles now work on chat-API routes that report unset usage counters as null, and a failed title logs a content-free reason (the failing stage, error name and provider status or code).
- Updated dependencies [1f25da5]
- Updated dependencies [3bf1c71]
- Updated dependencies [6597d38]
- Updated dependencies [d50092b]
- Updated dependencies [3604f11]
- Updated dependencies [c36183c]
- Updated dependencies [0d72a8b]
- Updated dependencies [07ecbcc]
- Updated dependencies [c105ed2]
  - @opengeni/db@6.22.0
  - @opengeni/runtime@6.22.0
  - @opengeni/contracts@6.22.0
  - @opengeni/observability@6.22.0
  - @opengeni/core@6.22.0
  - @opengeni/documents@6.22.0
  - @opengeni/events@6.22.0
  - @opengeni/artifact-tool@6.22.0
  - @opengeni/capabilities@6.22.0
  - @opengeni/codemode@6.22.0
  - @opengeni/codex@6.22.0
  - @opengeni/config@6.22.0
  - @opengeni/decisions@6.22.0
  - @opengeni/github@6.22.0
  - @opengeni/interaction@6.22.0
  - @opengeni/storage@6.22.0
  - @opengeni/tool-gateway@6.22.0
  - @opengeni/vaults@6.22.0
  - @opengeni/vaults-bitwarden@6.22.0
  - @opengeni/vaults-keeper@6.22.0
  - @opengeni/vaults-onepassword@6.22.0
  - @opengeni/vaults-protonpass@6.22.0
  - @opengeni/agent-proto@6.22.0
  - @opengeni/network@6.22.0
  - @opengeni/xai-subscription@6.22.0

## 6.21.0

### Patch Changes

- 6ac2cd4: A Site that uses a connected account now works for everyone who opens it. Publishing a Site that calls the publisher's own account (as an agent sees it) also declares that connector, so another viewer runs the call on their own account, or gets the Connect card when they have none, instead of `API 404: tool_unavailable`. A Site published before this that still points only at another person's account answers with `details.code` `site_tool_not_available_for_viewer` and a message saying to publish it again; the Site receives that code instead of a bare unavailable tool.

  For an agent, the publisher's accounts are its turn's own account routes, and the publication accepts the connector declared alongside each of them. A retry with the tools as originally declared replays the same publication. A list that pairing would push past the 128-tool limit is refused with a message, instead of being left working only for the publisher.

  When a Site's tool call can't complete, the viewer now sees a clear state in the Opengeni frame instead of a raw error such as `API 404: tool_unavailable`, and the Site receives a typed `code` it can read: Reconnect for an account whose sign-in stopped working (`site_tool_reconnect_required`, signing in to that same account, personal or shared; a call Opengeni refused before sending it then runs again, while a provider's result asking to sign in again is returned for the Site to call again), a plain refusal that names the system for a provider's permission error (`site_tool_permission_denied`, e.g. "Microsoft Dynamics didn't allow this for your account."), a message asking the Site owner to publish again (`site_tool_not_available_for_viewer`), and a readable message for anything else (`site_tool_unavailable`). Try again is offered only when Opengeni confirms the call ran nothing and the refusal isn't definitive, and it reuses the same operation id. A dropped connection, a 5xx or an untyped error on a call may have run, so it says to check before trying again (`site_tool_outcome_unknown`) and is never run again. The original error stays behind Details. Calls that fail the same way at once share one message. `createSiteToolBridge` takes `recoverToolCall` for this host UI and exports `SiteToolCallFailedError`; Site consent accounts carry the viewer's `connectionId`, `capabilityId` and whether it is `shared`; a tool call that needs its connection signed in again carries `structuredContent.error.code` `connection_auth_needed`, and the Dynamics bridge marks Microsoft's permission refusals `provider_permission_denied`.

  For Site authors: a failed `site.tools` call now rejects with one of the `site_tool_*` codes above. The original code (`not_found`, `upstream_unavailable`, `tool_connection_needs_attention`, ...) stays readable on `error.details.code`. A provider's error result is unchanged (its `content` and `structuredContent.error`) and gains `structuredContent.siteToolFailure` with the typed code and the viewer's sentence. `OpenGeniSiteBridgeError` has an optional `details`.

  Microsoft Dynamics connections are personal by default but can now be shared with the workspace: the connect card offers "This workspace" and the API no longer refuses workspace ownership. Everyone then acts with the sharing person's Dynamics security roles.

  The generic Microsoft Dynamics catalog entry now reflects environments already added to the workspace. When one is usable in the chat, `capability_catalog_search` and `capability_authorization_request` report it as ready and name it, instead of asking for an environment address. When the only one still needs the person's sign-in, the request shows that environment's own Connect card.

  A Dynamics 365 (Dataverse), Business Central or Finance and Operations connector's tool permissions now list the tools agents actually run through Opengeni's Web API bridge, instead of asking the environment's hosted MCP server, which failed with "Could not load the connector's tools" when the environment doesn't allow that MCP client.

  The Connect card keeps showing a connection as done after a reload or account switch when the chat already uses it, and setup card results tell the agent the chat continues on its own once the person finishes.

  - A prepared key setup (an agent's proposed MCP server) now lets the agent continue the request once it is connected, as other setup cards do.
  - A confirmation dialog opened from a form field (such as "Make this person a workspace admin?" in Add people) no longer also submits the form behind it, which added the person with the role chosen before the confirmation.
  - When a Site conversation starts waiting for the person, such as an approval from the Site's own `ai.run`, the Site's chat panel opens it.

- Updated dependencies [92396d0]
- Updated dependencies [7d0d52b]
- Updated dependencies [2349f2d]
- Updated dependencies [ef4c334]
- Updated dependencies [ce864c0]
- Updated dependencies [ff6dd8d]
- Updated dependencies [3a1bc06]
- Updated dependencies [6ac2cd4]
- Updated dependencies [6acbb24]
  - @opengeni/db@6.21.0
  - @opengeni/runtime@6.21.0
  - @opengeni/config@6.21.0
  - @opengeni/contracts@6.21.0
  - @opengeni/core@6.21.0
  - @opengeni/documents@6.21.0
  - @opengeni/events@6.21.0
  - @opengeni/github@6.21.0
  - @opengeni/storage@6.21.0
  - @opengeni/artifact-tool@6.21.0
  - @opengeni/capabilities@6.21.0
  - @opengeni/codemode@6.21.0
  - @opengeni/codex@6.21.0
  - @opengeni/decisions@6.21.0
  - @opengeni/interaction@6.21.0
  - @opengeni/observability@6.21.0
  - @opengeni/tool-gateway@6.21.0
  - @opengeni/vaults@6.21.0
  - @opengeni/vaults-bitwarden@6.21.0
  - @opengeni/vaults-keeper@6.21.0
  - @opengeni/vaults-onepassword@6.21.0
  - @opengeni/vaults-protonpass@6.21.0
  - @opengeni/agent-proto@6.21.0
  - @opengeni/network@6.21.0
  - @opengeni/xai-subscription@6.21.0

## 6.20.1

### Patch Changes

- 66b7a83: People without access to a workspace can open its Slack link again. The Slack user-link routes (`POST …/integrations/slack/user-link-intents`, `GET …/:requestId`, and `POST …/:requestId/link`, `/request-access` and `/cancel`) were behind the workspace access check, so an organization member outside the workspace got "workspace access denied" instead of linking their Slack account, and anyone else couldn't ask for access. The routes keep their own checks (a managed sign-in, the signed Slack link or the request it prepared for that person, and workspace-scoped reads and writes).
  - @opengeni/agent-proto@6.20.1
  - @opengeni/artifact-tool@6.20.1
  - @opengeni/capabilities@6.20.1
  - @opengeni/codemode@6.20.1
  - @opengeni/codex@6.20.1
  - @opengeni/config@6.20.1
  - @opengeni/contracts@6.20.1
  - @opengeni/core@6.20.1
  - @opengeni/db@6.20.1
  - @opengeni/decisions@6.20.1
  - @opengeni/documents@6.20.1
  - @opengeni/events@6.20.1
  - @opengeni/github@6.20.1
  - @opengeni/interaction@6.20.1
  - @opengeni/network@6.20.1
  - @opengeni/observability@6.20.1
  - @opengeni/runtime@6.20.1
  - @opengeni/storage@6.20.1
  - @opengeni/tool-gateway@6.20.1
  - @opengeni/vaults@6.20.1
  - @opengeni/vaults-bitwarden@6.20.1
  - @opengeni/vaults-keeper@6.20.1
  - @opengeni/vaults-onepassword@6.20.1
  - @opengeni/vaults-protonpass@6.20.1
  - @opengeni/xai-subscription@6.20.1

## 6.20.0

### Minor Changes

- 0e273b0: Opengeni Console can run as its own platform on a `console.*` or `*.console.*` host (console.opengeni.ai, staging.console.opengeni.ai). There, every page stays in Console: Console's own sign-in, Members, Usage and billing and the organization name inside Console, an account menu with Sign out, and no links into the app. Verification emails, invitation links, Google sign-in returns and Stripe returns open on the allowed host the request came from (`OPENGENI_BETTER_AUTH_ALLOWED_HOSTS`).

  New optional `OPENGENI_BETTER_AUTH_COOKIE_PREFIX` renames the auth cookies (for example to keep staging apart from production on a shared parent domain). Unset keeps the current cookie names, so existing sessions stay signed in.

  Console usage by model now reports calls and input, output and cached tokens from the credit ledger instead of zeros. GitHub sign-in is hidden on the Console host.

### Patch Changes

- ae3972e: The Microsoft Dynamics connection now supports Dynamics 365 Business Central. Paste the Business Central web client address (`https://businesscentral.dynamics.com/<tenant>/<environment>?company=…`) and sign in; one connection covers every company in the environment. Agents list companies and entities, query with OData, create, update and delete records and run actions such as posting, through the Business Central API (v2.0) as the signed-in user. Changes ask first by default.
- cf65a72: Fix several failures seen in production:

  - An attached file whose name merely contains two dots (such as `notes..txt`) no longer fails the turn. Sandbox file names still refuse empty, `.`, `..`, path separators and NUL, and uploads name a bare `.` or `..` `file`.
  - A completed video from an Only-me chat is delivered to the chat. The reconciliation service read the result as a service actor that could not see the private chat, so the operation retried forever with "Completed video generation lost its retained artifact".
  - Checking a session's work while the session is being deleted reports it idle instead of failing the activity with `SessionControlInvariantError`.
  - A chat deleted while its title is generated ends the title operation quietly instead of warning "Independent session title failed".
  - A caller that disconnects from `POST /v1/workspaces/:workspaceId/tools/{resolve,invoke,target-approvals,manifest}` gets the client-gone 499 (empty body) instead of a 500, counted as `aborted` in `opengeni_tool_target_operations_total`.
  - A request that reads a session deleted while it runs no longer fails with a 500 "Session … does not exist in its workspace". A request that names that session (for example `GET /v1/workspaces/:workspaceId/machines?sessionId=…`) answers 404 "session not found"; any other request, such as a list whose page included it, answers 409 (retryable only for reads). The missing-session case of `SessionControlInvariantError` is now the `SessionMissingFromWorkspaceError` subclass.
  - The web app picks its root providers from the rendered route rather than the pending location, so navigating to Security settings or phone sign-in no longer shows "Opengeni app context is not ready".
  - Temporal "Activity failed" / "Workflow failed" logs add `failureMessageHash` (a hash of the explaining cause's message with identifiers, numbers and quoted values removed) and, for code-authored invariant errors, that template as `failureMessage`.

- 9c17a87: `tool_search` now shows an integration's Connect card itself when a search clearly names one integration the person can connect (exactly one named, by a distinctive mention such as "on Slack", "ClickUp" or "Airtabel"), instead of relying on the agent to call `capability_authorization_request` next. It posts the card through that same tool when the search call is accepted, with the same authorization, tool selection and policy, and does not post it again until the person writes (a first-connection card never stands in for a reconnect card); the search result then says the card is shown. Model calls of the tool are unchanged. Searches naming several integrations, an installed one, or a name used as an ordinary word keep today's notice, as does any search where the card tool answers without a card; when the card call fails or times out, the notice no longer says whether a card was shown.

  Whether a card is in the chat is now stated in every result: `tool_search` results that name a connectable integration carry `connectCard` (`shown`, and when shown its `capabilityId`, `eventId` and `alreadyShown`), and every `capability_authorization_request` result carries `cardShown` (and `alreadyShown` for a repeat from search). `@opengeni/contracts` exports `TOOL_DISCOVERY_CARD_META_KEY`, the request `_meta` key that marks a card request from tool discovery, and `@opengeni/db`'s `appendTurnCapabilityCardOnce` takes an optional `{ sinceLatestMessage }` to reuse a card any turn shows since the person's latest message (only this turn's when no person has written), and now reuses only a card of the same kind (a first connection, or a reconnect of the same connection).

- Updated dependencies [08953be]
- Updated dependencies [ae3972e]
- Updated dependencies [0e273b0]
- Updated dependencies [52ef65b]
- Updated dependencies [e37485b]
- Updated dependencies [cf65a72]
- Updated dependencies [6c10a4d]
- Updated dependencies [2a207b4]
- Updated dependencies [9c17a87]
  - @opengeni/runtime@6.20.0
  - @opengeni/contracts@6.20.0
  - @opengeni/db@6.20.0
  - @opengeni/core@6.20.0
  - @opengeni/config@6.20.0
  - @opengeni/observability@6.20.0
  - @opengeni/codex@6.20.0
  - @opengeni/codemode@6.20.0
  - @opengeni/artifact-tool@6.20.0
  - @opengeni/capabilities@6.20.0
  - @opengeni/decisions@6.20.0
  - @opengeni/documents@6.20.0
  - @opengeni/events@6.20.0
  - @opengeni/github@6.20.0
  - @opengeni/interaction@6.20.0
  - @opengeni/storage@6.20.0
  - @opengeni/tool-gateway@6.20.0
  - @opengeni/vaults@6.20.0
  - @opengeni/vaults-bitwarden@6.20.0
  - @opengeni/vaults-keeper@6.20.0
  - @opengeni/vaults-onepassword@6.20.0
  - @opengeni/vaults-protonpass@6.20.0
  - @opengeni/agent-proto@6.20.0
  - @opengeni/network@6.20.0
  - @opengeni/xai-subscription@6.20.0

## 6.19.0

### Patch Changes

- d374c99: Agents with an image icon post in Slack again. Slack refuses a post whose picture URL is 256 characters or longer, which an image avatar's signed URL could reach on a longer host. New avatar URLs carry a 128-bit signature (older full-length URLs keep working), a picture URL that is still too long is left off, and a post Slack refuses with `invalid_arguments` while carrying a name or picture is sent once more as the app's.
- Updated dependencies [227650c]
- Updated dependencies [a85adef]
- Updated dependencies [973329a]
- Updated dependencies [7c378ac]
- Updated dependencies [1b6b22f]
- Updated dependencies [226fe73]
  - @opengeni/db@6.19.0
  - @opengeni/contracts@6.19.0
  - @opengeni/runtime@6.19.0
  - @opengeni/core@6.19.0
  - @opengeni/documents@6.19.0
  - @opengeni/events@6.19.0
  - @opengeni/codemode@6.19.0
  - @opengeni/artifact-tool@6.19.0
  - @opengeni/capabilities@6.19.0
  - @opengeni/codex@6.19.0
  - @opengeni/config@6.19.0
  - @opengeni/decisions@6.19.0
  - @opengeni/github@6.19.0
  - @opengeni/interaction@6.19.0
  - @opengeni/observability@6.19.0
  - @opengeni/storage@6.19.0
  - @opengeni/tool-gateway@6.19.0
  - @opengeni/vaults@6.19.0
  - @opengeni/vaults-bitwarden@6.19.0
  - @opengeni/vaults-keeper@6.19.0
  - @opengeni/vaults-onepassword@6.19.0
  - @opengeni/vaults-protonpass@6.19.0
  - @opengeni/agent-proto@6.19.0
  - @opengeni/network@6.19.0
  - @opengeni/xai-subscription@6.19.0

## 6.18.0

### Minor Changes

- f313a0e: An agent's Who can use it has a third choice, `Anyone in <organization>`: a shared agent that full members of its organization may also use from chat integrations, not only its workspace's members. It replaces Slack's per-Slack-workspace option that let linked organization members use an agent, so the agent decides it once and every chat integration follows it. Slack does today, and Teams will read the same setting through the integration-neutral check in `apps/api/src/integrations/organization-agents.ts`.

  - `visibility` on agents (requests and responses) accepts and returns `"organization"` alongside `"private"` and `"workspace"`. Choosing it needs an organization admin (403 otherwise); narrowing it back doesn't. Only me clears it.
  - Slack's safety checks for these agents are unchanged: the person must be a full member of the connected Slack team, in a conversation only that team can see, with a linked Slack account, and an active, full member of the organization, read live on every message. They are told once that the agent's workspace can see the chat, and the chat runs as the agent's read-only service principal.
  - The agent page's Slack section no longer has its own open switch. `AgentSlackAvailability.open` still says whether linked organization members can use the agent there, and `PUT …/slack/:connectionId` with `open` still works: it changes the agent's Who can use it, in every Slack workspace.
  - Migration 1379 adds `agents.organization_access` (default false; rolling). Every write keeps `agent_slack_installs.open` equal to it, and while an agent is in Slack it is open only if every installation is (the column decides only for an agent in no Slack installation), so the previous release behaves the same during the rollout and a change it makes holds, also after a rollback: closing the agent in one Slack workspace closes it everywhere. The one visible effect: if a server on the previous release adds an organization agent to another Slack workspace during the rollout, the agent closes to the organization until an organization admin chooses Anyone in again (the safe direction). A later contract step backfills the column from `open` and stops reading `open`.

  Agents contract (migrations 1380 to 1399): a shared agent is available in every linked Slack workspace at once. The temporary one-Slack-workspace-per-agent limit is gone, with the agent page's Move here; the `agent_slack_single_install` error code is deprecated and never returned, and `putAgentSlackInstall` no longer takes `moveFromOther`. `listAgentsMissingFromSlack` now takes the installation's `connectionId` and lists the shared agents not yet in that installation.

  - The Slack records that pointed at `slack_agents` (channel routes, interactions, user states, proposals, intro posts, suggestions) now reference the agent's installation in `agent_slack_installs`, with the same delete behaviour, and `agent_slack_installs.install_workspace_id` records the installation's own workspace. Before the new keys are validated, migration 1389 cleans up rows that would fail them the way each key's delete rule would (chats and proposals are unlinked and kept; the rest are deleted) and logs the count per table.
  - Nothing writes `bot_templates` or `slack_agents` any more (an agent's leftover `slack_agents` row is deleted when the agent is renamed, made Only me or removed) and the legacy sync triggers are dropped.
  - The legacy Slack agents API shows an agent once per installation with the agent's own `version`. Its item routes take an optional `connectionId` query parameter (SDK: the `SlackAgentInstallationOptions` argument); channels and intros of an agent in several installations need it (`slack_agent_installation_required`) unless exactly one of them belongs to the path workspace. Open use and deleting act on the agent itself, as before.
  - Breaking for direct `@opengeni/db` users: removed the legacy bot template functions (`listBotTemplates`, `getBotTemplate`, `createBotTemplate`, `updateBotTemplate`, `deleteBotTemplate`, `BotTemplateRecord`, `BotTemplateLimitError`) and `lockAgentLegacySlackVersion`; `legacySlackAgentAvatar` is now `agentSlackAvatar`. Use the agents data layer.
  - Upgrade requirement for self-hosted and embedded deployments: upgrade from a release that contains the agents API switch (#7274) and apply this release only when no running binary is older. Rolling back past that release afterwards is not safe.
  - Accepted rollout effects while the previous release still serves (or after a rollback to it), for an agent in a second Slack workspace: a route card's agent pick there answers "That agent no longer exists", the legacy Slack agents item routes answer 404 for it, and the previous release's Move here (if it has one) deletes the other Slack workspace's channel settings, which this release then adds back empty. All fail closed and end when this release serves again.

### Patch Changes

- d83e5f2: The agent now continues on its own after a person connects a server the agent asked to add (`custom_mcp_setup_request`, including Microsoft Dynamics environments), as it already does for catalog connect cards. That card is posted before the capability exists, so the continuation now also finds it by the capability's MCP endpoint.
- 3105a8b: Admin changes that need a passkey now work from the desktop app. The app can't show passkey prompts (Electron has no passkey UI on macOS or Linux, so the prompt never opened and the dialog spun forever), so confirming now opens the person's own browser on the same server. There they use their passkey, with their password manager or device, and the browser then shows a one-time code to type into the app. Only the app session that started the confirmation can use that code, a few wrong codes void it, and it expires after ten minutes, so a forwarded link can't confirm anyone else's session. In the app, Add passkey opens the browser's security page, and passkey sign-in is hidden there. Signing a signed-out account in again from the app's sign-in page now uses that account's own server instead of the app's default one. Passkey prompts and step-up requests that never answer now end with a clear message instead of waiting forever.
- 07a9375: Listing browsers and Desktops no longer ends the ones on a Connected Machine their chat has moved away from. A browser left there keeps running with its profile, as the refusal to use it from the new machine already says, so moving the chat back continues in the same browser with its sign-ins. Before, any listing (the app polls them) retired it within seconds of a move, even a brief one, and its signed-in state could not be resumed. Ending it still retires it on that machine.
- 3d2f6ed: Archiving a Knowledge collection now also archives what is only inside it: its sub-collections and the entries that no other live collection holds or live entry cites. Before, they stayed in use and moved to the top of Collections, so archived collections seemed to come back. Undo, or restoring the collection, brings back everything archived with it. Entries that are also in another live collection or cited from outside it, entries you can't change, and anything archived separately keep their state.
- a16189c: Slack replies no longer show Opengeni links as raw Markdown. An image or link to an artifact (`![Preview](artifact:<id>)`, `[deck](artifact:<id>)`), a chat (`session:<id>`) or a console path now becomes a Slack link to that page in Opengeni, and a `sandbox:` path becomes its label. A clickable thumbnail links with its alt text. Markdown tables become an aligned code block, with each link in a cell numbered and listed under it. Operations an earlier release bound to other bytes keep them on retry. The console's file page opens a Site when an `artifact:<uuid>` link names one, since Sites share the UUID format.

  Native app push registration now says why a deployment can't deliver to the app. `PUT /v1/native-app/push-device` answers 409 with `details.code` `native_push_unavailable` (`NATIVE_PUSH_UNAVAILABLE_DETAIL_CODE`, `isNativePushUnavailableError` in the SDK) when the app ID isn't in `OPENGENI_NATIVE_APP_IDS` or the platform has no push credentials, instead of a bare 400, or of accepting a registration that would never get a push. The iPhone app shows "This server isn't set up to send notifications to this app." instead of "Try again", shows a failed calls change under Calls from agents, and reports its APNs environment from its signing profile, also when it re-registers rotated tokens in the background (it re-registers a stored registration for the wrong environment too).

  The iPhone message field grows with its text again, up to six lines (four with large text on a small screen, and never more than half the room above the keyboard) before it scrolls. On the new architecture iOS reports a field's content size only when its layout changes, so the fixed height the composer set from it never grew past one line and earlier lines scrolled out of view.

- Updated dependencies [f313a0e]
- Updated dependencies [6813960]
- Updated dependencies [9188c1d]
- Updated dependencies [3bc721a]
- Updated dependencies [d83e5f2]
- Updated dependencies [3105a8b]
- Updated dependencies [d83e5f2]
- Updated dependencies [ea2f259]
- Updated dependencies [07a9375]
- Updated dependencies [3d2f6ed]
- Updated dependencies [35a2a06]
- Updated dependencies [d83e5f2]
- Updated dependencies [3c366a7]
- Updated dependencies [f318955]
- Updated dependencies [a16189c]
- Updated dependencies [89cf4ba]
- Updated dependencies [4c6c0a4]
- Updated dependencies [c1b19a8]
- Updated dependencies [917393e]
  - @opengeni/contracts@6.18.0
  - @opengeni/core@6.18.0
  - @opengeni/db@6.18.0
  - @opengeni/config@6.18.0
  - @opengeni/observability@6.18.0
  - @opengeni/runtime@6.18.0
  - @opengeni/network@6.18.0
  - @opengeni/artifact-tool@6.18.0
  - @opengeni/capabilities@6.18.0
  - @opengeni/codemode@6.18.0
  - @opengeni/codex@6.18.0
  - @opengeni/decisions@6.18.0
  - @opengeni/documents@6.18.0
  - @opengeni/events@6.18.0
  - @opengeni/github@6.18.0
  - @opengeni/interaction@6.18.0
  - @opengeni/storage@6.18.0
  - @opengeni/tool-gateway@6.18.0
  - @opengeni/vaults@6.18.0
  - @opengeni/vaults-bitwarden@6.18.0
  - @opengeni/vaults-keeper@6.18.0
  - @opengeni/vaults-onepassword@6.18.0
  - @opengeni/vaults-protonpass@6.18.0
  - @opengeni/xai-subscription@6.18.0
  - @opengeni/agent-proto@6.18.0

## 6.17.0

### Minor Changes

- 43aa19d: An agent shared with its workspace now works in every Slack workspace linked to that workspace, with no separate step to make it available there. It doesn't matter where it was made: the app, a chat, a chat started in Slack (`bot_template_save` or `slack_agent_propose`) or the API. People call it by name (`@Opengeni <Name> …`), and who can use it is still decided only by Who can use it and, per Slack workspace, the existing option that lets linked organization members use it. Someone who calls an agent they can't use is told why.

  Existing shared agents and bot templates join their linked Slack workspaces the first time Opengeni reads that Slack workspace's agents, or when any agent of the organization is created, renamed or shared, so a new agent never takes an older agent's name. The oldest agent keeps a name when two share it. Agents in personal workspaces stay in the app. There is no schema migration: availability still uses `agent_slack_installs` and the legacy `slack_agents` rows, which older releases read as switched on.

  - Creating or renaming a shared agent whose name another agent already uses in a linked Slack workspace, or that Slack can't use, is refused with `agent_slack_name_taken` (409) or `agent_slack_name_invalid` (422), from the API, the app's form and `bot_template_save`.
  - `bot_template_save` returns a `slack` field saying how people ask the new agent in each linked Slack workspace, and its description asks the agent to tell the person.
  - Making an agent Only me is no longer refused: it leaves Slack, along with its channel settings and intros. The form says so.
  - `AgentSlackInstall.unavailable` says why an agent isn't available in a linked Slack workspace (for example Only me, a name clash, or the current one-Slack-workspace limit). The agent page shows how to call it, or that reason, per Slack workspace; the on/off switch is gone. The open option and Introduce remain.
  - `DELETE /v1/workspaces/:workspaceId/agents/:agentId/slack/:connectionId` answers 409 `agent_slack_always_available`. Make the agent Only me to take it out of Slack. The Agents API has not been in a production release or a published SDK yet, so no existing integration relied on the old answer.
  - Any member who can start chats can now make an agent people call by name in Slack, in every linked Slack workspace, including Slack apps the organization shares. Before, turning an agent on in Slack needed a workspace admin. Opening it to linked organization members still needs an organization admin.
  - While an agent is in one Slack workspace at a time, it goes to its own workspace's Slack app first, then those its organization shares, each by Slack workspace name. `PUT …/slack/:connectionId` on another linked Slack workspace moves it there in one step, so it is never in neither (the page's Move here, which says what it drops): open use turns off and its channel settings and intros there are cleared.
  - Adding an agent to Slack on its own doesn't change the agent's version, so an open edit form still saves.
  - The older `POST`/`PATCH /bot-templates` API also makes a shared template available in Slack at once. It keeps accepting names Slack can't use or that clash; such an agent stays out of Slack and its page says why.
  - Making an agent Only me and then shared again starts it fresh in Slack: open use and channel settings are not kept.
  - During a rolling deploy, servers on the previous release still refuse Only me for an agent in Slack and still show the old switch, which can turn Slack off. A server on this release adds such an agent back within a minute.
  - `@opengeni/db` adds `listAgentsMissingFromSlack`; `putAgentSlackInstall` accepts a null actor, `automatic` for availability Opengeni adds on its own, and `moveFromOther` to move an agent between Slack installations in one transaction.

  Compatibility exception: https://github.com/Cloudgeni-ai/opengeni/pull/7395#issuecomment-6741026523

- 42ef2a2: An operator-approved Teams installer (`OPENGENI_TEAMS_BOT_SETUP_ADMIN_IDS`) now signs in to Microsoft before setup connects their organization, because setup also links their Teams account. The sign-in uses the same Entra app, redirect URI and delegated `openid profile` as self-serve setup and account linking. Its `tid` and `oid` must equal the setup link's tenant and Teams user, and no administrator role is needed. Before, the setup link alone connected the organization and linked the installer's Teams account to whoever completed it, so a forwarded setup link could link the installer's Teams account to someone else. `POST …/integrations/teams/bot/microsoft-sign-in` now returns an authorization URL for approved installers too, and `PUT …/integrations/teams/bot` without `microsoft` is refused with `microsoft_sign_in_required`. A different Microsoft account is refused with `user_mismatch` and connects nothing.
- 241ce71: Teams workspace routing, behind `OPENGENI_TEAMS_WORKSPACE_ROUTING_ENABLED` (off by default). When it's on, a linked person's 1:1 chat can start work in any workspace of the connecting organization they can start chats in, as in Slack:

  - `switch` shows a card with their workspaces and agents. A message sent before they choose waits on the card.
  - `in <Workspace>: …` sends one message elsewhere.
  - `Name: …` or `+name` asks one of the organization's shared agents.
  - Agent replies carry an "**Agent** · Workspace" header, and the first reply after a choice says where the chat is saved.

  Organization membership, the person's authority in the target workspace and the organization's reach are read live at enqueue, admission and delivery. A choice that no longer works is refused, never served from another workspace.

  With routing on:

  - Linking is open to any active full member of the organization, still bound to the Teams user's Microsoft identity. The link card opens `/teams/connect`.
  - Organization admins limit which workspaces Teams can reach with the same **Available in Opengeni** control as Slack, through `GET`/`PUT /v1/workspaces/:workspaceId/integrations/teams/reach` (`TeamsBot.getReach` and `setReach` in the SDK).
  - `TeamsBotStatus.workspaceRouting` says whether routing is on.

  Group chats and channels are unchanged.

  Database: migration 1373 adds where an organization lets its Teams connection start work (`teams_bot_installations.reach_*`: every workspace by default, or selected ones, plus Personal workspaces), the agent a 1:1 route runs as (`teams_bot_routes.agent_id`), each linked person's chosen workspace and agent (`teams_bot_chat_choices`) and the switch cards they were shown (`teams_bot_route_prompts`, `teams_bot_route_prompt_options`). Every new target column has a same-account CHECK and composite foreign keys, and the new tables use workspace row-level security. Migration 1374 indexes `teams_bot_routes.agent_id` concurrently. `enqueueTeamsMessage` accepts an agent and a caller-supplied live authority check for a 1:1 route's workspace and agent, and refuses a route that names an agent without one. Disconnecting Teams removes waiting switch cards. Both migrations are rolling: the previous release ignores the new columns and tables.

### Patch Changes

- 8073ab6: Owners and admins can be asked to confirm admin changes with a passkey. With `OPENGENI_ADMIN_PASSKEY_STEP_UP=required`, changes to members, invitations, billing, API keys, shared integrations and settings from a browser need a session confirmed with a passkey: signed in with one, or confirmed once in that session. Creating a personal API key needs it too for an owner or admin. Otherwise the API refuses with `ADMIN_PASSKEY_STEP_UP_REQUIRED` and the console asks for the passkey, then sends the change again; the session stays confirmed until it ends. The phone app, and agents and personal API keys acting for a person, are not asked. Migration 1365 adds `auth_sessions.mfa_verified_at`.
- d189da5: Integration OAuth (MCP connectors such as Gmail, and built-in provider integrations) now finishes only in the browser that started it. A start from a signed-in browser sets a short-lived HttpOnly binding cookie (host-only `__Host-` on https) whose hash is signed into the state. A desktop-app or native-app start finishes only where the same person is signed in. Any other callback is refused as `browser_mismatch` before anything is exchanged or saved, so a consent link sent to someone else can no longer connect their account to the sender's workspace. Connect attempts started by a signed-in person may return only to this deployment's own origins (published Sites are not trusted). Host products using their own keys or delegated tokens are unchanged.
- b1b69fc: The console now sends a strict, enforced Content-Security-Policy: `default-src 'self'`, scripts only from the console and the exact hashes of its inline bootstrap scripts, `object-src 'none'`, restricted `base-uri` and `form-action`, `<style>` elements only with a per-response nonce (stamped by a hashed bootstrap script) and inline style attributes only through `style-src-attr`, and exact hosts (never `*` or a bare scheme) for storage, analytics, sign-in avatars, catalog logos, Turnstile and the Sites frame host, read from the deployment's API configuration (`GET /v1/config/content-security`). Office add-in pages get the same policy with Office's framing hosts and script hosts.

  Agent-authored HTML (chat visualizations, HTML artifacts and Sites in the console) now renders in an opaque-origin sandboxed frame of a small frame-host page (`https://og.<sites domain>/_og/html-frame`, served by the Sites gateway, or `/_og/html-frame` on the console without a Sites domain) instead of a `srcdoc` frame, so it keeps running under its own policy with the same sandbox flags. `@opengeni/contracts/html-frame-host` exports the frame-host protocol; `@opengeni/react/artifacts` exports `configureContentHosting`, `ContentHostingConfig`, `displayImageSrc`, `useDisplayImageSrc` and `setImageProxyTicket`. Without configuration, embedders keep the previous `srcdoc` frames and direct image URLs.

  Images from origins the policy does not list load through the new signed-in image proxy (`GET /v1/image-proxy?url=`), which fetches only public HTTPS raster images with SSRF protection on every redirect, a size cap and a deadline, and answers them inert (SVG only under a sandbox policy). The Excel add-in, which signs in with a bearer token, appends a short-lived signed ticket from `GET /v1/image-proxy/ticket`. The GitHub connection pages allow form submissions to redirect to `https://github.com`. The API's own HTML pages (GitHub connection, MCP OAuth consent and admin-consent pages) now allow their inline scripts and styles by hash instead of `'unsafe-inline'`.

- 6fe1a66: An approved `gh secret set` through Your GitHub is no longer held for approval again when the agent runs the same command after the approval. `gh` seals the secret value with fresh randomness on every run, and the gateway bound approvals to the exact body bytes, so the retry never matched. Secret writes (`PUT …/secrets/{name}` for repository, environment, organization, Dependabot and Codespaces secrets) now bind the approval to everything except `encrypted_value` and `key_id`; the method, path (repository, environment, secret name) and remaining fields such as visibility must still match, and the approval stays limited to the same session and turn and runs once. Other requests stay bound to their exact bytes.
- 6a492ea: The personal GitHub gateway treats more GraphQL requests that GitHub might read differently from it as unrecognised, so they ask instead of being misread: a comment ended by a bare carriage return, two operations with the same name, `variables` that isn't a JSON object, a number under an ID input, and names or numbers too long to read in one token. A write that went through only because every repository was allowed for writing is refused if that changed before it is sent.
- 8f8b2cc: A restricted organization integration policy that allows custom MCP servers (`custom:mcp`) no longer refuses an MCP server's OAuth credential stored or rotated through the connections API. A connection of kind `oauth2` with an MCP server URL in `metadata.mcpUrl`, no other credential role, and a matching `metadata.resource` when one is set now counts as that MCP server. That is `custom:mcp`, or the reviewed Gmail, Google Drive, Google Calendar or Slack key for their own servers, the same keys the native MCP sign-in uses. Products that act as their own OAuth server can now provision and rotate each person's MCP credential under a restricted policy. Credentials that name no such server are still refused.
- e3cb3c1: Your GitHub accepts repository owners whose logins contain an underscore, as enterprise managed users' do (`octocat_acme`). Choosing, searching, attaching and using such repositories now works everywhere personal GitHub checks an owner: the repository chooser and its stored selection (migration 1370 widens the database check, 1371 validates it), a typed repository URL in the chat's repository picker, agent-created workers and schedules, the `gh` gateway, the account repository tools and the repository identity shown to the agent. Owners still need 1 to 39 letters, digits, `-` or `_`, starting with a letter or digit. The documentation also states that a schedule an agent saves with Your GitHub repositories runs as the person only while those repositories stay in their chosen list (or All my repositories) and the account stays connected, and never falls back to the workspace's GitHub app.
- f2b4d85: A dictation or recording whose speech-to-text request hangs no longer sits in "Transcribing" until the connection ends and Temporal's 30-second retry comes round. A provider can now declare the request timing it documents (`requestTiming` on a speech-to-text provider): Azure Speech's fast transcription answers faster than real time and recommends retrying transient failures after 2, 4, 8, 16 and 32 seconds. A request unanswered after its audio's length, or one that fails with a transient error, is sent again on that schedule; a late request keeps running beside its retry and whichever answers first is used, and the others are stopped. Rate limits and permanent failures still end the request at once, and after the provider's recommended retries the activity's own retry takes over as before. Providers that declare nothing are sent once, as before.

  Each failed provider request is now logged ("Transcription provider request failed") with the provider, which request it was, how long it ran, our error code and what the provider said: its HTTP status, error code, scrubbed message and request id (Azure's `apim-request-id`), or the transport's code and message when the connection dropped. The observability boundary admits `providerRequestId`, `providerErrorMessage` (scrubbed and bounded like a client error message) and `recordingPurpose` under their own grammars. "recording processed" and "recording transcript failed" now give their code as `reason` instead of `errorCode`, which the boundary read as an operational error and reduced to a bare `OperationError`.

- Updated dependencies [8073ab6]
- Updated dependencies [43aa19d]
- Updated dependencies [65809d3]
- Updated dependencies [d189da5]
- Updated dependencies [c72631f]
- Updated dependencies [b1b69fc]
- Updated dependencies [10c2cce]
- Updated dependencies [deccb54]
- Updated dependencies [849c7f8]
- Updated dependencies [668c5ed]
- Updated dependencies [abd1271]
- Updated dependencies [e3cb3c1]
- Updated dependencies [1fcdfaa]
- Updated dependencies [f2b4d85]
- Updated dependencies [7797a90]
- Updated dependencies [2a1d906]
- Updated dependencies [bd3671d]
- Updated dependencies [8f94b2c]
- Updated dependencies [241ce71]
- Updated dependencies [b2372f2]
  - @opengeni/config@6.17.0
  - @opengeni/contracts@6.17.0
  - @opengeni/core@6.17.0
  - @opengeni/db@6.17.0
  - @opengeni/runtime@6.17.0
  - @opengeni/observability@6.17.0
  - @opengeni/documents@6.17.0
  - @opengeni/github@6.17.0
  - @opengeni/storage@6.17.0
  - @opengeni/artifact-tool@6.17.0
  - @opengeni/capabilities@6.17.0
  - @opengeni/codemode@6.17.0
  - @opengeni/codex@6.17.0
  - @opengeni/decisions@6.17.0
  - @opengeni/events@6.17.0
  - @opengeni/interaction@6.17.0
  - @opengeni/tool-gateway@6.17.0
  - @opengeni/vaults@6.17.0
  - @opengeni/vaults-bitwarden@6.17.0
  - @opengeni/vaults-keeper@6.17.0
  - @opengeni/vaults-onepassword@6.17.0
  - @opengeni/vaults-protonpass@6.17.0
  - @opengeni/agent-proto@6.17.0
  - @opengeni/network@6.17.0
  - @opengeni/xai-subscription@6.17.0

## 6.16.0

### Minor Changes

- 86e5358: Linking a Teams account now requires a Microsoft sign-in as that Teams user. Before, an account-link URL from the bot worked for whoever opened it while signed in to Opengeni, so a forwarded link could link someone else's Teams account to the person who confirmed it. Confirming **Link your Teams account?** now starts a Microsoft sign-in (authorization code with PKCE, at the Teams tenant's own authority, delegated `openid profile` only) through the bot's Entra app and the existing `/teams/connect` redirect URI. On return, the API verifies the ID token as for self-serve setup, without the administrator role, and links only when its `tid` and `oid` equal the link's tenant and Teams user. A guest signs in to the connected tenant and gets its `tid` and their guest object ID, which is what Teams sends. A different Microsoft account is refused with `details.reason` `link_identity_mismatch` and a message naming the Teams account the link is for (its display name, now carried in new link URLs) and the Microsoft account that signed in. The link's 10-minute expiry and single use are unchanged, and a refused sign-in doesn't use up the link. `POST /v1/workspaces/:workspaceId/integrations/teams/link/microsoft-sign-in` starts the sign-in and `POST …/teams/link` now requires `microsoft: { code, state }`; the SDK adds `teamsApi().startLinkSignIn(token)` and an optional second `microsoft` argument to `linkAccount`. Self-hosted deployments must register `<web base URL>/teams/connect` as a Web redirect URI on the bot's Entra app even without self-serve setup.

### Patch Changes

- 85d9f3e: Gmail, Google Calendar and Google Drive logins now recognise a Google account by Google's account ID, not only its email. After an account's address changes (for example a renamed Workspace user or domain), Reconnect works on the existing login instead of failing with "Sign in to the same account", and the login shows the new address. An address now used by a different Google account is no longer treated as the same account. To get the ID, these sign-ins also ask Google for `openid`. A login saved earlier records the ID the next time it is reconnected with the same address; one whose address changed before that still has to be removed and added again.
- 34f6965: The Microsoft organization approval link now asks only for the Microsoft services the workspace offers. It covers the requested service plus the other Microsoft connections that share the same app registration, are rolled out to the workspace, and are allowed by the organization's integration policy. An organization that offers only Outlook Mail and Calendar no longer asks its IT administrator to grant OneDrive, SharePoint or contacts access; one approval still covers every offered service.
- 54dc5da: `sandbox_file_publish` publishes any file the agent's own shell can read, such as scratch output in `/tmp`, on managed sandboxes and Connected Machines alike, instead of refusing every path outside the workspace root. A managed box reads the file through its shell and a Connected Machine at its host path; the workspace root is only the base for relative paths, and a workspace file keeps its existing artifact identity. Callers that cannot run the session's shell (no agent attempt of that session and no `terminal:attach`) keep the workspace scope of their file reads.

  A first-party tool that refuses the caller's own arguments (a schema mismatch, a bad field combination, an unknown ID, an API 400/422) now records `outcome="rejected"` in `opengeni_mcp_tool_calls_total` instead of `provider_declared_error`, and `OpenGeniMcpToolFailureRatio` leaves rejected calls out of both its failures and its total. The server marks the result in `_meta`; the worker honors the mark only from the first-party server and removes it, so the result the caller sees is unchanged.

- c59cc2d: Teams text no longer assumes that one Opengeni workspace is connected. The generated manifest's requirements now say an administrator connects the organization's Microsoft Teams to Opengeni and that people need an Opengeni account in that organization. The bot's setup card says "Connect Teams to Opengeni.", and its "can't start chats" reply refers to the organization's Opengeni workspaces and an Opengeni admin in the organization.
- Updated dependencies [fb19875]
- Updated dependencies [7c610c5]
- Updated dependencies [54dc5da]
- Updated dependencies [4c84667]
- Updated dependencies [01feadc]
  - @opengeni/contracts@6.16.0
  - @opengeni/db@6.16.0
  - @opengeni/runtime@6.16.0
  - @opengeni/xai-subscription@6.16.0
  - @opengeni/artifact-tool@6.16.0
  - @opengeni/capabilities@6.16.0
  - @opengeni/codemode@6.16.0
  - @opengeni/codex@6.16.0
  - @opengeni/config@6.16.0
  - @opengeni/core@6.16.0
  - @opengeni/decisions@6.16.0
  - @opengeni/documents@6.16.0
  - @opengeni/events@6.16.0
  - @opengeni/github@6.16.0
  - @opengeni/interaction@6.16.0
  - @opengeni/observability@6.16.0
  - @opengeni/storage@6.16.0
  - @opengeni/tool-gateway@6.16.0
  - @opengeni/vaults@6.16.0
  - @opengeni/vaults-bitwarden@6.16.0
  - @opengeni/vaults-keeper@6.16.0
  - @opengeni/vaults-onepassword@6.16.0
  - @opengeni/vaults-protonpass@6.16.0
  - @opengeni/agent-proto@6.16.0
  - @opengeni/network@6.16.0

## 6.15.0

### Minor Changes

- bf804ef: Chats created with an API key are now labelled by the key's name with an "API key" hint in the sidebar's creator groups and hover cards (for example "Codex operator 2026-09-11 · API key") instead of a raw principal id, and other services show a "Service" hint; a key or service without a name shows just "API key" or "Service", never an id. An API key's chats form one group (people and services keep their exact frozen kind) even when older chats recorded the key as a subject and newer ones as a service, keys that share a name are told apart by a number, and an API key never gets a person's initials chip. On the Schedules page, a schedule owned by an API key shows a bot icon instead of initials, and "API key" instead of the raw key id when the key has no name. How people are shown is unchanged.

  The session list API accepts `createdBySubjectId` without `createdByKind`, matching every session that subject created whichever kind it was recorded as; `createdByKind` alone is still rejected. The SDK's `listSessionPage` `createdBy.kind` is now optional to match, and `@opengeni/db` session list filters accept a creator without a kind. Requests that send both keep their exact behaviour.

### Patch Changes

- e6eeb48: Agents can start workers that act as the person on GitHub. A session or scheduled task an agent creates from its own turn may name a personal repository with just `uri`, `ref` and `connectionType: "github_personal"`; the server fills in the provider, credential binding, repository ID and access from the calling turn's Your GitHub delegation, capped at what that turn holds, in both chosen-list and All my repositories mode. A partly specified resource (for example one copied without `access`) is completed the same way, and any binding or repository ID it carries must match. A repository outside the delegation, more access than the turn holds, a repository removed from the chat, or a turn without Your GitHub access is refused with a message saying why and what fixes it. A child may also check out another ref of a repository its parent holds as the person.

  `github_connect_link` reports `personal.allRepositories` (`{ enabled, access }`) next to `repositoryCount`, so agents know the person allowed all their repositories and no longer ask them to pick repositories. Its description and the Your GitHub identity guidance mention the mode only where the deployment offers it.

- a5e190e: Agents can change who can see an existing Site, for the person they act for, with the same rules as the Site page: `sandbox_file_publish` with the Site's `artifactId` and `visibility` shares it with the workspace or makes it Only me at the same link, instead of publishing a copy. Only the Site's owner (or their agent) can change it, sharing needs permission to publish Sites, and Only me must be allowed for the owner. The result says who can now open the Site.
- b110015: The API now drains its HTTP connections on shutdown instead of resetting them. A client that reused a pooled keep-alive connection while the pod was stopping could get ECONNRESET for a request the server had completed. From SIGTERM the API stops listening, closes idle keep-alive connections, marks every later response `Connection: close`, ends live event streams and closes WebSockets with 1001 so their clients resume elsewhere, and lets in-flight requests finish before closing its database, NATS and Temporal clients. New setting `OPENGENI_API_SHUTDOWN_GRACE_MS` (default 30000) is the time the process has after SIGTERM; the Helm chart renders it as the API pod's termination grace less its preStop drain, and requests still running 10 seconds before it ends are closed.
- bc29440: Every API response, including errors, Better Auth routes, streams, WebSocket upgrade refusals and the metrics listener, now carries `X-Content-Type-Options: nosniff`. A request without an `Origin` header no longer receives `Access-Control-Allow-Origin: *` or any other CORS header, only `Vary: Origin`; browser requests are unchanged (allowlisted console origins keep credentialed CORS, every other origin keeps the non-credentialed wildcard for bearer-token API calls, now also with `Vary: Origin`). An `OPTIONS` request without an `Origin` header is not a browser preflight and now gets the route's ordinary answer instead of a 204 CORS grant.
- e9605eb: Make new Teams bot conversations default to a short outcome and essential next step, with detail when requested or needed. Existing sessions retain their stored instructions.
- da60317: Source links in answers no longer carry the tracking that OpenAI's hosted web search adds to the pages it finds: `utm_source=openai` (or a ChatGPT value) and `_t_q`, the search query that found the page. Chat timelines (web, desktop and mobile), copied text, the opened-page line of a web search, the notification inbox, phone push text, Slack and Teams now show the clean link; the page's own parameters, the fragment and code stay exactly as written. Only links carrying the provider's `utm_source` value are changed. Stored history and anything sent to the model keep the links as the model wrote them, and a Slack message an earlier release already started keeps that release's bytes on retry. `@opengeni/contracts/citation-urls` exports `withoutProviderTracking` and `withoutProviderTrackingInText` for other surfaces, such as products that render the raw chat stream.
- c867798: Explain stale turn-attempt tool access with a safe recovery step, and clarify that delayed Codemode scripts cannot reuse an earlier attempt's credentials after the turn ends. Authorization and retry behavior are unchanged.
- 3bab763: `ConnectPanel` now keeps the organization approval help up when a sign-in comes back cancelled or denied with an administrator approval link stored on the attempt, for example after someone leaves Microsoft's "Need admin approval" page with Cancel or "Return to the application without granting consent". It used to treat the cancel as finished and quietly go back to the service list. The help offers the message for IT, the approval link, "Try signing in again" (a fresh setup for the same service unless the host passes `onRetry`) and "Back to connections". A plain cancel that stores no approval link still closes quietly.

  `ConnectPanel`, `ConnectChooser`, `ConnectAccounts` and `ConnectionDiscovery` accept `finishInPopup`. Set it when your `onAuthorize` opens the provider's sign-in in a popup: the popup then ends on a small page that closes itself instead of loading your return URL, a second copy of your app, inside it. The closing page now says "Go back to where you started to continue" rather than naming the chat.

  Once a service connects, older unfinished setups by the same person for the same service, owner and destination no longer appear in the pending list (`GET /v1/workspaces/:workspaceId/connect/attempts`), so a host's "continue setup" entry for that service goes away. Custom connections (MCP servers, OpenAPI and GraphQL sources) share one provider ID across different services and are never hidden this way.

  The page a sign-in popup ends on and the page an administrator sees after the Microsoft approval link can now use the deployment's language: set `OPENGENI_CONNECT_RESULT_PAGE_TEXT_JSON` (fields `lang`, `signInFinishedTitle`, `signInFinishedBody`, `adminApprovedTitle`, `adminApprovedBody`, `adminNotApprovedTitle`, `adminNotApprovedBody`, `closeWindow`). Any field left out stays in English. `@opengeni/config` exports `parseConnectResultPageTextJson` and `ConnectResultPageTextSchema`.

- b81b7be: The direct model API (`/v1/workspaces/:workspaceId/chat/completions` and its `/models` list) is now always API use, whatever credential signs the call. A person's own browser session or native app credential is billed like an API key: only purchased credit pays, never Free or other plan credit, and connected subscriptions are not offered. Without credit the call is refused with `api_credits_required`, as before; the message on this endpoint now ends "Add credits to use the API." for every caller, API keys included. An agent's call keeps its chat's origin, a trusted in-process dispatcher's origin is kept, and internal (legacy) accounts stay app use. Chats and other app features are unchanged. `billingOriginOverride` in `@opengeni/db` reads the origin a trusted dispatcher fixed.
- 98fb3c7: Distinguish an enabled connector left out of a chat's tools from a missing account during integration discovery. Such a connector no longer produces a misleading "Not connected yet" notice or an unnecessary Connect card through tool search. The response explains the chat selection instead; execution permissions and account selection are unchanged.
- d4a84dd: `event_sources_list` with a `sourceId` no longer repeats the same details for every event type. When all of a source's event types have the same condition fields and MCP `argumentsSchema`, as on an MCP server whose hundreds of types share one shape, the result gives them once in `everyEventType`, and each type carries its name and description. Sources whose types differ return the same result as before. The REST event-types endpoint the trigger editor uses is unchanged.
- 106cda5: List workspace member labels and exact recipient IDs when notify_user or call_user cannot resolve a recipient, so agents can retry without guessing names or email addresses.
- 2107e6f: Removing a duplicate login no longer leaves a connector saying "Sign in again" next to a working account. A connector's status now follows the person's accounts that still exist: a working one first, then one that needs signing in again; a removed login no longer counts. When only removed logins are left, the connector offers Connect instead of a Reconnect that could never succeed. The same applies in chat: a connector card no longer refuses with "More than one personal account matches" because of removed duplicates; it reconnects the person's one remaining login, or connects a new one when none is left.

  The OAuth client no longer counts as part of an account's identity. A login made before a deployment replaced its OAuth client (for example its Google client) is still recognised as the same account: connecting again reuses it instead of saving a duplicate, and reconnecting it no longer fails as a different account. Migration 1362 merges the duplicate personal Slack, Gmail, Google Calendar, Google Drive and Atlassian logins that were saved under different clients, using migration 1226's rules (same person, server, authorization server and verified account; the kept login must hold every scope of the merged one; logins that something depends on, now including Slack agents, are left in place). Of two working logins it keeps the one that refreshed most recently, so a login on a retired client is no longer kept over one that has refreshed since.

  Gmail no longer sends `include_granted_scopes`. Gmail, Google Drive and Google Calendar share one Google client, so Google's consent screen listed the person's earlier Drive and Calendar grants, and the Gmail token carried them. Gmail now asks for and holds only Gmail access. Connecting Gmail, Drive or Calendar shows Google's account picker, and reconnecting an account names it to Google, so Google no longer signs in whichever account the browser used last.

- b5483ee: Connecting an Anthropic API key accepts every Anthropic key kind, including the newer personal (`sk-ant-usr-…`) and service-account (`sk-ant-svc-…`) keys, which the old `sk-ant-api…` format check rejected. Pasted keys are cleaned up: spaces, line breaks, invisible characters, quotes, env-file lines (`export ANTHROPIC_API_KEY="…"`) and labels before `sk-ant-` such as `Bearer ` are removed, and Anthropic decides whether the key works. The connection still refuses an empty value and Claude subscription setup or refresh tokens (`sk-ant-oat…`, `sk-ant-ort…`). It now explains that an Admin API key (`sk-ant-admin…`) can't run models, and that a value with characters no API key can contain, such as `…` from a masked copy, isn't a complete key. The key field's placeholder is now `sk-ant-…`.
- e3df016: Publishing a sandbox file larger than about 25 MB works on Modal sandboxes again, as does the same private staging on any SDK sandbox without a native private-file write (local, Docker, E2B and others). Such a file is uploaded from the box, and the upload's signed URL is first staged there as a private file. Without a native private-file write, the staging streams the file over the command's input, but that transfer did not opt into the provider's native output collection. Its exit could never be proved, so every large publish failed in under a second as "completion is pending or unknown" before the upload began. The transfer now collects its output like every other internal command, also when it is the first command on a session. This fixes the same staging for workspace file imports. An unexpected Channel-A failure now logs the class of the sandbox error underneath it (for example `SynchronousCommandOutcomeUnknownError`) as `causeName`.
- 9885d37: Keep large browser download exports running across bounded request windows and join the same transfer on retry. The SDK polls the same save operation until the file reaches its workspace destination; existing final-only HTTP callers remain compatible.
- 6c6eac9: A missing runtime EXECUTE grant no longer takes the API and workers out of service. When the runtime role lacks EXECUTE on a routine the binary requires (a declared private routine or a target-schema capability), startup and readiness now report it as degraded and stay ready. It is reported through a structured warning, the `opengeni_runtime_database_degraded_findings` gauge and the new `OpenGeniRuntimeDatabaseGrantMissing` warning alert. Calls to the affected routines still fail with a permission error. A finding counts as degraded only when granting the missing EXECUTE removes it without raising any other finding.

  Unsafe posture still fails startup and readiness:

  - excess, PUBLIC or forbidden privileges
  - wrong owners or search paths
  - RLS problems
  - forbidden role attributes or memberships
  - missing CONNECT or schema USAGE
  - missing or ambiguous objects
  - anything that cannot be inspected

  The posture CLI (the Helm migration job), the runtime-posture compatibility workflow and the previous-binary checks keep the strict evaluation, where every finding still fails.

  Embedders: `runtimeDatabaseReadyCheck` and the worker's `databasePosture` readiness now also degrade on a missing required grant. Both take an optional listener for the degraded findings (`onDegraded`, and `onDegradedDatabasePosture` on `runOpenGeniWorker`). New exports from `@opengeni/db`:

  - `classifyRuntimeDatabasePosture`, `assertRuntimeDatabaseReadiness` and `reportRuntimeDatabaseDegraded`
  - the types `RuntimeDatabasePostureFindings`, `RuntimeDatabaseDegradedListener` and `RuntimeDatabaseDegradedObserver`
  - the constants `RUNTIME_DATABASE_DEGRADED_GAUGE`, `RUNTIME_DATABASE_DEGRADED_LOG_INTERVAL_MS` and `RUNTIME_DATABASE_DEGRADED_LOG_FINDINGS`

- 294b9d9: Signing out now leaves nothing of the person's in the tab: unsent messages and answers (in memory and in session storage) and every other per-person Opengeni session-storage entry are cleared, both on sign-out and when the last browser account signs out. Entries that hold nobody's content (reload guards, the "signed in as" notice and an invitation being carried across a change of account) are kept. Successful sign-out responses also send `Clear-Site-Data: "cache"`. Cookies and storage are not cleared that way, so embedding hosts keep their cookies and meeting recordings that have not finished uploading are kept.
- 329ad8f: Free-credit farm protection by signup network. Each new self-serve organization records keyed hashes of the owner's client (IPv4 address or IPv6 /64) and its /24 or /48 prefix (never the address itself, kept 90 days), in every mode; invited members are never recorded. A new owner-only, revision-fenced setting (`off` by default) can observe or enforce an IP-velocity rule that holds Free credit, not access or purchased funds, from the 3rd new organization from one address within 24 hours, and can refuse organization setup with HTTP 429 after 5 from one address in an hour. The onboarding screen shows the server's message for that refusal. `scripts/operator/promotion-decisions.ts` adds `--network-velocity`, `--network-velocity-set`, `--network-holds` and `--network-release-holds`. See `docs/signup-abuse-protection.md`.
- 7a83f9b: The Teams bot card on the Capabilities page is now named after the deployment's Teams app (`OPENGENI_TEAMS_APP_NAME`, default "Opengeni") instead of "Opengeni for Teams", so it matches the app people install in Teams. Its link and setup hints name that app too. `GET /v1/workspaces/:workspaceId/integrations/teams/bot` returns the name as `appName`, and `TeamsBotStatus.appName` is optional for servers that predate it. The refusal for a personal Microsoft account no longer says "Opengeni for Teams".
- 8e15b0b: Return one `artifact:<id>` Markdown link form in new native-artifact, Site, file-publication, and report-delivery tool receipts, and teach the same form in artifact Skills. Static prompts, existing stored messages and tool receipts are not rewritten; older console-path links remain readable by the renderers.
- 4459bd7: Voice calls open and follow along more cleanly. The voice model now gets the agent's working notes as whole messages when each note completes. Before, every streaming fragment ("You pic", "ked up, so…") arrived as its own context item, and final answers showed up twice. A final answer now reaches the voice once, as the turn's result. The resume prompt for chats with earlier voice calls no longer demands total silence at the start, which contradicted a call the agent placed ("speak first"). The placed-call opening also says to answer right away, or to answer the person's hello if they spoke first.
- Updated dependencies [e6eeb48]
- Updated dependencies [708848c]
- Updated dependencies [a5e190e]
- Updated dependencies [b110015]
- Updated dependencies [20e9d79]
- Updated dependencies [5164413]
- Updated dependencies [5525e63]
- Updated dependencies [e5c3dcd]
- Updated dependencies [60d067d]
- Updated dependencies [bf236a6]
- Updated dependencies [da60317]
- Updated dependencies [c867798]
- Updated dependencies [19ab8c3]
- Updated dependencies [cd033ae]
- Updated dependencies [464e61f]
- Updated dependencies [a8137d2]
- Updated dependencies [3bab763]
- Updated dependencies [b81b7be]
- Updated dependencies [98fb3c7]
- Updated dependencies [1a1de47]
- Updated dependencies [f92ff08]
- Updated dependencies [2107e6f]
- Updated dependencies [060c983]
- Updated dependencies [bf804ef]
- Updated dependencies [dfeab20]
- Updated dependencies [ab4941f]
- Updated dependencies [e3df016]
- Updated dependencies [dea4920]
- Updated dependencies [b0fce89]
- Updated dependencies [05ac4a2]
- Updated dependencies [9885d37]
- Updated dependencies [6c6eac9]
- Updated dependencies [c71c1d1]
- Updated dependencies [329ad8f]
- Updated dependencies [1050d28]
- Updated dependencies [f22647a]
- Updated dependencies [3721c96]
- Updated dependencies [8e15b0b]
- Updated dependencies [850b4d5]
- Updated dependencies [4459bd7]
- Updated dependencies [ee44e4b]
  - @opengeni/core@6.15.0
  - @opengeni/contracts@6.15.0
  - @opengeni/runtime@6.15.0
  - @opengeni/config@6.15.0
  - @opengeni/db@6.15.0
  - @opengeni/codex@6.15.0
  - @opengeni/interaction@6.15.0
  - @opengeni/observability@6.15.0
  - @opengeni/artifact-tool@6.15.0
  - @opengeni/capabilities@6.15.0
  - @opengeni/codemode@6.15.0
  - @opengeni/decisions@6.15.0
  - @opengeni/documents@6.15.0
  - @opengeni/events@6.15.0
  - @opengeni/github@6.15.0
  - @opengeni/storage@6.15.0
  - @opengeni/tool-gateway@6.15.0
  - @opengeni/vaults@6.15.0
  - @opengeni/vaults-bitwarden@6.15.0
  - @opengeni/vaults-keeper@6.15.0
  - @opengeni/vaults-onepassword@6.15.0
  - @opengeni/vaults-protonpass@6.15.0
  - @opengeni/agent-proto@6.15.0
  - @opengeni/network@6.15.0
  - @opengeni/xai-subscription@6.15.0

## 6.14.0

### Minor Changes

- c976c87: Agents have one text, their Instructions: First message is gone from the agent editor, the agent page, export, `bot_template_save` and the docs. The editor is icon, name, what it helps with, Instructions, Remember across chats and who can use it. Starting a chat with an agent (`?agent=`, or an older `?botTemplateId=` link) selects it and leaves the composer as it is.

  Nothing is dropped or migrated. Every read joins an existing First message after the Instructions as its own paragraph, led by "When a chat starts:" so one-time setup stays for the start of a chat (`agentInstructionsWithFirstMessage` in `@opengeni/contracts`, `agentInstructionsSql` in `@opengeni/db`), so the editor, the API, Slack and a chat's agent layer all see the same text, and a chat with such an agent now follows it as part of its Instructions. The next change to the agent stores the joined text with an empty First message, unless the two together pass the 20,000-character limit, when both are kept as they were; the editor then saves other changes and asks to shorten the Instructions only when they are edited. The legacy `bot_templates` and `slack_agents` rows copy what is stored, never a cut text, so an older server writing them back during a rollout loses nothing. `Agent.firstMessage` is always empty and `hasFirstMessage` false; the fields stay for older clients. `firstMessage` on create and update, `bot_template_save`'s `firstMessage` and `setupInstructions`, and `/bot-templates` `setupInstructions` are still accepted and become Instructions. `/bot-templates` lists only agents made as templates, with their Instructions as `setupInstructions`. The `first_message` column stays.

  The agent icon picker opens on the emoji choices and colours, also for a new agent with no icon yet. Browsing the tabs or a colour chooses nothing; picking an emoji, icon or letters makes it the icon, in the colour browsed. Before, it showed only the Emoji, Icon and Letters tabs until one was clicked.

  "Remember across chats" is a switch in the agent form, and new agents start with it on: from the app form (including Make this an agent) and from a chat's `bot_template_save`, which now also creates the agent's Memory collection and reports in its result's `memory.status` whether that collection is `ready`, `pending_review`, `learning_off` or `not_saved`, with a note for the person. Saving the agent in the app sets up a missing collection. Agents made from a Slack proposal already started with Memory on. Existing agents keep their setting, and `CreateAgentRequest.memoryEnabled` still defaults to off when the API caller omits it.

### Patch Changes

- 23964f7: More access fixes now start a blocked chat's saved message by themselves. These are a reactivated organization member (by an admin or through external identity reactivation), an accepted invitation, an organization admin's workspace access grant, external first-use and stated memberships, explicit external member onboarding, and Slack access approval. A restored organization membership releases saved messages in every workspace of that organization (`releaseMembershipBlocksInOrganization` in `@opengeni/core`, `listOrganizationWorkspaceIds` in `@opengeni/db`). As before, each message starts exactly once, and a paused chat waits until it is resumed.
- 6ae0528: Managed sign-in now allows at most 100 password attempts per account per hour (20 from one address), down from up to 200. New passwords found in the Have I Been Pwned breach corpus are refused at sign-up, password reset, password change and invited-user account setup; only a five-character hash prefix leaves the API, the check is on outside local and test environments by default (`OPENGENI_MANAGED_AUTH_BREACHED_PASSWORD_CHECK` overrides it), and an unreachable lookup never blocks anyone. Better Auth log lines no longer carry request bodies, links, tokens or email addresses. Delegated access tokens (`ogd_`) that would stay valid for more than 24 hours are refused.
- 3b853ca: One IT approval now covers every Microsoft service the app offers in the workspace. The organization admin-consent link requests the combined permissions of all available Microsoft connections that share the same app registration (for example Outlook Mail, Outlook Calendar and OneDrive together), so a company does not need a second approval when someone adds another Microsoft service later. The Microsoft sign-in step now also carries this link as `nextAction.organizationApprovalUrl`, and the connect UI uses it for the approval help, including when a sign-in never came back.
- dd11dad: Connecting a Microsoft work account (Outlook Mail, Outlook Calendar and other Microsoft Graph connections) no longer ends in a generic failure when the person's organization requires an admin to approve the app. When Microsoft returns a consent error (AADSTS65001, AADSTS90094, `consent_required`, `access_denied`), the connect card and setup dialog explain that their IT must approve the app once, with an organization-wide admin-consent link to copy or open and a ready-made message for IT. A sign-in that never came back (the person stayed on Microsoft's "Need admin approval" page or closed it) is remembered in the browser, and the same help appears the next time they open that connection. All wording comes from `connectSetup.*` messages (`organizationApprovalRequiredTitle`, `itMessageWithLink`, `copyMessageForIt` and others), so host apps can replace it through `messages` on `OpenGeniProvider` or `OpenGeniMessagesProvider`. The admin-consent result page now also works for approvals returning through `/v1/integrations/oauth/callback`.
- 91320a4: A page whose sign-in is gone now stops instead of polling on. A request refused because its sign-in expired, was revoked or its cookie lapsed answers HTTP 401 `unauthenticated` with `details.code` `session_missing` (no sign-in sent) or `session_expired` (a sign-in cookie or app credential that no longer signs anyone in); another credential that is not accepted, such as an API key, is `credential_invalid`. Route-rejection metrics and logs carry the same reason instead of `unclassified`. The web app hears the first such refusal, confirms with the session read, and leaves the signed-in app at once, so its polling and streams stop and the sign-in page shows; inside the desktop app the window's sign-in is renewed and the page reloads.

  The desktop app also stops its window being signed out while the app stays signed in. Its window shares the device's session, which is renewed at most once a day by whichever request comes first. When that was one of the app's own requests (it polls the inbox, also right after the computer wakes), the renewal never reached the window's cookie, so the cookie lapsed a week after it was last set. The app now sends its own requests with the window's cookies, and a request that renews the session returns the renewed window cookie with it.

  `@opengeni/contracts` adds `AUTHENTICATION_REQUIRED_REASONS`, `AuthenticationRequiredReason` and `isSignInLostRejection`. `@opengeni/core` adds `AuthenticationRequiredRefusal`. The app state's host can pass `subscribeSignInLost`.

- 5628a56: The Microsoft Teams bot names itself with the configured Teams app name, `OPENGENI_TEAMS_APP_NAME` (default `Opengeni`, at most 30 characters), the same variable the app package generator uses for `name.short`. It appears in the welcome, help, the connect welcome and reminder, the not-available and not-turned-on notices and the AI notice on a new task; text about the Opengeni service and accounts is unchanged. The app package's full description and command descriptions also name the bot by that app name, keeping Opengeni for the service, accounts and workspace. The package generator also accepts a full app name, `OPENGENI_TEAMS_APP_FULL_NAME` (at most 100 characters), for `name.full`, which defaults to the short name. Existing deployments and packages are unchanged.
- Updated dependencies [23964f7]
- Updated dependencies [c976c87]
- Updated dependencies [cb3cf2c]
- Updated dependencies [936423e]
- Updated dependencies [6ae0528]
- Updated dependencies [4664732]
- Updated dependencies [e33947d]
- Updated dependencies [537656b]
- Updated dependencies [3b853ca]
- Updated dependencies [dd11dad]
- Updated dependencies [ec9cfe4]
- Updated dependencies [68b9dc4]
- Updated dependencies [c243348]
- Updated dependencies [91320a4]
- Updated dependencies [c7ba98b]
- Updated dependencies [cbb6761]
- Updated dependencies [f80cd7a]
- Updated dependencies [5628a56]
- Updated dependencies [c472500]
- Updated dependencies [0b65ea4]
  - @opengeni/db@6.14.0
  - @opengeni/core@6.14.0
  - @opengeni/contracts@6.14.0
  - @opengeni/storage@6.14.0
  - @opengeni/config@6.14.0
  - @opengeni/runtime@6.14.0
  - @opengeni/observability@6.14.0
  - @opengeni/agent-proto@6.14.0
  - @opengeni/documents@6.14.0
  - @opengeni/events@6.14.0
  - @opengeni/artifact-tool@6.14.0
  - @opengeni/capabilities@6.14.0
  - @opengeni/codemode@6.14.0
  - @opengeni/codex@6.14.0
  - @opengeni/decisions@6.14.0
  - @opengeni/github@6.14.0
  - @opengeni/interaction@6.14.0
  - @opengeni/tool-gateway@6.14.0
  - @opengeni/vaults@6.14.0
  - @opengeni/vaults-bitwarden@6.14.0
  - @opengeni/vaults-keeper@6.14.0
  - @opengeni/vaults-onepassword@6.14.0
  - @opengeni/vaults-protonpass@6.14.0
  - @opengeni/network@6.14.0
  - @opengeni/xai-subscription@6.14.0

## 6.13.0

### Patch Changes

- b15212e: A message that couldn't start because of access now starts by itself once that is fixed. When its machine is allowed for the chat, the sender's workspace access is restored, or the chat moves to a machine it may use, the saved message is released and started exactly once. A paused, cancelled or edited chat is left alone, and a claim that raced the change is re-read instead of parked. The "Recheck access" button is gone. The notice says what is blocking the message and offers the one action that fixes it: the machine's owner gets "Allow for this chat", others learn who can allow it, and lost membership names a workspace admin. Only an unknown failure offers "Try again". A claim refused because a personal machine isn't approved now reads as "Machine access needed", not as a generic permission check. `useSessionStart` adds `allowMachine`, `needsMachineAccess` and `refresh`, and `@opengeni/react` exports `allowMachineForChat`, `sessionAdmissionNeedsMachineAccess` and `sessionAdmissionMachineAccessCopy`.
- 1c7aa2a: People on a plan that doesn't include their own subscriptions (Codex, Claude, SuperGrok) now hear it before Send instead of after it. The workspace model catalog returns `ownSubscriptionPlan` (`{ key, label, monthlyPriceMicros }`) and the same `requiredPlan` on each own-subscription model while the organization's plan doesn't include them. The plan is the cheapest self-service plan that does, from the plan catalog (`ownSubscriptionUpgradePlan` in `@opengeni/contracts/billing-origin`). Connect pages and onboarding say "Using your own subscription needs Pro ($20/month).". The web and React Native model pickers label those models "Needs Pro" (`requiredPlanHint`) and keep them selectable. The new-chat page shows a notice with one action when one is chosen, and a one-time dismissible heads-up to people who connected one earlier.
- 67905a7: Workspace budgets and the per-person Personal workspace limit can now be set without extra configuration: `OPENGENI_USAGE_ALLOWANCES_ENABLED` defaults to `true`. It was a rollout gate whose precondition (every API and worker enforcing allowances) always holds now that a release only runs past the 0977 migration baseline, yet it stayed off unless an operator found and set it. `false` still refuses new budgets and limits; existing ones stay enforced and can be removed. Organization settings → Billing → Personal workspaces also shows a plain sentence when a limit can't be saved instead of the raw API error.
- Updated dependencies [b15212e]
- Updated dependencies [83d6c60]
- Updated dependencies [1c7aa2a]
- Updated dependencies [67905a7]
  - @opengeni/db@6.13.0
  - @opengeni/core@6.13.0
  - @opengeni/runtime@6.13.0
  - @opengeni/contracts@6.13.0
  - @opengeni/config@6.13.0
  - @opengeni/documents@6.13.0
  - @opengeni/events@6.13.0
  - @opengeni/artifact-tool@6.13.0
  - @opengeni/capabilities@6.13.0
  - @opengeni/codemode@6.13.0
  - @opengeni/codex@6.13.0
  - @opengeni/decisions@6.13.0
  - @opengeni/github@6.13.0
  - @opengeni/interaction@6.13.0
  - @opengeni/observability@6.13.0
  - @opengeni/storage@6.13.0
  - @opengeni/tool-gateway@6.13.0
  - @opengeni/vaults@6.13.0
  - @opengeni/vaults-bitwarden@6.13.0
  - @opengeni/vaults-keeper@6.13.0
  - @opengeni/vaults-onepassword@6.13.0
  - @opengeni/vaults-protonpass@6.13.0
  - @opengeni/agent-proto@6.13.0
  - @opengeni/network@6.13.0
  - @opengeni/xai-subscription@6.13.0

## 6.12.0

### Minor Changes

- 64fd53f: An agent can now ask to attach a repository the workspace GitHub App offers to its own chat with the new first-party `github_repository_attach` tool. Every call waits for a person's approval through the ordinary tool approval card, in the app and in the Slack thread of a chat started from Slack. The card names the repository, the branch and the access, and says when a person removed the repository from the chat earlier. Where nobody can answer, such as a scheduled or unattended run, the call is refused.

  The API attaches only a call a person approved for exactly that repository and branch, from the same workspace GitHub App catalog and `github:use` permission as the repository picker, and never an archived or empty repository. The repository joins the chat's repositories as best effort (`optional`), ends any earlier removal record, and is one of the chat's repositories from the next turn. Asking for a repository the chat already has reports the branch it has, and a repository the App has since stopped offering no longer blocks attaching another. A new `session.resources.added` event records it.

  `@opengeni/core` adds `attachSessionRepositoryResource`, `@opengeni/db` adds `listPersonApprovedFirstPartyToolCalls`, and the timeline shows the call as "Attaching a code repository".

  An approval card for a first-party call whose review states its target facts now lists those facts, in the app and in Slack, as app action cards do; the call's raw arguments stay in Details. The Slack bot message card shows its channel and message this way too.

- 34ff418: An agent's call stops ringing on the person's other Android phones as soon as it is answered or declined on one of them, or the agent cancels it, even when the app on those phones is not running. Settling a call withdraws rings the server has not sent yet and sends each Android phone that rang a silent `opengeniCall` "ended" message with the reason, which shares the ring's collapse key and expires with the ring. Migration 1343 adds the database routine for this without granting it to the runtime; until a later migration grants it, settling a call behaves as before.
- 281af3a: Add `OPENGENI_CLAUDE_CODE_API_KEY_ENABLED` (default off): Connect provider offers a
  "Claude Code (API key)" row that opens the Anthropic API-key connection, introduced by a short
  explanation of the monthly API credits some Claude plans include and how to claim them and create
  the key. Display only; the Claude subscription connection is unchanged.
- f817cf5: Add `GET /v1/auth/display-identity` so a marketing site can show a signed-in visitor as signed in. It resolves the visitor like `GET /v1/auth/get-session` does on a freshly loaded app tab (the selected account in session-set modes) and returns only `{ "signedIn": false }` or `{ "signedIn": true, "name", "image" }` (no email, ids or session data), with `Cache-Control: private, no-store` and `Vary: Origin`. The new `OPENGENI_LANDING_ORIGINS` setting (comma-separated exact origins, empty by default) grants credentialed CORS for that one GET path only; it never widens `OPENGENI_CORS_ALLOW_ORIGIN_REGEX`, and every other path keeps its existing CORS behaviour.
- 33a26d7: Deleting or force-updating a branch other than the repository's default branch as the person now follows the person's GitHub "Create and update work" setting instead of always asking, so with Allow an agent can rebase and force-push its own pull request branches and delete merged ones without stopping for approval. This applies to `git push` (force pushes and ref deletions) and to `gh` requests through the personal GitHub gateway (REST `git/refs` deletes and forced updates, GraphQL `deleteRef`, forced `updateRef`, and `updateRefs`). Force-updating or deleting the default branch, deleting or force-moving tags, and anything the gateway cannot confirm still always ask; with Ask first every rewrite still asks, and Block still wins. The gateway reads the default branch with the person's token (cached for a minute per connection and repository), and Git pushes use the default branch from the live repository check the broker already makes. In managed sandboxes with a repository mounted as the person, the agent prompt says so in one sentence.
- a64e6e4: Allow deployments to configure a separate model for stateless public decision calls without changing agent decisions. Unset public settings retain the shared model; partial overrides never borrow its credentials. Decision responses and usage receipts identify the answering model reported by the provider.
- 2e749ad: Resolve UUID `artifact:` links with one authenticated workspace kind lookup before handing them to host navigation. Chat, embedded viewers, and mobile links now open Sites as well as retained files; old typed routes and native editable-artifact links keep their existing behavior.
- c0b9f88: Add workspace-scoped stateless typed decisions with SDK `decide`. Reuse the
  deployment's configured decision model, chat-completions authority, usage settlement
  and residency checks. Calls are deployment-funded, independent of customer agent
  allowances, with optional tenant-label attribution and off-path usage receipts.
  Preserve typed refusals and reported, estimated and unknown provider costs.

### Patch Changes

- 21195cc: An ordinary `git push` as the person (a new branch or a fast-forward) from a shallow clone, the way managed sandboxes clone, no longer asks for approval as "Push to <repository>". Git sends a shallow clone's `shallow` lines before the first command, and the push reader now finds the capabilities on that first command, as Git's own receive-pack does. A fast-forward larger than the inspection limit is checked from the commits read before the cut instead of being asked about as a force push. Commit parents are read as Git reads them (only the `parent` lines right after `tree`), so a crafted commit cannot pass a force push off as a fast-forward. Force pushes and ref deletions still ask.
- 3929153: Prepare incoming voice connections while ringing only on phones with a native audio device that guarantees silence until Answer. Hold context delivery until the answering phone wins, release unused preparations silently, and retain connect-on-answer behavior on other hosts.
- 2e1e9c6: Send always wins over the saved draft. Starting a new chat or sending in an existing chat now carries exactly what is in the box and is never refused because the draft changed, on web, the Mac app and mobile; retries stay safe through the message's client event ID.

  API change: `expectedNewSessionDraftRevision` on create and `expectedDraftRevision` on composer submit no longer make the server refuse a Send with `NEW_SESSION_DRAFT_CONFLICT` or `DRAFT_CHANGED`. They are now the revision the sender last saw, the basis for clearing the draft: after an accepted Send the server clears the draft only while it is still at that revision or holds exactly what was sent. Otherwise a newer draft typed on another device stays (composer submit returns it as `draft`) and the composer shows it. Composer submit now also accepts `expectedDraftRevision: 0`, meaning the sender saw no saved draft. Draft saves keep their revision checks.

  A person's other devices now follow their latest draft live through a private, content-free hint on the workspace live stream (`workspace.drafts.changed`), and typing over another device's edit saves on top of it instead of asking which draft to keep. Mobile new chats now clear the saved draft they were sent from. Against a server from before this change, a mobile new chat that the server refuses over its draft is retried once without the draft, as such servers always accepted.

- 2c46a64: The session list (`GET /v1/workspaces/:workspaceId/sessions`) and session lineage routes now read their per-session decorations at the same time instead of one after another. On the list these are background-command activity, automation targets and the effective tool policy; on lineage they are automation targets and policy. Responses, headers and errors are unchanged: when more than one read fails, the request still returns the error the old order would have returned.
- bd4f53a: A new Slack task now starts with the repositories in the person's new-chat form, the same ones a new chat in the app would start with, instead of up to five repositories gathered from every session the person used in the last 30 days. It keeps the existing limits: at most five, in form order, only through the workspace GitHub App catalog on each repository's default branch, archived and empty repositories skipped, and every one best effort. A form with no repositories starts the task with none. Connectors, Opengeni tools, Sandbox Environment and compute still follow the workspace defaults, and an explicitly chosen model still carries over.

  `@opengeni/core` adds `getActorNewSessionStartChoices`, which reads the form once and returns the explicitly chosen model policy and the form's repositories. `getActorNewSessionModelChoice` is unchanged.

  Breaking: `@opengeni/db` removes `listRecentSessionRepositoryResources`, which only served the old Slack selection.

- bee1e4c: With `busySend: "steer"`, a message sent while a turn runs now always reaches that turn, even when the client's copy of the session is a few seconds behind. The composer used to pick Steer or Send from its own view of the session, so a Send right after a turn started could be queued and answered only after the turn finished. It now submits the new `delivery: "steer_or_send"` (accepted by `steerMessage` and draft submits), and the server resolves it under the same locks that start and settle turns: it steers a running or just-starting turn, starts a turn when the session is idle, and queues without resuming when it is paused. Only the resolved `steer` or `send` is recorded, so nothing the model sees changes. Exact retries replay the first decision. Plain `send` and explicit Queue are unchanged, and the composer falls back to its own choice against a server without `steer_or_send`.
- Updated dependencies [64fd53f]
- Updated dependencies [2aa8ba4]
- Updated dependencies [7332869]
- Updated dependencies [34ff418]
- Updated dependencies [d29c500]
- Updated dependencies [43d3a37]
- Updated dependencies [6c69279]
- Updated dependencies [831f2ef]
- Updated dependencies [4eb53af]
- Updated dependencies [281af3a]
- Updated dependencies [af5b686]
- Updated dependencies [2117a2d]
- Updated dependencies [a898141]
- Updated dependencies [26c2fbd]
- Updated dependencies [85622d5]
- Updated dependencies [e9222e0]
- Updated dependencies [f8b792f]
- Updated dependencies [f817cf5]
- Updated dependencies [8cc1ddd]
- Updated dependencies [a43ce53]
- Updated dependencies [c63eeb2]
- Updated dependencies [33a26d7]
- Updated dependencies [a64e6e4]
- Updated dependencies [98938f0]
- Updated dependencies [3929153]
- Updated dependencies [ccb5188]
- Updated dependencies [752da12]
- Updated dependencies [a17033b]
- Updated dependencies [2e1e9c6]
- Updated dependencies [2e749ad]
- Updated dependencies [bd4f53a]
- Updated dependencies [fcdf7de]
- Updated dependencies [8099970]
- Updated dependencies [76da55e]
- Updated dependencies [bee1e4c]
- Updated dependencies [94360cf]
- Updated dependencies [913e2b4]
- Updated dependencies [f1999bf]
- Updated dependencies [c0b9f88]
- Updated dependencies [00dd24b]
- Updated dependencies [1445841]
  - @opengeni/config@6.12.0
  - @opengeni/contracts@6.12.0
  - @opengeni/core@6.12.0
  - @opengeni/db@6.12.0
  - @opengeni/runtime@6.12.0
  - @opengeni/observability@6.12.0
  - @opengeni/events@6.12.0
  - @opengeni/network@6.12.0
  - @opengeni/decisions@6.12.0
  - @opengeni/documents@6.12.0
  - @opengeni/github@6.12.0
  - @opengeni/storage@6.12.0
  - @opengeni/artifact-tool@6.12.0
  - @opengeni/capabilities@6.12.0
  - @opengeni/codemode@6.12.0
  - @opengeni/codex@6.12.0
  - @opengeni/interaction@6.12.0
  - @opengeni/tool-gateway@6.12.0
  - @opengeni/vaults@6.12.0
  - @opengeni/vaults-bitwarden@6.12.0
  - @opengeni/vaults-keeper@6.12.0
  - @opengeni/vaults-onepassword@6.12.0
  - @opengeni/vaults-protonpass@6.12.0
  - @opengeni/xai-subscription@6.12.0
  - @opengeni/agent-proto@6.12.0

## 6.11.0

### Minor Changes

- d8e2bbc: Add opt-in owner-authorized automatic credit top-up settings, card setup and SDK methods, with durable Stripe PaymentIntent recovery and tax-inclusive UTC monthly caps. Deployment activation is off by default.
- 888aaf5: The Excel add-in now moves whole workbooks both ways. `excel_run` takes two new optional parameters. `files` lists up to five chat artifactIds: the pane downloads them as the person and hands them to the code as `files[i]` (`artifactId`, `name`, `contentType`, `base64`), for `Excel.createWorkbook` or `insertWorksheetsFromBase64`. `saveCopyAs` names a copy: after the code runs, the pane reads the whole workbook with `Office.context.document.getFileAsync` (unsaved changes included), uploads it as the person, and the server publishes it to the chat with the chat's audience, so the result's `copy` carries an artifactId the agent can link. `code` is optional when only a copy is wanted. New `@opengeni/sdk/office` exports: `readWorkbookFile`, `workbookCopyFilename`, `XLSX_CONTENT_TYPE`, `OfficeRunFile`, `WorkbookFiles`, `WorkbookRunFile`, `WorkbookRunRequest` and `WorkbookRunResult`; `WorkbookLink` takes a `files` option (`download`, `upload`) and run code receives `files` as a fourth argument.
- 8a8864c: `gh` in a managed sandbox acts as the person on repositories mounted through Your GitHub, as on their own computer: `gh repo`, `gh pr`, `gh run`, `gh workflow`, `gh issue`, `gh release` and `gh api` all work. A new personal GitHub gateway on the API (`/v1/github/personal/gateway/{api,uploads,git}/...`) adds the person's token per request after checking the session's short-lived broker pass, the connection, the repository allowlist and repositories removed from the chat; the token never enters the sandbox. The sandbox `gh` wrapper runs `gh` against the gateway through a per-command local proxy, and `gh repo clone` clones through it. Each request maps to the existing GitHub action policy, so one Allow/Ask/Block setting covers the `github_personal__*` tools and `gh`: reads pass, ordinary writes follow the policy, and destructive or unrecognised requests always ask. A request waiting for approval fails with a clear message and the normal approval card, and the exact same request runs once when sent again after approval. Git pushes as the person that delete a ref or force-push now ask. Sessions without a repository mounted as the person, Opengeni app repositories and Connected Machines are unchanged. The agent prompt tells the agent that `gh` acts as the person there.
- e10e748: Add configurable organization credit alerts, durable recipient/email receipts,
  unusual-spend detection and billing-authorized notification APIs. Expose settings
  and notices in the SDK without charging money or leaking organization billing
  events into workspace feeds.
- 3f64150: Your GitHub can use **All my repositories** (offered once `OPENGENI_GITHUB_PERSONAL_ALL_REPOSITORIES_ENABLED` is on, after every API and worker runs this release; `allRepositoriesAvailable` on the connection status), read only or read and write, instead of a chosen list: any repository the person can currently reach on GitHub works in chats, the git broker and the `github_personal__*` tools, checked live with GitHub (cached for a minute; renamed repositories are followed). A repository a person removed from a chat stays refused in that chat. The chosen list is kept, so switching back restores it; turning the mode off, or narrowing it, ends work accepted before, even if it is turned back on. Catalog items keep `selectedAccess` as the saved choice and add `effectiveAccess`, the access usable now. Repository search in the chooser and the session picker now asks GitHub, so it finds repositories beyond the first 100 (`query` on the personal repositories list; `allRepositoriesAccess` on the selection state and the replace request). New read tools work without a sandbox: `organizations_list`, `owner_repositories_list`, `workflow_runs_list`, `workflow_run_get` and `workflow_job_logs_get` (bounded, tail first, paged, read with HTTP ranges from the log storage). `organizations_list` comes from the person's repository access, which the connection's `repo` scope allows. One shared check, `checkPersonalGitHubRepositoryAccess` in `@opengeni/core`, decides repository access for every caller, including the `gh` gateway. GitHub REST bridge bodies and commit messages (issues, pull requests, comments, reviews, merges) keep their line breaks and tabs instead of being rejected as invalid.
- 6abf872: Integration Knowledge sync is fully removed. A migration deletes the leftover Knowledge source sync tasks with their runs, sync state and wakes, and any saved `knowledge_source` facets; Automations no longer show "Sync retired" and the integration facets panel no longer shows "Retired" sources. Native Google Drive and Atlassian source connections left from the old sync stay hidden and inert; the generic connection DELETE still revokes them. Schedules only run agent turns. The native Google Drive and Atlassian source OAuth, callbacks, lifecycle and source routes are gone; Google Drive, OneDrive and Atlassian keep working through their agent-tool connections.

  - Removed internal entry points: `@opengeni/documents/google-drive`, `@opengeni/documents/atlassian` and `@opengeni/contracts/google-drive-native-retirement`. `@opengeni/contracts/knowledge-source-sync-retirement` now exports only `KNOWLEDGE_SOURCE_SYNC_RETIRED_MESSAGE`, and `@opengeni/contracts/atlassian-native-retirement` only the historical tool names.
  - Removed internal `@opengeni/contracts` root exports: `KnowledgeSourceSyncScheduleControl`, `scheduledTaskKnowledgeSource`, `requireScheduledTaskKnowledgeSource` and `knowledgeSourceAgentConfig`.
  - The `OPENGENI_GOOGLE_DRIVE_CLIENT_ID`, `OPENGENI_GOOGLE_DRIVE_CLIENT_SECRET`, `OPENGENI_GOOGLE_DRIVE_SYNC_*`, `OPENGENI_GOOGLE_DRIVE_PROVIDER_*`, `OPENGENI_ATLASSIAN_CLIENT_ID` and `OPENGENI_ATLASSIAN_CLIENT_SECRET` settings are no longer read.
  - Public SDK surface is unchanged until the next major: `browseAtlassianSources`, `saveAtlassianSources`, `setAtlassianLifecycle`, `transitionGoogleDriveLifecycle`, `browseGoogleDriveFacetSource`, `saveGoogleDriveFacetSource`, `disconnectGoogleDriveConnection`, `CreateKnowledgeSourceSyncScheduledTaskRequest`, `agentConfig.knowledgeSource` and `KnowledgeSourceSyncRunSummary` are deprecated. Their routes answer 410, except `disconnectGoogleDriveConnection`, which now revokes through the generic connection DELETE.

### Patch Changes

- a6a76f1: Slack agent, open agent, chat title and `bot_template_save` texts the model reads are shorter, with the same rules. Text the server already enforces, or that the core prompt already says, is gone.
- c69598a: The agent's own texts no longer name the product, so an agent that a host gives its own identity presents only that identity. The `privacy_facts` result says "this deployment" and "Request settings" instead of naming Opengeni, and the provider table describes requests in the passive voice ("Chat turns ask Azure not to store …"); every privacy, model and provider fact is unchanged. Three system-prompt clauses (secret references, GitHub app repositories, the GitHub app in integration setup) say "built-in workspace tools" and "the workspace's GitHub app". The `wait_for_input` and `goal_complete` descriptions say "the runtime", the GitHub, secret-profile, scheduled-trigger and Slack-suggestion descriptions drop the name, the Connected Machine descriptions and the setup-card description name the deployment's configured browser extension, and tool results such as workspace-machine faults, owned-box repairs, cross-workspace refusals and the secret-approval reply use the passive voice. The default identity, tool names, provenance markers such as `[Opengeni setup notice]`, and names of software a person installs are unchanged.
- 10ee575: Connected Machine agent updates now target only a published release and stop waiting forever for open browsers. Unpinned, a deployment followed its source tree's agent version, which is raised when an agent change lands and published later, so machines were asked to install a release that did not exist yet and failed with `manifest_download_failed`. The API now checks that the release's signed manifest exists and otherwise targets the newest published patch release below it; a pinned version is used as set. The install routes (`/agent/latest/<asset>`, `/agent/stable/manifest.json`) and the Machines page name the same release. A retryable failure such as a failed download is retried after 10 minutes, doubling after each further failure for the same release up to 6 hours, instead of hourly. An agent older than 0.1.58 closes its managed browsers when it updates, so its automatic update used to be postponed whenever any browser was open, which on a shared machine could be forever. Now browsers whose sessions have no turn underway (and are not waiting for input within one) do not hold the update. Once browsers in use have held the update for a day, they get a closing time 30 minutes later, every browser observation an agent gets from that machine says when its browser will close, and the update is requested then; a busy refusal keeps that announcement for 30 minutes, after which an update that did not happen ends the announcement and the wait starts over. Migration 1270 adds `enrollments.agent_update_browsers_wait_since`, `agent_update_failed_attempts` and `agent_update_browsers_close_at`.
- 8d1edfc: Self-hosted operators can let API-origin work (organization access keys, embedded products) use the organization's own connected subscriptions with `OPENGENI_API_CONNECTED_SUBSCRIPTIONS_ENABLED=true` (`apiConnectedSubscriptionsEnabled`, default `false`). It is deployment configuration on the API and worker processes, never a request or tenant setting. With it on, agent turns, goals, schedules, stateless model calls, transcription, realtime voice, titles, model lists and defaults no longer refuse or skip connected subscriptions for API work; paid-plan requirements still apply where credit billing is active. Off, API selections of a subscription still return `403 subscription_api_unavailable`, as before. The operator is responsible for its provider's terms.
- d8e2bbc: Normalize automatic top-up journal grants for legacy/custom migration owners in
  an additive migration, preserving append-only intent before role reprovisioning.

  Run automatic top-up reconciliation through the API lifecycle and atomically enqueue owner notifications in the shared billing outbox, preserving replay snapshots and disabled-mode recovery.

- 276001c: An automation run in a chat now reads as what happened, not as its instructions. A run shows one plain, centered line (the automation's name and what the event that started it says, for example "Ticket assigned to you: T-4907 Refund request from Contoso"), then the agent's answer. The pending and delivered events for a run now carry the automation's name as their summary, plus `automation: {name, eventSummaries, eventCount}` on the member, so the instructions never reach a chat; the agent still reads them in the update as before. Older runs read "Automation run".

  A run with nothing for the person stays out of the chat. New occurrences tell the agent to answer exactly `NO_REPLY` when nothing needs the person, and the web and native timelines then draw neither the run's line, its work nor its answer; the token itself is never drawn anywhere, even while it streams. `NO_REPLY_SENTINEL`, `isNoReplyText` and `mayBecomeNoReplyText` come from `@opengeni/contracts/no-reply`, shared with Slack replies.

  `agentSignals={false}` on `SessionConversation`, `MessageTimeline`, `NativeSessionScreen` and the native `MessageTimeline` now also keeps turn rows to their status (no step preview or host `turnSummary` facets) and shows an automation run as only its line and answer: no work row, nothing while it works, and nothing for a failure only an operator can fix. `automationRunOutcomesOnly`, `automationRunLine`, `isAutomationRunBatch` and `readableWorkIsEmpty` are exported for hosts that build their own timeline.

- 8767fab: In a person's own connected Chrome, Chrome can leave a capture of a tab behind another one in its window unanswered while it draws for the next capture request, and then answers both with that drawing. Such a capture, viewport or full page, is now asked again every second with a small request while it has not answered, so these captures complete in about a second instead of stalling or timing out; a viewport capture still unanswered (or still refused as undrawn) after 5 s stops with a plain reason that suggests trying again. A capture of any other tab has the whole capture deadline instead of being cut short at 3 s. The extension transport now honours command time limits, so no connected Chrome capture waits past the capture deadline. The screenshot API now passes the stall reason, and the reason a capture of a tab Chrome had not drawn yet gave up, to the caller instead of a generic error.

  Chromium serves a full-page capture by changing the tab's emulation and puts back what each capture request saw when it began, so a small request sent while a full-page capture waits puts the capture's emulation back after the capture restored the tab's own; left there, the tab stayed at the capture's size and stopped following its window. Once every request has answered, the driver now clears that emulation, which the extension now admits (`Emulation.clearDeviceMetricsOverride`, which only removes an emulated size). A tab Chrome does not show can keep the page's height as its view size until Chrome next lays it out, when it is shown or its window changes. With an older extension the clear is refused and a full-page capture of such a tab behaves as before.

- 52e1ed5: A browser or Desktop on a Connected Machine is no longer retired when it is used while its task runs on another machine. The request is refused with a final conflict that names the machine it runs on, and the browser keeps running there, so the task can use it again after moving back. The browser view explains that the chat is working on another computer.
- 8e7f3ac: `call_user` no longer tells the agent never to call again. Its description and every result (answered, declined, missed, cancelled, and each refusal) now state only what happened, what the person sees (a missed call leaves a missed-call notice with the reason) and, for a refusal or decline, when this chat can call again. Whether to call again is left to the agent, which the description reminds that every call interrupts the person, so it weighs how urgent it is and whether they asked to be called. The call limits are unchanged.
- f12070a: A turn that waits a long time for subscription capacity is no longer silent, and switching the chat's model or pausing it now releases the waiting turn.

  A wait is long when its reset is at least 15 minutes away, unknown, or needs a person. When one starts, a worker's parent gets a `child_waiting_capacity` notice right away: it now carries `resetsAt`, names the provider correctly, says how to continue sooner (switch the worker's model with `session_set_model`), wakes the parent instead of waiting for its next turn, and the worker delivers it as soon as the wait is armed. A top-level chat's person gets an inbox notification with the reset time, withdrawn when the wait ends. Short waits stay quiet. `OPENGENI_CHILD_LIFECYCLE_NOTICES_ENABLED` now defaults to on; every image since August 2026 understands these notices.

  Switching a chat's model moves a turn that is waiting for capacity onto the new model in the same commit, and the turn continues there now (the `session_set_model` receipt reports `capacityWaitingTurnContinuesNow`). Pausing a chat stops its capacity-waiting turn: the wait is removed and the turn waits for Resume, or for a model switch, like a paused running turn. A workspace pause still keeps the wait for Resume.

- 56801f4: `scrubClientErrorText` now runs in time linear in its input. URL query and fragment removal matches each whole URL and cuts the query in the replacement, and JWT redaction skips candidates that cannot complete, so long runs of URL or JWT prefixes no longer make the scrubber rescan the rest of the text from every prefix. The output is unchanged. The client error beacon route also refuses a diagnostic field longer than twice its projected bound before scrubbing it.
- 1ee6ee2: A compute sandbox whose guest agent stops answering is restarted where it is: its host ends its VM, forgets any saved memory image and boots it again from its files on the same host, without first archiving it (memory included) to object storage. Before, a restart was a hand-off of the whole sandbox, and on a slow store that archive could take hours while the host refused every wake, so every command failed with "sandbox was not ready". A hand-off that is still storing after two minutes now gives way to a wake: the wake cancels it and the sandbox runs on from its local copy, which stays the newest copy. Hosts also tell the server through the agent link while they hand a sandbox off; the server then no longer restarts that sandbox as unresponsive (the agent sees a plain "being moved or saved by its host" status instead of a restart loop) and `sandboxes_list` shows it as recovering, with `hostBusy: "handing_off"`, instead of ready. An older host without in-place restarts still gets the hand-off restart.
- 9ca7447: A Connected Machine control request now accepts only the reply that names it. `NatsControlRpc` compares the reply's `requestId` with the request it sent, on every request path and on the delivery-token negotiation probe; a reply for another request, or for none, is refused as a malformed response instead of being returned as the result, and a probe answer that names another probe issues no tokens and no longer turns the subject into one-shot delivery. Before, only file transfers checked this.

  The compute agent gateway now forwards a sandbox agent's publish to an `_INBOX` subject only when it answers a request the gateway delivered to that same session and that has not been answered yet, and only once. Publishes within the agent's own subject scope are unchanged.

- 2a02889: Dictated text arrives sooner after you stop. `GET /recordings/:id/transcripts` takes `waitSeconds` (at most 25) and an optional `waitFor` version, and answers the moment that version (or the newest) is complete or failed instead of at once; `listRecordingTranscriptVersions` passes them, and `useVoiceInput` waits this way instead of checking every second. The worker also downloads a track's uploaded pieces 16 at a time when preparing its audio, instead of one after another. A dictation longer than 25 seconds is cut at the speaker's pauses into pieces of about 15 seconds (never more than 50), found in its decoded 16 kHz audio, and all pieces are heard at once, at most 8 together, so a long dictation is ready about as soon as a short one. Before, it was cut every 50 seconds wherever that fell, and the pieces were heard one after another. A meeting's transcript is ready sooner too: a track's pieces go to the model 4 at a time instead of one after another, and each piece is cut by seeking to it rather than decoding the whole track up to it.
- 1dd67fa: Managed-auth email verification now keeps the newest sign-up's password. While an address is unverified, each email sign-up for it replaces the account's password, and each verification link is bound to the password stored when it was sent, so a newer sign-up makes earlier links answer like any invalid link (the person can request a new email). Following the current link verifies the address with that password from any browser or device and revokes existing sessions. This replaces the sign-up browser cookie: no `opengeni.sign_up_browser` cookie is set, and verifying on another device or after a mail scanner opened the link no longer discards the password. A repeated sign-up's verification link keeps the callback URL that sign-up asked for.
- b631728: An expired connector account is no longer invisible. When a refresh token is rejected and a connection moves to `needs_reauth`, the turn that hit it posts one inbox notice to the person who started that turn ("Gmail needs reconnecting", naming the account), deduplicated per connection. The turn notice for unavailable connectors now lists the accounts that need reconnecting with the day they stopped working, and `capability_catalog_search` says the same in the item's setup text and a new `setup.reconnect` list. `capability_authorization_request` takes an optional `connectionId` (picked automatically when exactly one account can be reconnected) and posts a card that reconnects that same account, instead of a fresh Connect card that could not finish because the account was already connected. The web and native cards show "Reconnect <service>" and skip the ownership choice.
- b05587f: A workspace's GitHub App repositories now follow GitHub. A repository added to a bound installation, including a new repository of an "All repositories" installation, appears for the whole workspace without reconnecting, and one removed from it stops being usable at once. The App's `installation_repositories`, `installation` and `repository` webhooks update every bound workspace (even with event triggers off), and every repository listing applies the list GitHub just returned, so a missed webhook repairs itself. Opening the new-chat repository menu re-reads the list. Bindings still need the original owner proof; following GitHub's later selection is the delegated behaviour, documented in `docs/github-app.md`. New Apps also subscribe to `repository` events.
- 215bbfa: `inbox_tidy` now acts for the person whose message started the calling turn, as `notify_user` and `call_user` already do: their inbox, their tidy policy, and only their items to list, snooze or dismiss. Before, it always used the session owner's inbox, so another member's turn in a shared chat could reach it. A turn with no person behind it gets the existing empty result.
- a18f5d8: Listing browsers and Desktops no longer offers one as active after its chat moved to another machine. A browser or Desktop left on a Connected Machine its chat has moved away from was only marked retired when something next opened it, so discovery listed it as reusable and opening it was then refused. The list now records the move first, shows it as lost, and ends what the move left on the former machine in the background, as opening it already did.
- 5853742: The unauthenticated local access mode no longer answers with wildcard CORS when `OPENGENI_ENVIRONMENT` is something other than `local` (for example the Helm single-node profile). In local access mode, in any environment, only the `OPENGENI_WEB_BASE_URL` and `OPENGENI_PUBLIC_BASE_URL` origins and the exact origins in `OPENGENI_LOCAL_ALLOWED_ORIGINS` receive CORS responses; other origins get no CORS grant. The web app served from the API's own origin is unaffected. A browser app that calls such a deployment from another origin needs that origin in `OPENGENI_WEB_BASE_URL` or `OPENGENI_LOCAL_ALLOWED_ORIGINS`. The `Host` checks of the local development stack are unchanged and still apply only in the `local` environment.
- f45c58f: MCP event subscriptions that poll a server now keep their MCP session between polls. Before, every poll opened a new session, so each `events/poll` came with a `server/discover` probe, `initialize` and `notifications/initialized` (and, after the type cache expired, `events/list`): about four requests where one was needed. The subscription pump now keeps one session per event source (one server with one sign-in), shared by all subscriptions on it, and reads the server's event types once per session. A session the server no longer knows (HTTP 404, or 400 for an unknown session) is replaced by a new one and the poll is sent again, once; a session that fails below the protocol is dropped so the next step starts afresh; one unused for 15 minutes is ended with an HTTP DELETE, as is every kept session when the pump stops. A server that refuses the `server/discover` probe is remembered as a 2025-era server, so its later sessions start with `initialize` directly. Each request still carries the source's current credential, so a refreshed token keeps the session. Kept sessions never hold a server-sent event stream open. Sessions are per process, so a restart or another replica opens its own on its first step. A subscription whose event type is missing from the types a session already read looks again once before it is blocked, so a newly offered type is found.
- 261468e: The MCP OAuth protocol posts (`POST /oauth/register`, `/oauth/authorize` and `/oauth/token`) now refuse a request body larger than 16 KiB with 413 while it streams, before parsing it. They previously had only the generic API request-body ceiling, so a large anonymous form or JSON body was read and parsed in full before any check. Normal OAuth requests are far below the new limit.
- 2a02889: A meeting's speakers are told apart while it is still being recorded, so its transcript is ready sooner after it ends. While a meeting records, the worker goes through each audio track's new audio every minute or so (at most five minutes behind in a long meeting) and keeps the voice windows it found beside the audio; when the meeting ends, speaker detection only goes through what came after the last scan. Before, all of it was gone through after the end, which for an hour-long meeting took minutes. Results are the same either way. The kept windows are deleted once the transcript is made, and with the meeting's audio. The workflow client gains an optional `startRecordingSpeakerScan`; without it speakers are told apart only after the meeting ends, as before.

  A meeting's microphone and computer-audio tracks are also prepared and transcribed side by side instead of one after another.

- 432bccf: When a session no person owns posts a notification and a workspace or organization webhook receives it, notify_user now tells the agent it was handed to that integration instead of reporting it as undelivered.
- 7ab60df: Connecting a model provider is now the same on the organization's Models page and on a workspace's: Connect provider lists the same providers in the same order (Codex, Claude subscription, SuperGrok, Azure OpenAI, OpenAI API, Anthropic API, OpenRouter, Vercel AI Gateway, Opper and Custom endpoint), each opening the same connect step. Only where the connection lives differs: organization owners and admins connect an organization account and choose its Available in; a shared workspace's admins connect Azure OpenAI, OpenAI and custom endpoints as that workspace's own keys from the same steps (they used to get a shorter list and a separate form lower on the page); anyone else sees API-key providers listed but disabled, with who can add them. The separate "OpenAI, Azure OpenAI and compatible endpoints" section is gone; a workspace's own keys are listed with its other accounts and disconnect from their row.

  Azure OpenAI is one step: endpoint, deployment name and key, checked together with a short test message before anything is saved, so it ends with a working model. Pasting any address Azure shows for the resource (Cognitive Services or Foundry endpoint, or a deployment's Target URI) reads as its `https://RESOURCE.openai.azure.com` endpoint, and a Target URI fills in the deployment name. OpenAI asks for its first model the same way.

  API: `PUT /v1/organizations/:id/model-providers/openai|azure_openai` accepts an optional `models` array (up to 16 model IDs or deployment names). Each is checked with the key (or Entra sign-in) in the request before saving, and they are saved with the connection in one transaction; other provider kinds refuse it with 422. Requests without `models` are unchanged.

- edfdcef: MCP OAuth now uses a client from `OPENGENI_INTEGRATIONS_OAUTH_CLIENTS_JSON` only for the authorization server whose metadata it actually fetched. Previously the `issuer` named inside that metadata could also select an operator client, even when it differed from the server that served it. An entry now matches the fetched authorization server URL, or an issuer equal to it apart from a trailing slash. The OAuth callback applies the same rule. Providers whose metadata issuer matches their authorization server are unaffected.
- 1b8dc89: Migration 1272 grants the runtime role EXECUTE on the organization vault list (1218) and the organization machine and rig list (1224), which both withheld it for one release. Readiness and provisioning now require them, and `GET .../organization-vaults`, `GET .../organization-machines` and `GET .../organization-rigs` always list every organization one wherever it works. Their `complete` field is always `true`; servers before 1272 could list only the ones that work in the requested workspace and sent `false`.
- 7bfb33d: A connected password manager login whose password needs a person's approval before each use no longer keeps its passkey out of the agent's browser. Only an approval rule on the whole item, or (for a passkey saved in Opengeni) on one of the passkey's own fields, holds a passkey back, the same way field rules already apply to every other secret use. Each passkey lease now logs `browser.passkey.leased` with the relying parties loaded and every item skipped with its reason (`approval_required`, `secrets_disabled`, `provider_unavailable`, `provider_cannot_read_passkeys`, `provider_read_failed`, `provider_returned_no_passkeys`, `incomplete_passkey`), once per browser until the outcome changes. The write-back after a browser action logs `browser.passkey.synced` with `loadedRpIds` even when nothing was saved or asserted, while the browser held passkeys, so a sign-in that never reached the authenticator can be told apart from one that never had the passkey.
- 486e0bf: Keep supported published SDKs working against the current hosted API with a
  deterministic integration matrix and prevent silently removing tested versions.
  SDK requests identify their package version for content-free request diagnostics;
  the optional header never changes authorization or compatibility admission.
- ba482ea: Archiving a chat no longer silently stops sub-chats that are still in use, and archived chats can be restored. Archive is refused (409 `session_archive_blocked`, blockers of kind `active_sub_chat`) while a sub-chat is running, waiting for input, working on a goal or was messaged by a person in the last 14 days; the refusal names each one with how many, and repeating the request with `confirmActiveSubChats` listing them archives them too. In the web app a notice names them and offers "Archive all". `{ "archived": false }` now restores a chat at any time: within the undo window it is the exact undo, and later the chat and the sub-chats archived with it come back, with content already in long-term storage put back from the verified bundle in the background (`retention.archive.restoring` until done). A restored chat whose running work the Archive stopped is put back to idle and resumed, so it takes new messages again; the turn the Archive cut off reads as interrupted. Archived chats show a "Restore chat" button.
- 33fa324: Stateless model calls are admitted as before #7241 again: admission reads the spendable balance and never reserves an estimated cost, and requests without `max_tokens` are no longer given a default output limit. Parallel admitted calls may overshoot together, as documented in `docs/usage-allowances.md` and `docs/session-usage-limits.md`. The `model_call_credit_holds` table is left in place, unused, and is dropped in a later contraction migration.
- a294045: The rate limiter for public chat share-link reads and managed account setup now checks a source's own bucket before the shared one, and spends a token from each only when both admit the request. It used to take the shared token first and keep it when the source's own bucket refused, so one source sending far more than its allowance could use up the shared capacity and get other sources refused.
- 4eacce1: Changing where a workspace-shared connection's credential is sent now needs integration administration (`capabilities:manage`) and a new credential in the same request. A `PATCH` to a shared connection that changes its `providerDomain`, `kind`, or `metadata.mcpUrl`, `metadata.resource` or `metadata.credentialRole` returns 403 for members without integration admin rights, and 400 when no replacement credential is supplied. Other edits to shared connections, and every edit to a member's own personal connections, work as before.
- 4b5576f: The Site publication readiness scan now runs in time linear in the page size. It collects the variables assigned to collections in one pass and then checks call sites once, instead of rereading the page for every assignment, and identifiers start only at a token boundary, so a page with many assignments or long `$`-separated names no longer makes the scan take seconds or minutes.
- 54e9620: Files from a private Slack session now belong only to the person it belongs to. A bot DM or private handoff session was already visible only to its owner, but the images they attached to it and the files and screenshots its agent produced were ordinary workspace files that other members could list and download. Images imported from a private Slack interaction and files produced by agents in a session whose root a private Slack interaction owns now get that person as their private owner, as in an Only-me session; the Knowledge learning destination is unchanged. The session screenshot routes (`/sessions/:sessionId/artifacts/:artifactId` and its `/content`) now apply session read authorization to every caller, not only agent attempts, and answer a session the caller may not read like a missing artifact. Files created before this change keep their existing audience.
- 1a207de: The Microsoft Teams bot now has a first-run, help and AI experience. Adding it in personal scope sends one welcome that says what Opengeni does, that replies are AI-generated, that an Opengeni account is needed, its main limitations and how to get help. `help` is answered with fixed text in Teams, for linked and unlinked people, without starting agent work, `link` asks for a fresh account link, and `unlink` (with a confirmation button) removes your Teams link from inside Teams. Teams shows a typing indicator while a reply is being produced. Replies are sent as Markdown, with tables, deep headings, images, rules and tag-like text rewritten into what Teams text messages can show. Agent replies carry Teams' AI generated label and thumbs up/down feedback buttons, and feedback is recorded as ordinary Opengeni feedback on the chat and turn.
- 3ef0bd4: When the Teams bot is @mentioned in a group chat or channel thread, the agent now sees the recent messages it was not mentioned in, as Slack already does. A package built with `OPENGENI_TEAMS_APP_CONVERSATION_CONTEXT=true` asks for the `ChannelMessage.Read.Group` and `ChatMessage.Read.Chat` resource-specific permissions, so Teams delivers every message in a conversation where the app is installed; Opengeni keeps a bounded recent window, follows Teams edits and deletions, and attaches it to the mention. Only a fresh @mention still triggers a reply. A follow-up mention in the same channel thread now continues that thread's chat instead of opening a new one. Team-scope packages now declare `supportsChannelFeatures: "tier1"`, which the Teams admin center requires for manifest 1.25 uploads.
- 84647c6: Every 1:1 message and install in Microsoft Teams now gets a reply with a way forward. In an organization that hasn't connected Opengeni, `help` and `unlink` carry the Connect your organization button (or tell non-admins to ask their admin), and once a person's or tenant's cards are used up, a short reminder to send `help` answers instead of silence. A personal Microsoft account is told that Opengeni needs a work or school account. A linked person who can't start chats in the connected workspace is told why and to ask a workspace admin for access, and `unlink` from someone who isn't linked offers linking. The not-available notice names `OPENGENI_SUPPORT_EMAIL` when it is set, and help and the welcome name it when there's no self-serve setup. A 1:1 message with only a file, an image or no text is told to send the request as text. Short reminders no longer have a per-person cooldown (they stay capped per person, tenant and deployment). Mentions in a group chat or channel that isn't turned on, or in an organization that isn't connected, get a short reply, at most one per person a minute, and a person who can't start chats is pointed to their 1:1 chat there. Onboarding reply limits are now counted in the database across API replicas (migration `1300_teams_bot_onboarding_limits.sql`) instead of per replica, falling back to memory when the database can't be reached. A reply Teams refuses is given back to the person's and tenant's counts only, so the deployment-wide hourly cap still bounds retries; a throttled reply keeps every count, so one person flooding their own chat can't use up other tenants' replies.
- 0b91aac: Replies the Microsoft Teams bot sends itself (help, link, unlink, the link card, onboarding replies, reminders and notices) now go out once per message across API replicas and redeliveries. Teams redelivers a message after a slow or failed response; each reply is claimed in the database just before it is sent (migration `1301_teams_bot_reply_claims.sql`), so messages that get no reply write nothing, and the claim is given back only when nothing reached the person and Teams clearly refused the reply, so the redelivery can answer. Notice cards such as "Started" now carry a plain-text summary and card fallback text for clients that can't show cards.
- a531446: Opengeni's replies in Microsoft Teams render cleanly. A Markdown table becomes one list item per row, led by its first cell, with every other cell on its own nested line, instead of one line of cells joined by semicolons that ran together. Teams leaves no gap between paragraphs, so a heading or a bold heading line after a paragraph now gets a blank line before it and stays on its own line; the help and welcome text follow the same rules. Notices about a chat's session (Started, needs your input or approval, could not finish) and the refusal notices are now a card with an "Open in Opengeni" style button instead of a bare URL. In a channel thread the agent's answer after the Started card now gets its own message header with the AI label, instead of being grouped under the notice.
- 3b81d9b: A Microsoft 365 Global Administrator or Teams Administrator can now connect their organization to Opengeni for Teams themselves, without an operator allowlist entry, when `OPENGENI_TEAMS_BOT_SELF_SERVE_SETUP_ENABLED=true` (default off) and the tenant is admitted. People in an organization that hasn't connected Opengeni get a welcome in their 1:1 chat with a Connect your organization link, at most once per ten minutes and a few times a day. Setup needs their Opengeni sign-in, a Microsoft sign-in through the bot's Entra app whose tenant and user match the Teams message and whose roles include one of those administrator roles, and a shared workspace they administer. It never moves or replaces an existing connection. `POST /v1/workspaces/:workspaceId/integrations/teams/bot/microsoft-sign-in` starts the Microsoft sign-in, `PUT .../teams/bot` takes an optional `microsoft: { code, state }`, and `teamsApi` adds `startMicrosoftSignIn` and an optional second argument to `installBot`. Operator-approved installers keep working as before.
- d355388: The Teams setup page (`/teams/connect`) now shows the API's own reason when setup is refused, such as "Only a Microsoft 365 Global Administrator or Teams Administrator can connect your organization…", instead of generic permission or conflict text. Setup and account-link refusals carry `details.code: "teams_connection_refused"` and a `details.reason`. When the installer's Opengeni account is already linked to a different Teams account in the workspace, setup says so and offers **Unlink and connect**: setup runs again with `replaceOwnLink: true`, and the API removes only the installer's own link, and only once the administrator sign-in and binding checks pass. A conflicting account link from the plugins page now returns a 409 with its reason instead of a server error. `@opengeni/react/ui/api-error` adds `serverRefusalText` and `apiErrorDetailCode`, so a page can show the server's own sentence for refusal codes it knows. The SDK's `teamsApi().installBot` takes an optional third `{ replaceOwnLink }` argument.
- 0e96ed8: The Microsoft Teams app package now names its publisher as `Opengeni` with Opengeni's Microsoft partner ID by default, both configurable (`OPENGENI_TEAMS_DEVELOPER_NAME`, `OPENGENI_TEAMS_MPN_ID`, or `none` to leave the ID out). Its short and full descriptions name Microsoft Teams, say that replies are AI-generated and can be wrong, and state the one-time administrator setup, the Opengeni account requirement with the website as the way to sign up, and the main limitations. The bot declares Teams commands: `help`, `link`, `unlink` and three prompt starters in personal chats, and `help` in enabled group chats.
- de1210c: Installing the Microsoft Teams app for yourself sends one welcome (or one Connect your organization card) again. Teams may accept a message that carries a card with an empty response and no message id; the bot treated that as a failed send, answered the install with an error after the welcome had arrived, and Teams redelivered it to another API replica, which welcomed the person again. A message Teams accepts without an id now counts as delivered, and each chat's welcome is claimed once in the database across replicas and redeliveries (migration `1294_teams_bot_welcomes.sql`), replacing the per-process memory. An install no longer fails once its welcome may have arrived; Teams is asked to redeliver it only when Teams throttled or never received the send. The same fix stops card replies to messages (the account-link card, the unlink confirmation) from failing and being answered twice.
- b9523c1: Voice no longer makes up an answer while the agent is still working on a question. On WebSocket voice models (Eleven Realtime, AI Gateway, SuperGrok) the delegation tool call used to stay unanswered until the agent finished; Eleven Realtime stops waiting for a tool result after about 20 seconds and lets the model carry on with nothing to go on, so it stated invented facts, and it dropped the agent's later answer for that call. The call is now answered at once with a "running, you don't have the answer yet, say you're checking" output, and the agent's answer arrives as its own `<execution_result>` item with a response request. The realtime instructions now say that progress is the agent's working notes, not findings, and that while a delegation runs the voice must not answer the question itself from general knowledge, session history or progress.
- e21c926: Agents get each waiting rule once, which costs about 450 fewer o200k tokens on every model call of a session that has `wait_for_input`. The `wait_for_input` description now opens with when not to use it (only waiting for the person's answer: reply and end the turn) and is the one place that explains `reply`, the deadline that persists across a question asked during a wait, the timeout minimum, and what starts the next turn; it no longer names goals, child sessions, Steer, Codemode or session tools a session may not have. Its `reply` field no longer invites agents to omit it; the description says when it is needed. The system prompt keeps only when to end a turn on a wait, and its other waiting guidance still follows the features the session has. Idempotency keys that agents make up for `wait_for_input`, goal updates and progress, and session messages, pauses, resumes, Steers and human-input answers now accept any 8-4-4-4-12 hex UUID, as their `format: "uuid"` says, instead of refusing keys without RFC version and variant digits; Opengeni's own tools no longer show the model the regular expression that only repeats that format. Wake behaviour and the reply guard are unchanged.
- Updated dependencies [7f1f108]
- Updated dependencies [9bb1b56]
- Updated dependencies [c69598a]
- Updated dependencies [10ee575]
- Updated dependencies [7e92bda]
- Updated dependencies [ee15e95]
- Updated dependencies [71395d6]
- Updated dependencies [8d1edfc]
- Updated dependencies [88de211]
- Updated dependencies [5dabaa2]
- Updated dependencies [80ff42d]
- Updated dependencies [d8e2bbc]
- Updated dependencies [d8e2bbc]
- Updated dependencies [276001c]
- Updated dependencies [336970a]
- Updated dependencies [0e8b3b2]
- Updated dependencies [90b961f]
- Updated dependencies [f12070a]
- Updated dependencies [10b6eb6]
- Updated dependencies [56801f4]
- Updated dependencies [2a02889]
- Updated dependencies [f21e253]
- Updated dependencies [a505ce8]
- Updated dependencies [9b96f0e]
- Updated dependencies [1ee6ee2]
- Updated dependencies [9ca7447]
- Updated dependencies [dd544c7]
- Updated dependencies [a2abf51]
- Updated dependencies [06606ef]
- Updated dependencies [8b01834]
- Updated dependencies [d7252be]
- Updated dependencies [b271f6d]
- Updated dependencies [0921bad]
- Updated dependencies [b631728]
- Updated dependencies [2553094]
- Updated dependencies [217bd09]
- Updated dependencies [8a8864c]
- Updated dependencies [b05587f]
- Updated dependencies [3345899]
- Updated dependencies [b5d8da2]
- Updated dependencies [11550b6]
- Updated dependencies [f9f18f9]
- Updated dependencies [aa5b122]
- Updated dependencies [5853742]
- Updated dependencies [692d4d8]
- Updated dependencies [c016ff1]
- Updated dependencies [d96bc4d]
- Updated dependencies [f45c58f]
- Updated dependencies [ca69414]
- Updated dependencies [2a02889]
- Updated dependencies [9a7e698]
- Updated dependencies [9ea4868]
- Updated dependencies [bb33f35]
- Updated dependencies [a31cd5d]
- Updated dependencies [650e54a]
- Updated dependencies [432bccf]
- Updated dependencies [d48ab91]
- Updated dependencies [7ab60df]
- Updated dependencies [a0b081b]
- Updated dependencies [e10e748]
- Updated dependencies [1b8dc89]
- Updated dependencies [7d86f8b]
- Updated dependencies [3f64150]
- Updated dependencies [eb5e525]
- Updated dependencies [486e0bf]
- Updated dependencies [c663db0]
- Updated dependencies [c8c10a8]
- Updated dependencies [386586f]
- Updated dependencies [9420c9b]
- Updated dependencies [99e117e]
- Updated dependencies [ba482ea]
- Updated dependencies [6abf872]
- Updated dependencies [6e9af8a]
- Updated dependencies [33fa324]
- Updated dependencies [23e280b]
- Updated dependencies [b1b8f58]
- Updated dependencies [9c65c34]
- Updated dependencies [52302ae]
- Updated dependencies [5b15f1a]
- Updated dependencies [57748cf]
- Updated dependencies [54e9620]
- Updated dependencies [04d36ce]
- Updated dependencies [1a207de]
- Updated dependencies [3ef0bd4]
- Updated dependencies [84647c6]
- Updated dependencies [0b91aac]
- Updated dependencies [a531446]
- Updated dependencies [3b81d9b]
- Updated dependencies [de1210c]
- Updated dependencies [2495d3e]
- Updated dependencies [2cc86fe]
- Updated dependencies [547c03e]
- Updated dependencies [c8f15a3]
- Updated dependencies [e21c926]
- Updated dependencies [cf9358a]
- Updated dependencies [60a67e6]
- Updated dependencies [b1e049b]
- Updated dependencies [0a87551]
  - @opengeni/runtime@6.11.0
  - @opengeni/contracts@6.11.0
  - @opengeni/db@6.11.0
  - @opengeni/codemode@6.11.0
  - @opengeni/core@6.11.0
  - @opengeni/config@6.11.0
  - @opengeni/github@6.11.0
  - @opengeni/codex@6.11.0
  - @opengeni/artifact-tool@6.11.0
  - @opengeni/observability@6.11.0
  - @opengeni/capabilities@6.11.0
  - @opengeni/documents@6.11.0
  - @opengeni/tool-gateway@6.11.0
  - @opengeni/xai-subscription@6.11.0
  - @opengeni/events@6.11.0
  - @opengeni/interaction@6.11.0
  - @opengeni/storage@6.11.0
  - @opengeni/vaults@6.11.0
  - @opengeni/vaults-bitwarden@6.11.0
  - @opengeni/vaults-keeper@6.11.0
  - @opengeni/vaults-onepassword@6.11.0
  - @opengeni/vaults-protonpass@6.11.0
  - @opengeni/agent-proto@6.11.0
  - @opengeni/network@6.11.0

## 6.10.0

### Minor Changes

- c9e5547: Add opt-in owner-authorized automatic credit top-up settings, card setup and SDK methods, with durable Stripe PaymentIntent recovery and tax-inclusive UTC monthly caps. Deployment activation is off by default.

### Patch Changes

- 232e713: Subscription voice no longer refuses to start when the Codex realtime remote configuration advertises a protocol version other than V3. That version is the desktop client's preference, not a requirement of the call endpoint, so the call now uses the pinned V3 model and architecture (as the Codex CLI does). A refused realtime negotiation now writes one server log line with the provider status, the failing stage, identifier-shaped provider error fields, and the call parameters with their source; the client still gets only the safe message.
- 7b472d7: Subscription voice no longer fails when one connected Codex account has lost voice. A connection's recorded plan can still say it has voice after the plan was cancelled, and the provider then refuses the call (404, or 403 without the entitlement). The call now moves on to the next connected subscription, and the server logs each refused connection with the provider's status and reason. Every other failure still ends the call.
- 46499c0: Opening a computer with an attached-device placement whose ID is not an attached device now returns a 404 that points to the connected-machine placement, instead of an unclassified 500. The computer route now handles the "attached browser not found" error the way the browser route already did.
- b5a7db4: Insights usage no longer fails for every request after a chat's usage rows are deleted out of order. Deleting model call facts whose hourly rollup row was already gone used to store their amounts as a negative rollup row, which made every Insights usage read covering that hour return 500. A delete now subtracts only amounts the group holds; otherwise the group is rebuilt from its facts at commit. Migration 1252 rebuilds every hour that already holds a negative rollup row.

  An unexpected API 500 now logs its cause's message (scrubbed of credentials and bounded to 1 KiB) as `causeMessage` in the server log, so the log says why it failed. Responses are unchanged.

- e0e16fe: Slack agent instructions and the `slack_agent_*` tool descriptions are shorter, with the same rules. Text the server already enforces or reports is gone, and a long agent list describes the first 20 agents and names the rest.
- 36bb7d6: Continue with Google or GitHub signs in or creates the account from either the Sign in or Sign up tab, and from the add-account window without a Create a new account switch. Each click runs the Turnstile signup challenge in the background and shows it inline only when Cloudflare asks for interaction. A social start whose challenge token can't be verified no longer fails: an existing user signs in, and creating a new user still requires a verified challenge.
- f45ab2f: Subscription accounts (Claude, ChatGPT and SuperGrok) now read the same everywhere they are listed. The "Use for next turn" account menu is wider and shows each account's full name and email, the plan once when every account shares it (or on each row when they differ), which account runs the next turn, and every usage window the provider reports with its short label ("5h", "Week", "Fable week", "Credits", "Extra usage"), the share left and when it resets. Nothing is assumed: a Claude Ultra or ChatGPT Pro account without a 5-hour limit shows none. Plans use the provider's current names ("Claude Max", "Claude Ultra", "ChatGPT Plus", "SuperGrok Heavy"), and a Claude Max account whose tier isn't known yet reads "Max or Ultra".

  Claude usage also follows the October 2026 plan changes: the usage endpoint's explicit `null` for a limit the plan doesn't have (a verified Ultra plan has no five-hour limit) no longer stops an early weekly reset from ending a refusal, while an omitted or `null` window still never clears a limit that refused; the separate weekly Fable limit (`seven_day_fable`) is read and cools only Fable models; and a renewed sign-in reads the plan and Max tier from the Claude profile.

- 9cf9b58: Refuse connected subscriptions for API-origin work, including scheduled and
  goal continuations, transcription and realtime voice, and skip them when choosing API defaults. Keep app
  subscription use fee-free and own-key billing configuration-driven. Clarify
  paid-plan and API pricing in the billing page, docs and bundled help.
- d717b72: `PUT /sessions/:id/tool-policy` accepts an optional `firstPartyMcpPermissions`, so an existing session can gain a newly granted tool and the first-party permissions it needs in one versioned update. The caller must hold every permission it grants, a child stays within its parent, an agent attempt may only narrow, and a session with an open goal keeps `goals:manage`.
- Updated dependencies [2caf31f]
- Updated dependencies [c9e5547]
- Updated dependencies [9f0b440]
- Updated dependencies [1fd358c]
- Updated dependencies [232e713]
- Updated dependencies [2a27f11]
- Updated dependencies [f96cab4]
- Updated dependencies [25a0452]
- Updated dependencies [681bbac]
- Updated dependencies [b032ab0]
- Updated dependencies [2e02796]
- Updated dependencies [b5a7db4]
- Updated dependencies [168d812]
- Updated dependencies [a143aaf]
- Updated dependencies [fb37d99]
- Updated dependencies [4fc9529]
- Updated dependencies [f619179]
- Updated dependencies [7fb4b0d]
- Updated dependencies [b5201d5]
- Updated dependencies [b089060]
- Updated dependencies [8acae3d]
- Updated dependencies [783d955]
- Updated dependencies [c672cf7]
- Updated dependencies [6674146]
- Updated dependencies [116acad]
- Updated dependencies [e551a50]
- Updated dependencies [3b162f4]
- Updated dependencies [f45ab2f]
- Updated dependencies [9cf9b58]
- Updated dependencies [f0d27b2]
- Updated dependencies [d717b72]
- Updated dependencies [3cb57d8]
- Updated dependencies [2c39231]
  - @opengeni/db@6.10.0
  - @opengeni/contracts@6.10.0
  - @opengeni/config@6.10.0
  - @opengeni/runtime@6.10.0
  - @opengeni/codex@6.10.0
  - @opengeni/observability@6.10.0
  - @opengeni/capabilities@6.10.0
  - @opengeni/core@6.10.0
  - @opengeni/codemode@6.10.0
  - @opengeni/network@6.10.0
  - @opengeni/documents@6.10.0
  - @opengeni/artifact-tool@6.10.0
  - @opengeni/tool-gateway@6.10.0
  - @opengeni/events@6.10.0
  - @opengeni/github@6.10.0
  - @opengeni/interaction@6.10.0
  - @opengeni/storage@6.10.0
  - @opengeni/vaults@6.10.0
  - @opengeni/vaults-bitwarden@6.10.0
  - @opengeni/vaults-keeper@6.10.0
  - @opengeni/vaults-onepassword@6.10.0
  - @opengeni/vaults-protonpass@6.10.0
  - @opengeni/xai-subscription@6.10.0
  - @opengeni/agent-proto@6.10.0

## 6.9.0

### Minor Changes

- 8572155: The desktop app can remind you about a minute before a calendar meeting with a Google Meet, Zoom, Teams or Webex link: a card in the corner says "<title> · Starts in 1 min" with Join and start recording, which opens the meeting and records it, named after the calendar event. While another meeting is being recorded it offers Join and record this one. Only the active account reminds, each meeting once, and Settings → Computer use → Voice has a switch for it, with a link to connect a calendar when none is.

  New `GET /v1/workspaces/:workspaceId/upcoming-meetings` lists the caller's own meetings about to start with their join links (`listUpcomingMeetings` in the SDK). Creating a recording accepts `calendarEvent` (`{ provider, id }`), which names it after that event and is kept in `metadata.calendarEvent`. `createMeetingDetection` takes a `calendar` option and has `accountChanged()`, `refreshCalendar()` and `shutdown()`.

### Patch Changes

- Updated dependencies [ff8b164]
- Updated dependencies [f1c6437]
- Updated dependencies [8572155]
- Updated dependencies [54bf495]
  - @opengeni/db@6.9.0
  - @opengeni/runtime@6.9.0
  - @opengeni/contracts@6.9.0
  - @opengeni/core@6.9.0
  - @opengeni/documents@6.9.0
  - @opengeni/events@6.9.0
  - @opengeni/codemode@6.9.0
  - @opengeni/artifact-tool@6.9.0
  - @opengeni/capabilities@6.9.0
  - @opengeni/codex@6.9.0
  - @opengeni/config@6.9.0
  - @opengeni/github@6.9.0
  - @opengeni/interaction@6.9.0
  - @opengeni/observability@6.9.0
  - @opengeni/storage@6.9.0
  - @opengeni/tool-gateway@6.9.0
  - @opengeni/vaults@6.9.0
  - @opengeni/vaults-bitwarden@6.9.0
  - @opengeni/vaults-keeper@6.9.0
  - @opengeni/vaults-onepassword@6.9.0
  - @opengeni/vaults-protonpass@6.9.0
  - @opengeni/agent-proto@6.9.0
  - @opengeni/network@6.9.0
  - @opengeni/xai-subscription@6.9.0

## 6.8.0

### Patch Changes

- 58b04d1: Known-value secret masking no longer rewrites unrelated text. A saved value that is weak (one or two dictionary words, a word with a few digits, a camelCase or snake_case name, a host or an email) is replaced only where it is the credential: alone on its line, as a URL's password, as a whole token that a credential name leads into (`password=…`, `"token": "…"`, `--password …`), after a password option of a program that takes one (`mysql -p…`, `docker login -p …`, `redis-cli -a …`, `ldapsearch -w …`, `curl -u user:…`), in a `.pgpass` line, an XML password element or `IDENTIFIED BY '…'`, printed into a command that reads a password, or as the value under a key that names a credential. File names, paths, imports, identifiers, hosts and URL segments that merely contain the word stay as written. Distinctive values (tokens, keys, random passwords, including random letters, which a letter pair and triple test tells apart from words) are masked everywhere and in every form, as before, and browser typed values and the history scrub still search weak values anywhere. New shape detectors catch Google OAuth client secrets, Hugging Face, SendGrid, Shopify, PyPI, Databricks, DigitalOcean, Linear, Doppler and Atlassian tokens, AWS secret access keys next to their name, and Bearer, token and Basic authorization values. Run-credential and MCP header names still match a credential word anywhere (`PRIVATEKEYPEM`, `AUTHHEADER`), but ordinary words that contain one are set aside, so `GIT_AUTHOR_NAME` and `SESSION_NAME` are no longer treated as secrets. `secret_save` saves a new plain field whose value looks like a secret as concealed and reports it in `fieldNotes`; an explicit `text` kind, and a standard text field such as a login's username, is kept with a note. The item editor offers "Make concealed" under a text field whose value looks secret. `secretValueStrength`, `plainFieldSecretHint`, `credentialNameSaysSecret` and `credentialNameMayHoldSecret` are exported from `@opengeni/contracts`, and the worker counts occurrences in `opengeni_secret_mask_matches_total` (metadata only).
- b0e03f8: Update Better Auth to 1.7.16, its security release.
- Updated dependencies [58b04d1]
- Updated dependencies [b0e03f8]
- Updated dependencies [fbb70bc]
- Updated dependencies [15606f6]
- Updated dependencies [3cd5677]
- Updated dependencies [feaecf8]
  - @opengeni/contracts@6.8.0
  - @opengeni/core@6.8.0
  - @opengeni/db@6.8.0
  - @opengeni/runtime@6.8.0
  - @opengeni/codex@6.8.0
  - @opengeni/artifact-tool@6.8.0
  - @opengeni/capabilities@6.8.0
  - @opengeni/codemode@6.8.0
  - @opengeni/config@6.8.0
  - @opengeni/documents@6.8.0
  - @opengeni/events@6.8.0
  - @opengeni/github@6.8.0
  - @opengeni/interaction@6.8.0
  - @opengeni/observability@6.8.0
  - @opengeni/storage@6.8.0
  - @opengeni/tool-gateway@6.8.0
  - @opengeni/vaults@6.8.0
  - @opengeni/vaults-bitwarden@6.8.0
  - @opengeni/vaults-keeper@6.8.0
  - @opengeni/vaults-onepassword@6.8.0
  - @opengeni/vaults-protonpass@6.8.0
  - @opengeni/agent-proto@6.8.0
  - @opengeni/network@6.8.0
  - @opengeni/xai-subscription@6.8.0

## 6.7.0

### Patch Changes

- c08233e: Background commands that finish while the agent is working now report themselves. Their exit status and the start and end of their output follow the agent's next plain-text tool result (including `apply_patch` edits), and are recorded as read exactly like a terminal `command_read`, so the same result is never delivered again. The agent no longer spends a `command_read` only to learn that a command finished. The `background_command_result` input that wakes a waiting session, or reaches its next turn, now carries the same bounded output, so that turn needs no extra read either. Earlier history never changes, JSON and image tool results are left as they were, and results not delivered during a turn still arrive as ordinary input. The timeline keeps showing each tool's own output. Results only use the room a tool's own output leaves in the model's tool-output budget, and are masked for known secret values. `OPENGENI_EXPERIMENT_CUT_POLLING=false` turns the in-turn delivery off, along with the prompt sentence that tells the agent not to poll.
- 57237db: Your GitHub keeps working past its token's 8-hour lifetime. Opengeni now asks GitHub for a JSON reply when it renews the token. Without that, GitHub answered form-encoded and every renewal failed silently. The connection still showed as connected, while Git and the `github_personal__*` tools failed with "authorization is no longer current" or "credential is unavailable".

  When GitHub refuses a renewal, which it reports as a successful response carrying an error, the connection is now marked as needing a reconnect instead of staying "connected". Temporary GitHub errors, such as `slow_down` or a server error, leave the connection connected and Git and the tools say GitHub is temporarily unavailable. The GitHub settings page shows "needs to reconnect" with a Reconnect button. A Reconnect toast stays until the person acts on it or closes it, and appears once per stale connection. Git and the GitHub tools say the person must reconnect. A repository list that couldn't load no longer reads "0 repos", and a background read that needs nothing from the person no longer shows a toast.

  Disconnecting Your GitHub always works for its owner. If the connection changed while the dialog was open, for example after a reconnect, Opengeni reads it again and disconnects the current one instead of asking the person to refresh.

- Updated dependencies [c08233e]
- Updated dependencies [e764a94]
- Updated dependencies [6659742]
- Updated dependencies [6659742]
- Updated dependencies [a064a2a]
- Updated dependencies [b0736b7]
- Updated dependencies [57237db]
- Updated dependencies [cf35731]
- Updated dependencies [af08d2a]
- Updated dependencies [d7a740f]
- Updated dependencies [4a7da4c]
  - @opengeni/runtime@6.7.0
  - @opengeni/db@6.7.0
  - @opengeni/contracts@6.7.0
  - @opengeni/core@6.7.0
  - @opengeni/documents@6.7.0
  - @opengeni/events@6.7.0
  - @opengeni/artifact-tool@6.7.0
  - @opengeni/capabilities@6.7.0
  - @opengeni/codemode@6.7.0
  - @opengeni/codex@6.7.0
  - @opengeni/config@6.7.0
  - @opengeni/github@6.7.0
  - @opengeni/interaction@6.7.0
  - @opengeni/observability@6.7.0
  - @opengeni/storage@6.7.0
  - @opengeni/tool-gateway@6.7.0
  - @opengeni/vaults@6.7.0
  - @opengeni/vaults-bitwarden@6.7.0
  - @opengeni/vaults-keeper@6.7.0
  - @opengeni/vaults-onepassword@6.7.0
  - @opengeni/vaults-protonpass@6.7.0
  - @opengeni/agent-proto@6.7.0
  - @opengeni/network@6.7.0
  - @opengeni/xai-subscription@6.7.0

## 6.6.0

### Patch Changes

- fb49abf: Connecting a built-in integration such as SharePoint, Outlook or OneDrive now finishes as soon as the person signs in: the provider's callback saves the account and adds every reviewed tool in one step, so nobody waits on "Finishing setup…" and closing the dialog, reloading or quitting the desktop app during the hand-back can no longer leave the account connected without tools. The Connect dialog closes itself and the Capabilities page says "SharePoint connected". The callback reads the reviewed tools before its short commit and finishes only what the person who started the setup could have installed themselves, with the same permission and member policy checks.

  If the callback cannot read the reviewed tools in time, the server keeps trying in the background. A setup still left with a saved account and no tools finishes the next time the person opens Capabilities or an in-chat setup card for it is shown, through the new `POST /v1/workspaces/:workspaceId/connect/attempts/finish` (`connectTransport().finishUnfinished`, `finishUnfinishedConnectSetups`); in chat, its tools then join that chat and the agent continues. This covers setups from before this release too, for 7 days after they started and even once their attempt has expired (it then moves from `expired` to `complete`; the transition report carries the previous state). Finishing applies the same rollout, permission and member policy checks as installing by hand, finishes one setup per account at a time, and never finishes a setup that a later setup of the same account replaced, so tools the person removed stay removed. Neither Capabilities nor the chat card waits for it. Closing the Connect dialog after signing in also lets the remaining setup carry on in the background (`continueConnectSetup`); `NativeConnectSetup`'s `onComplete` can therefore fire after `onClose`.

- 80eb21d: Forking a chat at an agent reply that was sent through `wait_for_input`'s `reply` now works: the fork ends at that wait call and its result. Such replies were refused as "from before the conversation was compacted"; the remaining refusal for a message with no matching history point now says so plainly.
- 09bc485: An agent can now finish a goal and answer in one step: `goal_complete` takes an optional `reply`, and once the completion succeeds that reply ends the turn as its final answer, shown exactly as written. A session created through the API with `unattended: true` and a first message now gets a goal to complete that message unless the request names a goal. Like any goal, it makes the run continue when the agent stops without completing or pausing it, within the deployment's continuation and budget limits, so such runs can take more turns than before; pass `goal: null` to create one without a goal, as before. A keyed retry of such an unattended create now returns the original session instead of a conflict. A task that seems infeasible, missing data or a result the agent cannot verify is no longer by itself a reason to pause a goal: the agent tries the plausible alternatives first and, if it still pauses, names them in the rationale. The goal tools' and `wait_for_input`'s descriptions are shorter.
- e78f4e5: Slack threads no longer get a pile of identical "Opengeni stopped this task." messages when a chat is archived or cancelled. The notice now posts at most once, only when Opengeni itself stopped the running task, and never when a person stopped it from the app, the API or Slack.
- Updated dependencies [01b3fcd]
- Updated dependencies [3d82830]
- Updated dependencies [fb49abf]
- Updated dependencies [074f212]
- Updated dependencies [2c76a2a]
- Updated dependencies [80eb21d]
- Updated dependencies [58a7f9f]
- Updated dependencies [09bc485]
- Updated dependencies [2e72a00]
- Updated dependencies [029497c]
- Updated dependencies [538a433]
- Updated dependencies [4930632]
- Updated dependencies [3cb05f9]
- Updated dependencies [5a26902]
- Updated dependencies [c0ba1cc]
  - @opengeni/runtime@6.6.0
  - @opengeni/config@6.6.0
  - @opengeni/db@6.6.0
  - @opengeni/contracts@6.6.0
  - @opengeni/core@6.6.0
  - @opengeni/documents@6.6.0
  - @opengeni/github@6.6.0
  - @opengeni/storage@6.6.0
  - @opengeni/events@6.6.0
  - @opengeni/codemode@6.6.0
  - @opengeni/artifact-tool@6.6.0
  - @opengeni/capabilities@6.6.0
  - @opengeni/codex@6.6.0
  - @opengeni/interaction@6.6.0
  - @opengeni/observability@6.6.0
  - @opengeni/tool-gateway@6.6.0
  - @opengeni/vaults@6.6.0
  - @opengeni/vaults-bitwarden@6.6.0
  - @opengeni/vaults-keeper@6.6.0
  - @opengeni/vaults-onepassword@6.6.0
  - @opengeni/vaults-protonpass@6.6.0
  - @opengeni/agent-proto@6.6.0
  - @opengeni/network@6.6.0
  - @opengeni/xai-subscription@6.6.0

## 6.5.1

### Minor Changes

- 3f9ef93: The agent knows both GitHub identities, and the GitHub sheet names them. `github_connect_link` adds a `personal` field for the person's own account ("Your GitHub"): `{ enabled, connected, status, login, repositoryCount, connectUrl, manageUrl }`, with links only for `connections:write` and no token; the App fields are unchanged. `capability_catalog_search` offers a new `api:github-personal` capability ("Your GitHub") when personal OAuth is enabled, and `capability_authorization_request` posts its in-chat card (connect, then choose repos). Agent guidance maps "connect my GitHub" or "do it as me" to Your GitHub and "install the GitHub app" to the Opengeni app. The repositories prompt lists each mounted GitHub repository's identity (as the person, with their login, or as the Opengeni app) and says that `gh` and raw API calls do not act as the person. The GitHub sheet shows two sections, "Your GitHub" and "Opengeni app", each with one action; the header's "Connect another account" is gone, and the repository chooser opens right after connecting. New exports: `PERSONAL_GITHUB_CAPABILITY_ID`, `PERSONAL_GITHUB_SETUP_QUERY_VALUE` and `personalGitHubSetupPath` in `@opengeni/contracts/personal-github`; `AgentPromptRepositoryIdentity`, `repositoryIdentitiesFor` and the `personalGitHubLogin` build option in `@opengeni/runtime`; and `IntegrationSection` with `IntegrationViewModel.sections` in `@opengeni/react`.
- 7a9c492: Organization Knowledge works in the workspaces its organization picks (every shared workspace or listed ones, plus a switch for members' Personal workspaces), and new personal Knowledge works where it was added, in its owner's Personal workspace and where the owner turns it on. Existing entries keep working everywhere. Adds `getKnowledgeEntryReach` and `updateKnowledgeEntryReach`.
- e4484f1: A member of a shared workspace (`connections:write`) now removes only the plugins, API integration accounts and integration sources they added themselves. Anything an admin, another person or no recorded installer added (every row from before members could add integrations included) is removed only by integration admins (`capabilities:manage`), who still remove anything; a member's other removal is refused with the usual `capabilities:manage` 403, decided inside the removal transaction. The installer is the existing `capability_plugin_installations.installed_by_subject_id` (an update hands it to whoever updated) and `integration_facet_bindings.created_by_subject_id` (adding a removed account or source back hands it to whoever adds it), so there is no migration. `GET …/plugins`, `GET …/integrations` and `GET …/integrations/:capabilityId/instances/:instanceKey/facets` now return `canRemove` for the caller on each plugin, account and configured source (always `false` on an API integration the organization serves here, which its settings manage), and the web app offers Remove from it, including on the plugin page for a member's own plugin when the organization keeps adding plugins for admins. New exports: `canRemoveIntegration` (core) and the `memberRemoval` option on `uninstallPluginPackage`, `uninstallApiIntegration` and `removeIntegrationFacet` (db).
- 7f3d037: A member of a shared workspace (`connections:write`) now removes the custom MCP servers they added themselves, with the new `DELETE /v1/workspaces/:workspaceId/capabilities/:capabilityId/installation` (SDK `removeCapabilityInstallation`). It removes the server's installation from the workspace; its catalog entry, connected accounts and any admin tool rules stay, and whoever adds it back becomes its installer. A server an admin or another person turned on, one with no recorded installer (every server from before this change) and one an admin turned off are removed only by integration admins (`capabilities:manage`), who remove any custom server; a member's other removal is refused with the usual `capabilities:manage` 403, decided on the locked row inside the removal transaction. The installer is recorded in the new `capability_installations.installed_by_subject_id` column (migration 1228, nullable, existing rows left empty). `GET …/capabilities` now returns `canRemove` for the caller on each catalog item, and the web app's connector page offers members "Remove from this workspace" from it; admins keep "Turn off for this workspace". Servers a plugin brings are removed with their plugin, a server the organization serves here is turned off here instead (`canRemove: false`, even once turned off), and servers configured in settings are not removable.
- f4f82c0: **My things** lists every one of a person's own logins, model subscriptions and machines in the organization in one place, grouped by kind, each with where it works. Opening one shows the same **Where it works** switches its own page has. It opens from the account menu and from Settings under Your account. Before, a person had to visit each connector, plan and machine to see which workspaces it worked in.

  `GET /v1/workspaces/:workspaceId/own-resources` returns the caller's own logins, then plans, then machines, each with its account or name, provider, reported plan and the same workspace list the reach endpoint returns. Only the caller's own things appear, and only kinds they may list. The SDK adds `listOwnResources`, and `@opengeni/react` adds `MyThings`; `useOwnResourceReach` accepts `initialWorkspaces` so a list can seed each row without reading it again.

- 317fb4d: A chat has one kind of archive. Archive now archives the chat for everyone, the same long-term storage the idle-session archive uses, instead of hiding it from one person's list. It needs session control. The chat leaves every list at once and the notice offers Undo for ten seconds; after that the chat's goals pause, its running work stops, its one-time automations are removed, and it is stored read-only for good. An archived chat stays readable, searchable and linkable, is listed on the Archived page (formerly Read-only chats, whose old path redirects), and offers "Continue in a new chat". Archive is refused with a plain reason while keep-live, a repeating automation or a site sign-in keeps the chat live.

  "Hide for me", Restore and the pause confirmation are gone. `PUT …/sessions/:id/archive` accepts `{ archived: true }`, and `{ archived: false }` only within the Undo window (409 `session_archive_final` after it); `mode`, `confirmPause`, `expectedVersion` and `clientEventId` are accepted and ignored. Refusals are 409 `session_archive_blocked` with `blockers`. `SessionList`'s Archive button (`archive` prop) does the same and shows its own Undo line. Chats people had hidden with the old personal archive are archived for real by the migration, unless something keeps them live; those come back to the list.

- 033cd63: Organization admins, like the owner, now manage the organization's webhooks and credential provider, and see and revoke everyone's personal API keys and connected agents in their organization, except the owner's: only an owner revokes an owner's keys or disconnects an owner's agents. Listed personal keys carry `canRevoke` and listed connected agents `canDisconnect`, and the Developer and Connected agents pages offer Revoke and Disconnect exactly where they apply. The rule is the organization's owner or an admin signed in as themselves (or a verified agent acting as them with `account:admin` in its access); being an admin of one organization grants nothing in another. Organization settings show the Developer page and its integrations to admins exactly when the server allows them.

  Organization admins also manage the organization's API keys and service accounts at member level: they see all of them, and create, change or revoke only keys that can't manage people, keys or billing and aren't held by an admin service account, and change or delete only member service accounts. Only the owner makes a service account an admin or manages owner-level keys. The Create API key page offers admins Read only and Custom (without administration permissions) and only member service accounts, and hides Revoke and editing where the server would refuse. `@opengeni/db` exports `effectiveKeyPermissions`.

  The Shared overview, the Available here lists and the vault forms now say that organization owners and admins manage what the organization shares.

- 05ce0d6: Organization admins, like the owner, now manage the organization's vaults, organization-owned 1Password and other vault-provider connections, organization machines (approving, removing, command policy, screen control and agent updates) and organization Sandbox Environments. The rule is the organization's owner or an admin signed in as themselves, or a credential that holds `account:admin`; being an admin of one organization grants nothing in another. The Secrets, Sandbox Environments, device approval and machine pages show these controls exactly when the server allows them; device approval offers organization scope only to someone who also manages enrollments in that workspace.
- b18bd6c: Organizations can add an API integration once and choose where it works, the same way as an organization connector. An organization owner or admin checks an OpenAPI or GraphQL address, picks how turns sign in to it (each person with their own key or token, one organization key, or none) and which workspaces it reaches. The reviewed definition is stored with it, so every workspace it reaches runs exactly what the admin checked, and a change at the source needs a new check. In those workspaces it works like the workspace's own API integration and is listed under Custom APIs as **From your organization**. A workspace's own setup of the same API wins. A workspace manager turns it off there and back on, and a member adds their own key or token where it asks for one. New: `POST /v1/organizations/:organizationId/connectors/api-integrations/preview` (the SDK's `previewOrganizationApiIntegration`), `apiIntegration` and `apiKey` on `POST /v1/organizations/:organizationId/connectors`, `apiKey` on its `PATCH`, `kind` and `apiIntegration` on each organization connector, and `PUT /v1/workspaces/:workspaceId/integrations/:capabilityId/organization` (the SDK's `setOrganizationApiIntegrationHere`) to turn one off or on in a workspace. `ApiIntegrationInstallationSummary.organizationConnector` says when an installation comes from the organization. Migrations `1199_organization_api_integrations.sql` and `1200_validate_organization_connector_kind.sql` add `organization_connectors.kind` and validate its check.
- 83ccc2b: Organization machines and sandbox environments work in the workspaces the organization's owner or an admin picks: every shared workspace or chosen ones, plus a switch for members' Personal workspaces, with the same "Available in" picker as the organization's model keys and connectors. The workspace a machine was connected from, or a sandbox environment was made in, always has it, and existing ones keep working everywhere they did. New `PUT .../machines/:enrollmentId/reach` and `PUT .../rigs/:rigId/reach` routes, `updateMachineReach` and `updateRigReach` in the SDK, and `reach` on organization machines and sandbox environments.

  Fixes organization sandbox environments failing in chats outside the workspace they were made in ("query returned no rows" when a turn started).

  A sandbox environment's page offers changes to an organization sandbox environment only to the organization's owner or an admin, as the API requires. Before, members who manage sandbox environments saw actions there that were then refused.

- 0f7f559: A person's own (Only me) logins work for their messages where they turned them on. In their Personal workspace every own login works; in a shared workspace a login works once its owner turns it on there. A login starts on in the workspace it was added from, and connecting or reconnecting the same account from another shared workspace turns it on there too. Logins that existed before start on in every shared workspace their owner belongs to, so nothing that worked stops working.

  When a chat asks for a connector whose login the person added in another workspace, the Connect card offers it with one click ("Use it here") instead of a new sign-in. Each own login on a connector's Capabilities page has a "Use for my messages here" switch. In a chat shared with the workspace, the owner sees a one-line note that their logins work for their messages there and that people in the workspace see what the agent does with them, with "Stop using it here"; it never blocks a turn.

  Being turned on is a standing personal-resource grant: user-resource kind `connection` with action `connection.use`, issued with mode `always` and context `workspace_shared` and revoked like any other grant; other modes are refused for logins. `ConnectionMetadata` gains `turnedOnHere` and `turnedOnHereGrantId` on a person's own accounts. Logins that are off in a workspace are not attached to turns there. Personal GitHub keeps its own per-chat repository choice.

- 0f7f559: A turn uses its person's own Codex, Claude or SuperGrok subscription first, where they turned it on. In their Personal workspace it is always on; in any other workspace each person turns their own account on for the messages they send there, in shared and Only me chats alike, and it then pays before the organization's accounts. Other people's turns never use it, and turns without a signed-in person (scheduled and service turns) don't either. An account added from a shared workspace starts turned on there, and each account's page has a "Use for my messages in …" switch per workspace.

  Being turned on is a standing personal-resource grant: user-resource kind `subscription_connection` with action `subscription_connection.use`, issued with mode `always` and context `workspace_shared` in that workspace and revoked like any other grant. Acceptance freezes the account into the turn as consent restricted to that session and connection, and in shared chats the database refuses an automatic binding to a personal account without it. `issueUserResourceGrant` moves to the base and browser clients, beside `listUserResourceAuthorities` and `revokeUserResourceGrant`.

  The per-person personal-fallback opt-in and the organization's "personal fallback allowed" setting are retired: both are still stored and returned, but no longer change which account pays, and the settings page no longer shows them. Existing opt-ins are not converted, because that would widen where an account is used.

- dd7759c: A person's own logins, model subscriptions and machines each show **Where it works**: every workspace the person belongs to in the organization, with a switch for each. It replaces the single "Use for my messages here" switch, so a person can see and change every workspace from one place instead of visiting each. Logins and subscriptions always work in the Personal workspace; a machine can be turned off there too. The machine page shows the list under "Who can use it?".

  `GET /v1/workspaces/:workspaceId/own-resources/reach?resourceKind=&resourceId=` lists the workspaces, Personal first, each with `on`, `alwaysOn` and `canChange`; `PUT` on the same path with `{ resourceKind, resourceId, on }` turns it on or off in that workspace through the existing standing personal-resource grants. `resourceKind` is `connection`, `subscription_connection` or `connected_machine`. Anything that isn't the caller's own answers 404; turning a login or subscription off in the Personal workspace answers 422. The SDK adds `getOwnResourceReach` and `setOwnResourceReach`, and `@opengeni/react` adds `OwnWhereItWorksSection`, `OwnWhereItWorksCard` and `useOwnResourceReach`, plus a `whereItWorks` slot on `MachineDetail`.

- 4682263: Organization settings › Shared says where each organization machine, sandbox environment, Skill and Knowledge works, instead of saying they work in every workspace. Since an organization picks where each works, organization owners and admins now see every organization machine and sandbox environment wherever it works, including ones that don't work in the workspace the page is opened from, each with where it works and a workspace to open it in. The Skills row says how many of the organization's Skills don't work here. Organization owners and admins manage them, and the page now says admins too. Available here and Shared call rigs "Sandbox environment", as the rest of the app does.

  New: `GET /v1/workspaces/:workspaceId/organization-machines` (`enrollments:read`) and `GET /v1/workspaces/:workspaceId/organization-rigs` (`rigs:use`) list every organization machine or sandbox environment wherever it works, for an organization owner or admin, with its reach, and `complete: false` while the server can list only the ones that work in the requested workspace; the SDK's `listOrganizationMachines` and `listOrganizationRigs`. Migration 1224 creates their routine with the runtime grant withheld for one release.

- 0f7f559: A workspace's own Codex, SuperGrok or Claude subscription can now serve other shared workspaces and stays that workspace's. Its workspace's admins can add workspaces they also administer and remove any, from the account's "Where it can be used" page; an admin of a workspace it serves sees it as "Shared by" its workspace and can remove it there (new `DELETE /v1/workspaces/:scopeId/model-connections/:kind/:connectionId/access`). Organization admins can choose any shared workspaces for it and it keeps its owner; choosing every shared workspace, Personal workspaces or people now needs an explicit `moveToOrganization: true`, which the organization page confirms as "Move and save". Account summaries gain `ownerWorkspaceId`.

### Patch Changes

- f1998df: Background-command reads take fewer calls and fewer tokens. `command_read` now waits for a running command to finish (30 seconds by default; pass `waitSeconds: 0` to read at once), and both `command_read` and `command_wait` return when the command finishes or the wait ends, not on each new line of output. `command_wait` can wait on up to eight commands at once with `commandIds` and `waitFor: "all"` or `"any"`. A read without a cursor whose output is larger than the byte budget now returns its start and its end, with the approximate size of the omitted middle and a cursor to read it, instead of only the first page; a read with a cursor pages on from there, so `nextCursor` still pages through every byte, and the new `endCursor` reads only newer output. The model sees these results as plain text (state, exit code and output); Codemode and other programmatic callers keep the structured result.
- a8273ce: The in-chat GitHub card lets a chat use repositories from any number of GitHub App installations, as the composer picker already does; it no longer says "This chat already uses another account's repositories. Start a new chat". `github_connect_link` also returns `settingsUrl`, a console link to the workspace's GitHub settings, so the agent can point a person to **Install on another account** when its own grant cannot mint the install link.
- 02e68d1: Signed-out guests of a public Site can now open the Site's shared files. Before, every guest file request was refused, so a public Site that kept its images or video in Site files showed without them to signed-out visitors. Guests now list and open files with scope `shared` only: private files stay hidden (opening one returns not found), and uploading, deleting and the quota check stay refused for guests. Existing per-visitor and per-address limits still apply. Signed-in viewers still see shared files plus their own, and managers see every file. The Site runtime API docs, the Sites skill and the `site_files_upload` tool description now say the same.
- d4c65fa: Organization admins, like the owner, see everyone's connected agents and can disconnect any of them, as the docs already said. Only the person who connected an agent changes what it can do.
- da9b7e5: Members of an organization can now see who else is in it, by name. `GET /v1/organizations/:organizationId/member-names` (SDK `listOrganizationMemberNames`) returns `{ available, members }`, where each member has only a membership `id`, a display `name` (or `null`) and `you`. Any active owner, admin or member acting as themselves can call it; outsiders, suspended and offboarded people get `403`. Product users (`external_user:`), services and keys are never listed, and emails, roles, status, invitations, workspace access and usage stay with the owner and admin directory (`/members`), which is unchanged. In the console, a member's People settings page now lists everyone by name with a search. Migration 1211 creates the `list_organization_member_names_v1` database function without granting it to the runtime yet, as the two-release rule requires; until a later migration grants it, the route answers `available: false` and the People page says only owners and admins can see who is in the organization.
- a345675: When GitHub refuses a person's saved personal GitHub grant, the personal repository endpoints (`/v1/workspaces/{id}/connections/{connectionId}/github/repositories` and its branch and selection routes) now answer `409` with "Reconnect your GitHub account to keep working as you" instead of `401`. A `401` means the person's Opengeni session ended, so the app showed "Your session ended. Sign in again" while the person was still signed in; it now tells them to reconnect GitHub.
- 7b0f510: The verified owner of a Personal workspace, acting as themselves, can now change the model account settings their organization has not locked (rotation, fallback, switching models and a provider's source), as a shared workspace's admins can. Locked settings still win. The database admits the change only for the owner's own row with an owner declaration the API sets after verifying the owner, so colleagues, organization admins and delegated tokens are still refused in someone else's Personal workspace. The web app shows these controls in Personal exactly when the server allows them, and the organization's settings say that unlocked rules can also be changed in Personal workspaces.
- 1a236a5: The verified owner of a Personal workspace, acting as themselves, can now rename it and share a machine with the workspace (still only them) without `workspace:admin`, the same check as its other settings. Shared workspaces keep their rules: only a workspace admin shares a machine with everyone, and making a machine Only me for someone else still needs `workspace:admin`. The web app shows Rename and Share with workspace to the Personal owner exactly when the server allows them.
- 707c444: Creating a session now fails with a clear 422 when it asks for a sandbox backend the deployment does not serve. Previously any `sandboxBackend` value was accepted, so on a cloud deployment an agent's `session_create`, a REST/SDK create or a schedule could ask for `local` and get a box that ran as processes on the worker host. A deployment serves its configured default backend, `none`, `selfhosted` when Connected Machines are enabled, and any provider whose credentials are configured; `local` and `docker` only as the default. Forks of a session on an unserved backend are refused too. Schedules are checked when saved and again when a run is admitted, and `session_create` advertises only the served backends. A keyed retry of an already-created session still returns it. Shared children, Connected Machine targets and `new` boxes on a served backend are unchanged.
- 86e35f1: Plan checkout now takes a promo code. The Subscribe dialog has a Promo code field, and `createSubscriptionCheckout` accepts an optional `promotionCode`. A code works only when its Stripe coupon is restricted to that plan's product, so create plan coupons that way; an unrestricted credit coupon is refused instead of buying a plan worth more than it costs. A discount changes the price, not the plan's monthly credit.
- Updated dependencies [4e4f77e]
- Updated dependencies [e797d94]
- Updated dependencies [4b67778]
- Updated dependencies [7de2adf]
- Updated dependencies [89eabf0]
- Updated dependencies [b1f7c2c]
- Updated dependencies [f1998df]
- Updated dependencies [564efe9]
- Updated dependencies [ab9d32d]
- Updated dependencies [6bdd4d0]
- Updated dependencies [89eabf0]
- Updated dependencies [3f9ef93]
- Updated dependencies [02e68d1]
- Updated dependencies [8a5a03a]
- Updated dependencies [ebfd447]
- Updated dependencies [7a9c492]
- Updated dependencies [468e8c3]
- Updated dependencies [d5ce7de]
- Updated dependencies [e4484f1]
- Updated dependencies [7f3d037]
- Updated dependencies [c649c2e]
- Updated dependencies [f4f82c0]
- Updated dependencies [317fb4d]
- Updated dependencies [033cd63]
- Updated dependencies [05ce0d6]
- Updated dependencies [b18bd6c]
- Updated dependencies [83ccc2b]
- Updated dependencies [da9b7e5]
- Updated dependencies [0f7f559]
- Updated dependencies [0f7f559]
- Updated dependencies [de8fc61]
- Updated dependencies [dd7759c]
- Updated dependencies [70c726c]
- Updated dependencies [a8d1310]
- Updated dependencies [7b0f510]
- Updated dependencies [1aa4b2d]
- Updated dependencies [c314c95]
- Updated dependencies [707c444]
- Updated dependencies [6099e32]
- Updated dependencies [27ac6cd]
- Updated dependencies [f866a11]
- Updated dependencies [a6f7072]
- Updated dependencies [4682263]
- Updated dependencies [52c8c3b]
- Updated dependencies [52c8c3b]
- Updated dependencies [52c8c3b]
- Updated dependencies [abb4af1]
- Updated dependencies [86e35f1]
- Updated dependencies [0f7f559]
  - @opengeni/db@6.5.0
  - @opengeni/core@6.5.0
  - @opengeni/capabilities@6.5.0
  - @opengeni/runtime@6.5.0
  - @opengeni/contracts@6.5.0
  - @opengeni/config@6.5.0
  - @opengeni/documents@6.5.0
  - @opengeni/events@6.5.0
  - @opengeni/artifact-tool@6.5.0
  - @opengeni/codemode@6.5.0
  - @opengeni/codex@6.5.0
  - @opengeni/github@6.5.0
  - @opengeni/interaction@6.5.0
  - @opengeni/observability@6.5.0
  - @opengeni/storage@6.5.0
  - @opengeni/tool-gateway@6.5.0
  - @opengeni/vaults@6.5.0
  - @opengeni/vaults-bitwarden@6.5.0
  - @opengeni/vaults-keeper@6.5.0
  - @opengeni/vaults-onepassword@6.5.0
  - @opengeni/vaults-protonpass@6.5.0
  - @opengeni/agent-proto@6.5.0
  - @opengeni/network@6.5.0
  - @opengeni/xai-subscription@6.5.0

## 6.4.0

### Minor Changes

- cc34e0d: Atlassian now connects through Atlassian's recommended v2 MCP endpoint, which covers Jira, Confluence, Jira Service Management, Bitbucket, Loom and Compass.

  - **Every tool listed.** The catalog uses `https://mcp.atlassian.com/v2/mcp?tools=all`, so each Atlassian tool keeps its own approval policy instead of going through shared discover and execute tools. That query string is the catalog's one reviewed exception to its no-query rule.
  - **Existing connections keep working.** The earlier v1 endpoint stays in the catalog as "Atlassian (v1)". A v1 token can't call v2, so connecting Atlassian again creates a separate v2 connection.
  - **Account identity.** v2 connections are identified by the Atlassian account id from `https://api.atlassian.com/me`, with the email and name as their label. The v1 identity check also accepts the shape v2's `atlassianUserInfo` returns, ready for Atlassian switching v1 connections to v2 tools on 1 March 2027.

- bc5c6d5: More connections now know which account they belong to, so you can connect several accounts of the same service and connecting the same one again reuses it.

  - **New identity checks.** Linear (its `get_user` "me" tool), Notion (the token's workspace and user, or `notion-get-self`), Asana (`get_me`) and Stripe (`get_stripe_account_info`) identify the signed-in account, and are labelled with its email, name or workspace. Any other service whose authorization server advertises OpenID Connect (for example PostHog, Zapier, Vercel, Mobbin, PagerDuty and Dropbox) is asked for `openid` and `email` with a nonce, and identified by a verified `id_token` or its userinfo endpoint. These scopes are never added where the server doesn't advertise them. Every check is bounded and never fails the connection.
  - **One account per person for services that can't say.** When a service doesn't tell us which account you signed in with, each person sees at most one connection to it: a second one, a personal one beside a shared one, or a shared one beside your own is refused with "This service doesn't tell us which account you signed in with, so you can connect one account. Disconnect it to use a different one." (`account_limit_one`). Other people's personal connections never block yours. A connection made before its service could be identified must be reconnected once before another is added (`account_reconnect_required`).
  - **Yours and Shared.** Connected accounts are labelled "Yours" or "Shared" (was "Only me" and "This workspace") in account lists, pickers and the composer's Connectors menu, and agents see `<connector> — <account> · Yours` or `· Shared`, so a personal and a shared connection never look the same.
  - **API.** OAuth MCP connections in connection lists include `accountIdentity`: `verified`, `reconnect` or `single`. In `@opengeni/react`, `addAccountLimit` and `ADD_ACCOUNT_LIMIT_COPY` mirror the rule, and the connector page hides Add account with that sentence where the rule applies.

- 06adef4: Meetings: a workspace can list names and words every meeting transcript listens for, such as people, customers, products and trade terms ("Words to listen for" in meeting settings, `recordings.keyterms` in workspace settings). A recording's own keyterms come first, each word is sent once, and the list stops at the 100 a request takes. Re-runs use the list as it is then. Desktop dictation's vocabulary uses the same shared field.
- ace882b: Members of a shared workspace (`connections:write`) can now add integrations: install and remove plugins and API integrations, add custom MCP servers, turn on any catalog integration that is not on yet, configure integration sources, finish an agent-prepared MCP key setup, and connect a workspace-owned OAuth MCP account from the chat card. Integration admins (`capabilities:manage`) still own tool approval rules (Allow/Ask/Block), auto-approval (`autoApprovedTools`, an explicit `requireApproval` other than `true`), changing an integration that is already on, and turning one off for everyone. A member's add is create-only, checked inside the install transaction: it never updates a plugin, an API integration instance or its revision, never rebinds or reconnects a shared account, and never rewrites or turns back on a server an admin set up or turned off (a plugin that would is refused with 403; retrying or resuming one's own install still works). Members can remove what an admin added. The organization integration allowlist still applies, and an organization that sets `personalIntegrationSetup: "admins"` keeps turning integrations on for admins; the workspace catalog now returns that setting as `memberIntegrationSetup`, and the web app, chat cards and the agent's setup check offer members only what the API accepts. New exports: `INTEGRATION_SETUP_PERMISSION` and `canAddIntegrations` (contracts), `requireIntegrationSetupAuthorization`, `hasIntegrationSetupPermission` and `hasIntegrationAdminPermission` (core), `MemberIntegrationSetup` (contracts), `canAddWorkspaceIntegrations`, `canManageWorkspaceIntegrations`, `canChangeWorkspaceIntegrations` and `canConnectWorkspaceMcpFromChat` (react), and `CreateCapabilityCatalogItemInput.createOnly`, `InstallApiIntegrationInput.memberCreate` and `IntegrationChangeRequiresAdminError` (db).
- dcb2352: An organization's owners and admins can now choose whether members connect machines of their own. Organization settings → Security & data has a "Members connect their own machines" switch, on by default. Through the API it is `membersConnectOwnMachines` on `GET`/`PATCH /v1/organizations/:organizationId/privacy-settings`, changed by the same owners, admins and administration-capable organization keys as the other privacy choices.

  Off, only the organization's owners and admins connect a new Only me machine, or any machine in a Personal workspace. Workspace permissions don't lift it. Minting a connect command and approving a pairing code answer `403` with a plain sentence; declining a code still works. Shared-workspace and organization machines keep their existing rules, and machines already connected keep working and stay their owners' to change or remove.

  `GET /v1/workspaces/:workspaceId/machines` now reports `canConnectOwnMachine` for a person (omitted for an agent listing its own chat and by older servers), and `useWorkspaceMachines` exposes it. `ConnectMachineDialog` takes a `canConnectOwnMachine` prop: false disables Only me (and This workspace in a Personal workspace), skips the this-computer path, and explains who can connect when nothing is left.

- f3e6835: Documents, spreadsheets and presentations can be Only me, like chats, Sites and files. One made by an agent in an Only me chat, or imported from an Only me file, starts Only me; everything else, including every existing one, stays shared with the workspace. An Only me one opens only for its owner and for agent turns acting for them or running in their own Only me chat; colleagues, workspace administrators, keys and services cannot read, edit, export or open it live, and the artifact library does not list it for them. A file an agent exports from it is Only me for its owner, even from a shared chat. Only the owner changes the audience, from the app: `PUT /v1/workspaces/:workspaceId/editable-artifacts/:artifactId/visibility`, the SDK's `updateEditableArtifactVisibility`, or the document's Artifacts menu. Create and import accept an optional `visibility`; editable artifact responses and catalog items carry `visibility` and `ownedByViewer`. A Site made in an Only me chat by a run without a person, such as a meeting summary, now stays Only me under the chat's owner. Rolling migration `1160_editable_artifact_audience.sql`.
- b098518: Projects can be Only me, like chats. `Channel.visibility` is `workspace` (seen by everyone in the workspace, as every project was before) or `private`: seen only by its owner and agent turns acting for them, holding only that owner's own Only me chats and Sites, with a name that is unique only among their Only me projects. `CreateChannelRequest.visibility` chooses it; omitted, a person's project is shared and an agent's `project_create` follows its chat, Only me when made in an Only me chat. Its owner shares it with `UpdateChannelRequest.visibility: "workspace"`, from a signed-in person only; nothing makes a shared project Only me. Filing another kind of chat or Site in an Only me project is refused with 422, and a chat or Site that later becomes shared leaves it. In the app, New project offers "Who can see it" where Only me chats are allowed, the sidebar marks Only me projects with a lock and offers "Share with workspace…", and choosing an Only me project for a new chat makes that chat Only me. Rolling migration 1161.
- a853c7a: Organization admins now manage the organization's Knowledge, documents and their backfills, organization Skills and the preference registry, the company profile and its agent policy, and can list the organization's sessions, as the owner does. Admins can also choose organization documents as the destination for connector syncs (Atlassian, Google Drive, Slack). The rule is "owner or admin of this organization", proven by the signed-in human session; admins don't get `account:admin`, so billing, roles, ownership and deleting the organization stay owner-only, and admin rights in one organization never apply to another. Agent turns started by an admin can propose and confirm company-profile changes (migration 1096). The web app shows these controls to admins exactly when the server allows them. New `@opengeni/core` helpers: `holdsOrganizationAdministration`, `authorizationHoldsOrganizationAdministration` and `requireOrganizationAdministrationStamp`.
- a99a7d6: Organizations can add a connector once and choose where it works. An organization owner or admin adds a catalog connector or a custom remote MCP server with how turns sign in to it (each person with their own account, an organization key, or none) and which workspaces it reaches: every shared workspace or chosen ones, with a separate switch for members' Personal workspaces. In those workspaces it works like an enabled connector of the workspace's own, listed once as **From your organization** (`lifecycle.managedBy: "organization"`, `metadata.organizationConnector`), with the same server ID a workspace setup would give. The workspace's own setup of the same connector, on or off, wins: a workspace manager turns it off there with the ordinary disable action and back on with an empty enable, while a member's personal setup never replaces it. New: `GET`/`POST /v1/organizations/:organizationId/connectors` and `PATCH`/`DELETE .../connectors/:connectorId`, the SDK's `listOrganizationConnectors`, `createOrganizationConnector`, `updateOrganizationConnector` and `deleteOrganizationConnector`, and migration `1175_organization_connectors.sql`. Only signed-in organization owners and admins (and agents acting for one) manage them; organization API keys are refused.
- c2f978b: An organization's credential provider and webhooks can work in chosen shared workspaces only (`allowedWorkspaceIds`), on top of the workspace filter. Existing ones keep working in every shared workspace; a provider PUT or webhook PATCH that leaves the list out keeps it.
- c59d7f8: An organization Skill works in the workspaces its organization picks: every shared workspace or chosen ones, plus a switch for members' Personal workspaces. Existing Skills keep working everywhere. Agents in a workspace it doesn't work in stop seeing it from their next turn; people who can change it still find it there, marked "Not used here". New `PUT /v1/workspaces/:workspaceId/skills/content/:skillId/reach` and SDK `updateSkillReach`; Skill records carry `reach` and `availableHere`.
- 1efa378: Organization settings has a Shared page for owners and admins: everything the organization shares with its workspaces and where each works. Models and their payers link to Models; the organization's machines, rigs, Skills and Knowledge are listed as working in every workspace, Personal workspaces included; each organization vault says where it works and opens in a workspace the viewer can reach. New: `GET /v1/workspaces/:workspaceId/organization-vaults` (`account:admin` and `secrets:list`) lists every organization vault wherever it works, with `complete: false` while the server can list only the ones that work in the requested workspace, and the SDK's `listOrganizationVaults`. Migration 1218 creates its routine with the runtime grant withheld for one release. `OrganizationAdminSection` gains `"shared"`.
- 237329e: A schedule runs as its owner, so its owner's own (personal) Connected Machine can now run it whoever can see it: Workspace schedules included, not only Only me ones. Picking the machine on the schedule is the consent; following a workspace default that is a personal machine is still refused. Each run's chat gets the schedule's audience and a grant for that chat alone, and other people's messages in a shared run chat wait for the owner, as in any chat on a personal machine. Nobody else's schedule can use the machine.

  Create and update no longer refuse a Workspace schedule on the owner's machine, and widening such a schedule to Workspace is allowed. The schedule form offers your own machines whatever the schedule's audience. When a machine becomes someone's Only me machine, that person's schedules on it keep running unchanged; before, their Workspace schedules there became Only me or paused. Everyone else's still pause. The audience preview no longer produces the `make_only_me` action, and `summary.schedulesMadeOnlyMe` is always 0.

### Patch Changes

- 1f918a4: Adding an account with email and password (`POST /v1/auth/session-set/transactions/email-password`) in `dual` or `broker` session-set mode no longer answers a refused sign-in with `500 internal_error`. A wrong email or password is `401` with `managedAuthCode: "invalid_credentials"`; an unverified email is `403 email_not_verified`; an address the deployment doesn't allow is `403 sign_in_email_not_allowed`; any other refusal from the sign-in hooks is `403 sign_in_refused`. No account is added in any of these cases. The add-account window now names these refusals (for example "This email can't sign in here. Ask your admin for access.") and too many attempts, instead of always asking to check the credentials. The sign-up refusal for an address that isn't allowed now reads "This email can't create an account here. Ask your admin for access.", worded like the sign-in one. `ManagedAuthSessionSetErrorCode` in `@opengeni/contracts` gains the four new codes; older SDK clients see them as `http_401` or `http_403`.
- 21d0e30: Browser reads hold up better and say what went wrong. Reading a page whose frames are still loading, which is common just after a browser reopens, no longer fails at once: the driver pauses briefly between its attempts, and a tab list, observation, page read or screenshot that still fails for an unclassified reason is tried once more and then reported as a retryable "unavailable" error instead of a final server error, with the driver's message logged. Actions are never repeated. Reading a page or container that holds a password, payment or private field now returns its public text with only those fields withheld, instead of withholding the whole container. A connected machine that does not answer an action in time now says that the action timed out and its outcome is unknown, instead of mentioning the live view.
- 21d0e30: Every way an agent reads a page now withholds the same things. An observation showed the text of private and payment elements, the value of a private text area and the options of a card-expiry select, while a page read withheld exactly that text. Observations now find the page's protected elements the way page reads do and show each protected field as present, labelled and fillable, with its value, options, checked state and description withheld; protected text elsewhere is withheld too, and names or descriptions built from it (a button's contents, aria-labelledby, aria-describedby) keep only their public part. A payment-like id or name (card number, CVC, expiry) marks only a form field, so ordinary page text such as a heading with id="credit-card-offers" stays readable; an action on a protected field names it by its label, never its value. A page read no longer returns text the page does not show, such as the inside of a closed details element. A connected machine that does not answer a request in time now says whether the request may have run or was never sent, and a read says it is safe to retry; a missing controller and missing screen access say how to recover, and a controller that stops while a browser or computer is opening says to open it once more. A read the controller gave up retrying keeps the driver's error class and function in the caller's logs.
- 894121c: Members of a shared workspace can now rename it and add or remove its custom model entries. `PATCH /v1/workspaces/:workspaceId` checks each field: anyone who can start chats there (`sessions:create`, acting as themselves) may change `name` on a shared workspace and `agentInstructions`, while `slug` still needs `workspace:admin` and a Personal workspace keeps its name. The Gateway, OpenRouter, Opper and Claude custom model routes (`/gateway-custom-models`, `/openrouter-custom-models`, `/opper-custom-models`, `/model-providers/:providerKind/custom-models`) take the same rule; the keys and subscriptions those models run on, and which models a key may serve, stay with admins. Agents' own tokens, organization and workspace API keys without `workspace:admin`, services and viewers are still refused; a member's personal API key acts as that member. A refused request from a product's user (`asUser`) no longer creates their first-use workspace membership first. The app action catalog lists these actions under `sessions:create`. In the web app, Rename and the custom model controls show for these members, and the organization Models list opens such a workspace for its custom models.
- 3c16116: Deciding several parallel tool approvals now just works. A decision for an approval that is still undecided is accepted while the turn resumes from a sibling decision, instead of failing with "no unhandled approval is pending". One resume applies every decision made before it, so each decision no longer restarts the turn and asks the rest again, and an already decided approval is never asked again. Deciding the same approval twice is accepted once, and a real conflict says why: already approved or declined, already finished, or the turn ended. The chat, the sub-session card, the phone app and the embedded chat keep the undecided approvals up and decidable while the turn resumes. `approvalsDecidable(status)` is exported from `@opengeni/react` and `@opengeni/react/session`.
- 5ebed12: A Personal workspace now has exactly one possible member, its owner, enforced by the database (migration 1159). Nobody else's membership row can be added or moved into it, the owner's row can never manage members, workspace API keys or usage allowances, and a Personal workspace keeps its identity. Creating a workspace with the Personal external source now returns 422. Membership readers ignore a row in a Personal workspace, so the owner still reaches it only as the verified owning user. This prepares for giving the owner a real membership row in a later release.
- cfce969: Integration Knowledge sync is retired. Integrations give agents tools and access; for recurring work, create an ordinary agent schedule that uses the integration's tools.

  - Google Drive and OneDrive no longer offer a "Knowledge source" (`drive-content`) facet. Configuring a `knowledge_source` facet, or browsing or saving a source, returns 410.
  - Creating a schedule with `agentConfig.knowledgeSource`, or changing a saved task's source, returns 410.
  - Saved source tasks (a `knowledge_source_sync` action or `agentConfig.knowledgeSource`) for any provider now read as retired. Fires, manual runs and resume are refused, and queued runs fail with `knowledge_source_sync_retired`. Google Drive and Atlassian tasks keep their existing retirement reasons. You can still read and delete these tasks.
  - The worker no longer contains the source sync workflow, its activities, or the `knowledge_source_fetch` and `knowledge_source_read` attempt tools.
  - New in `@opengeni/contracts/knowledge-source-sync-retirement`: `retiredKnowledgeSourceSyncTask`, `isRetiredKnowledgeSourceSyncTask` and the shared retirement reasons. `isRetiredNativeGoogleDriveTask` and `isRetiredNativeAtlassianTask` are deprecated.
  - Imported Documents, Knowledge entries, source provenance and run history stay readable. Public schemas and SDK types are unchanged, and no data or tables are removed.

- 6617849: When a session tool (`session_get`, `session_send_message` and the others) answers "Session not found or access denied" for a chat in this workspace, the explanation now starts by saying that session tools see only chats the person the turn acts for can open, so another person's private chat is out of reach, and that a turn started by a message from another person's chat acts for that person. Before, it talked only about full access and other workspaces. A chat woken by a colleague's message could then wrongly conclude it had lost access to its own workspace.
- 3b9a997: Add `POST /v1/workspaces/:workspaceId/sessions/:sessionId/resources/remove` and SDK `removeSessionResources` to remove repositories from a running session and its child sessions, recorded as `session.resources.removed` events. Access through Opengeni-brokered paths and new credential mints ends on the next call: the personal Git broker, the GitHub tools and Git token minting refuse a removed repository, including for running turns, children and goal continuations. Tokens already in a sandbox stay valid until they expire, except that a dedicated token Opengeni's own GitHub App minted is best-effort revoked. The next managed-sandbox turn removes the repository folder and credential binding.

  `Session` gains an optional `removedRepositories` list (migration 1140). A removal lasts until a person attaches the repository again: an agent cannot re-attach it (with a message or a child session, which now returns 403), turns queued earlier leave it out, and child sessions inherit it. Only a person or an API caller can remove repositories. `SessionAuthorizationOperation` gains `"session.resources.write"`; hosts with an exhaustive switch over it must handle the new value.

  In the chat composer, a mounted repository can now be switched off in the repository picker. A confirmation names the repository and warns when its folder has uncommitted or unpushed changes. The SDK `Session` type gains the optional `removedRepositories` field and the `SessionRemovedRepository` type.

- 1adc5d2: Agents hear when a Site's page is too heavy. `artifacts_create` and `artifacts_publish` still publish any page, but when its HTML is over 5 MB the result now lists a `page_heavy` warning (or `page_too_large` over the 256 MB the Sites gateway serves) that says how large the page is and to compress images and link video or large media instead of embedding them. The Sites Skill no longer suggests embedding images as data URLs beyond small icons and logos, asks for pages under 5 MB, and explains when Site files can hold media (signed-in audiences only).
- 0118724: Automatic chat titles now use the language the person writes in, and a chat that opens with only a greeting, thanks or small talk is no longer named after the greeting (for example "Casual Greeting"). It stays untitled, so apps keep showing the first message, until a message with a task, question or subject arrives; that message then sets the title.
- Updated dependencies [1f918a4]
- Updated dependencies [106652b]
- Updated dependencies [21d0e30]
- Updated dependencies [1cc48d0]
- Updated dependencies [000c023]
- Updated dependencies [6708419]
- Updated dependencies [940e7aa]
- Updated dependencies [bc5c6d5]
- Updated dependencies [5b3b5d2]
- Updated dependencies [f13df88]
- Updated dependencies [7a9dc90]
- Updated dependencies [d82064d]
- Updated dependencies [06adef4]
- Updated dependencies [ace882b]
- Updated dependencies [dcb2352]
- Updated dependencies [894121c]
- Updated dependencies [f3e6835]
- Updated dependencies [0b19c29]
- Updated dependencies [b098518]
- Updated dependencies [a853c7a]
- Updated dependencies [a99a7d6]
- Updated dependencies [c2f978b]
- Updated dependencies [c59d7f8]
- Updated dependencies [b3cc70d]
- Updated dependencies [53f851d]
- Updated dependencies [237329e]
- Updated dependencies [8a7d1c8]
- Updated dependencies [bf3cf84]
- Updated dependencies [3c16116]
- Updated dependencies [227e8e6]
- Updated dependencies [5ebed12]
- Updated dependencies [4a48589]
- Updated dependencies [cdb9d27]
- Updated dependencies [bafcf53]
- Updated dependencies [d15a531]
- Updated dependencies [1e98c19]
- Updated dependencies [cfce969]
- Updated dependencies [df44bd8]
- Updated dependencies [4bd54f1]
- Updated dependencies [67f4f3e]
- Updated dependencies [3b9a997]
- Updated dependencies [1efa378]
- Updated dependencies [237329e]
- Updated dependencies [ed0ba73]
- Updated dependencies [1adc5d2]
- Updated dependencies [082e479]
- Updated dependencies [e9e5640]
- Updated dependencies [0118724]
- Updated dependencies [1984d0e]
- Updated dependencies [af8a173]
- Updated dependencies [dbfcd1e]
  - @opengeni/contracts@6.4.0
  - @opengeni/db@6.4.0
  - @opengeni/runtime@6.4.0
  - @opengeni/observability@6.4.0
  - @opengeni/config@6.4.0
  - @opengeni/core@6.4.0
  - @opengeni/capabilities@6.4.0
  - @opengeni/documents@6.4.0
  - @opengeni/artifact-tool@6.4.0
  - @opengeni/codemode@6.4.0
  - @opengeni/codex@6.4.0
  - @opengeni/events@6.4.0
  - @opengeni/github@6.4.0
  - @opengeni/interaction@6.4.0
  - @opengeni/storage@6.4.0
  - @opengeni/tool-gateway@6.4.0
  - @opengeni/vaults@6.4.0
  - @opengeni/vaults-bitwarden@6.4.0
  - @opengeni/vaults-keeper@6.4.0
  - @opengeni/vaults-onepassword@6.4.0
  - @opengeni/vaults-protonpass@6.4.0
  - @opengeni/agent-proto@6.4.0
  - @opengeni/network@6.4.0
  - @opengeni/xai-subscription@6.4.0

## 6.3.1

### Minor Changes

- d91058a: Agents can call a person. The new `call_user` tool rings the person's phones with the system's incoming-call screen (CallKit on iOS, through a PushKit VoIP push) when something cannot wait, waits up to 40 seconds while it rings, and returns `answered`, `declined`, `missed` or `cancelled`. Answering opens the chat's voice call, which starts by saying why the agent called. Nothing rings until the person turns on "Let agents call this iPhone" on that phone (native push rule `call`); "Teammates' agents too" (`call_members`) lets agents of other workspace members call them. One call rings a person at a time, a chat calls at most three times an hour, and after a decline it cannot call again for 15 minutes. A missed call leaves a "Missed call" notification. New: `session.agentCall.ringing` and `session.agentCall.settled` events (also subscribable by workspace webhooks, so a product can ring its own app with its own push credentials), `GET /v1/workspaces/:workspaceId/agent-calls/:callId` with `/answer` and `/decline`, the SDK's `getAgentCall`, `answerAgentCall` and `declineAgentCall`, the native push device's `voipToken`, and in `@opengeni/react-native` `useIncomingAgentCalls` and `useNativeVoipToken`.
- c35704f: Meetings name themselves. Nobody has to type a name: a meeting started without one is named after the event on its owner's connected Google or Outlook calendar at the time it started, or else, once its notes are written, from what was said (the built-in summary passes a short name to `meeting_notes_save` as the new `title`). A name someone types, at start or by renaming, always wins and is never replaced. Recordings carry `titleSource` (`person`, `calendar`, `conversation`, `app` or `default`; migration 1132 adds it, and existing recordings are `person`), and create requests may pass `titleSource: "app"` for a title the app only guessed, such as the desktop app's "Zoom meeting". The web and phone recorders no longer send a made-up date name, the recorder shows the calendar name once the server has it (`serverTitle` in the upload status), and the meeting page shows the new name when the notes arrive. Private, declined, cancelled and all-day events are never used, and the calendar lookup never holds up capture.
- f4ad926: New organizations start with "Switch models when subscriptions run out" on: when a chat's subscriptions run out, it continues on a subscription model of the same tier from another provider instead of waiting, and never falls back to Opengeni credits. Existing organizations keep their stored value. Rolling migration 1144 changes only the value the new-organization seed writes. Switching still takes effect only where the deployment turns it on (`OPENGENI_SUBSCRIPTION_CROSS_PROVIDER_FAILOVER_ENABLED`, off by default). Organization and workspace model-account settings now report `crossProviderFailoverAvailable`, and the settings pages hide the switch and its fallback order while the deployment doesn't switch models, instead of showing a setting that does nothing.
- e53c5ad: An organization's credential provider can now also serve its members' Personal workspaces. Organization settings → Developer → credential provider has a "Personal workspaces" checkbox, off by default, so existing providers keep their current reach. Through the API it is `allowPersonalWorkspaces` on `PUT /v1/organizations/:organizationId/credential-provider`; like every field there it is replaced on each PUT, so leaving it out turns it off.

  The workspace filter still selects shared workspaces only, and the checkbox alone decides Personal workspaces. A Personal workspace's own provider still wins over the organization's. Requests from a Personal workspace carry its workspace ID and, for turns, the member as `initiatingHuman`. Organization webhooks still never cover Personal workspaces, because they would send a member's private chat activity to the organization's endpoint.

- a550481: An organization can now limit what each person spends from its credits in their own Personal workspace each month. Organization settings → Billing has a "Personal workspaces" section with a monthly limit per person, off by default. Through the API it is `personalWorkspaceMonthlyCredits` (USD micros, `null` for no limit) on `GET`/`PATCH /v1/organizations/:organizationId/privacy-settings`, next to the existing Personal workspaces switch, and the same owners, admins and administration-capable organization keys change it. Agents can't, even with full access, as with workspace budgets. Setting a limit needs `OPENGENI_USAGE_ALLOWANCES_ENABLED`; removing one doesn't.

  The limit acts as the monthly budget of every Personal workspace that has no budget of its own: usage reads report it with `resetsAt` at the next calendar month (UTC), and work stops with the usual `allowance_exhausted` refusal once it is spent. It counts the month's spending so far, including before it was set. Work paid by the person's own model plans or keys spends no credits and never counts. The person sees the limit on their Usage page.

- 1afdda0: An organization's Allowed models list is now a ceiling for every workspace in it. A workspace's own list only narrows it: a model runs only when both lists allow its provider and both allow the model, so a workspace that allows every model allows exactly what its organization allows, and listing a model the organization doesn't allow never lets it run. Before, a workspace's own list replaced the organization's. The combined policy applies at the API edges, the omitted-model default, goal admission, subscription placement and failover, and the worker's model gate. The workspace model catalog adds `organizationAllowed` (false when the organization's list rules a model out, omitted when it allows every model), and the Allowed models form shows those models locked. `GET /v1/workspaces/:workspaceId/model-policy` still returns the workspace's own lists as saved, next to the `organization` lists.

### Patch Changes

- ced76d5: Claude's web-search citation tags no longer show as raw markup in chat. With Anthropic's native web search, Claude marks quotes with `cite` tags that the API turns into citations only in ordinary answer text, so an answer given through the `wait_for_input` reply arrived with the tags intact. The Claude transport now rewrites them in that reply into the quoted text linked to the search result the tag's index names (or plain text when the index names no result). Chat timelines (web, desktop and mobile), copied text, Slack and Teams also show any remaining tag as its text, while fenced and inline code keep their contents exactly; nested tags are replaced innermost first. A Slack message an earlier release already started keeps that release's bytes on retry. `@opengeni/contracts/claude-cite-tags` exports `hasClaudeCiteTag`, `rewriteClaudeCiteTags` and the `ClaudeCiteSource` type.
- c0b945b: A signed-in teammate without `enrollments:manage` who mints a Connected Machine connect command without a `scope` now gets an Only me (`user`) command instead of a refusal. Machine managers, keys and services keep the original workspace default.
- d39663d: When a member is suspended, removed from the organization or removed from a workspace, the confirmation says that schedules they own stop running. A schedule stopped because its owner's access changed now also says what happens when the owner has left: it can't run as them again, so someone else can set it up as theirs or delete it.
- 008d073: Members of a shared workspace can now edit its instructions and review the agent's proposed changes to them, like shared Skills and Knowledge. Anyone who can start chats there (`sessions:create`), acting as themselves, may create drafts, import the earlier persona, propose onboarding instructions, activate and roll back, and approve or reject instruction proposals; the Knowledge page shows these controls to them. Viewers still can't, and tokens that only carry `sessions:create` (an agent's own, a worker's, an organization or workspace API key's, or another product's person) are refused, so agents still change instructions only through agent learning. A member's personal API key, or a chat they gave full access, acts as that member, like their connected agent, within what they allowed. The workspace's learning settings stay with admins and the Personal owner. New `requireWorkspaceContributorGrant` / `workspaceContributionAuthorized` in `@opengeni/core` and `canContributeWorkspaceContent` in `@opengeni/react`.
- d0295f8: People who can start chats in a shared workspace (`sessions:create`) can now read its budget configuration: `GET /v1/workspaces/:workspaceId/allowance` and `/allowance/state` (`getWorkspaceAllowance`, `getWorkspaceAllowanceState`), alongside the remaining amount `/usage/me` already showed them. They still can't read other members' usage or change budgets or member limits, and agents, services, session-bound tokens and anyone using Opengeni through another product (a product's user in an embedded chat or Site, or asUser through an organization key) stay refused. The app action catalog lists these reads under `sessions:create`.
- e8b24d1: Regular members can do more without an admin. Anyone who can start chats in a workspace can now edit or delete its shared bot templates (only the creator or an admin can make one Only me; templates now report `viewerCanMakePrivate`, and the Edit dialog offers Only me only when it is true). Members can record social posts through a connection they can see, and posts through workspace-owned connections still need workspace settings access. Organization admins, not only the owner, can now share a workspace's Slack bot with other workspaces when they manage that workspace's integrations.
- 99159e9: A session can now mix GitHub repositories from several GitHub App installations and from your personal GitHub. Each mounted repository commits as its own identity: the Opengeni app's bot for App repositories, your `users.noreply.github.com` address for repositories used through your GitHub. The worker writes `user.name`/`user.email` into each repository's local git config (marked `opengeni.managedIdentity`; an identity you set yourself is kept) instead of one sandbox-wide `GIT_AUTHOR_*`/`GIT_COMMITTER_*` identity, so a sandbox with both no longer fails setup with "repository resources require different Git commit identities". New sandboxes no longer carry a bot identity in their environment, so the sandbox viewer and terminal create the same environment as the worker and a session with only personal repositories never commits as the bot. Sandboxes created before this change keep their pinned environment; a `git` wrapper written to the per-turn CLI wrapper directory (`$HOME/.opengeni/bin`, ahead of the real git on PATH) runs git without the baked identity when the repository has a managed identity, and passes through otherwise. A deployment-configured `OPENGENI_GIT_AUTHOR_NAME`/`OPENGENI_GIT_AUTHOR_EMAIL` stays the default identity for App and host repositories. `applyGitAuthPointerEnvironment` from `@opengeni/config` ignores its deprecated identity argument; `GitCredentialBindingSeed` in `@opengeni/runtime` gains an optional `identity`.

  The repository picker shows one row per repository. A repository reachable both through the Opengeni app and your GitHub has an "Acts as" choice when selected (you by default when your GitHub can write to it), and repositories from any number of App installations can be selected together with your own. The picker footer is now "GitHub access", with "Your GitHub" (connect, or choose which repositories Opengeni may use) and "Opengeni app" (installations and "Install on another account"). Automations can also select repositories from several installations. `RepositoryContextPickerProps` drops `selectedInstallationId` and gains `personalGitHubManageUrl`; the app context drops `selectedInstallationId`.

- 1987adf: The phone and desktop apps can give a session full access. `PUT /v1/workspaces/:workspaceId/sessions/:sessionId/admin-access` required a same-origin browser request from every caller, so the apps, which sign in with their own bearer credential and send no browser origin, always got 403 and showed "Couldn't give full access". A bearer caller now skips the browser-origin check, as other bearer-friendly routes already do; a cookie session still has to be same-origin, and only the person themselves can give it.
- 5c1177a: The owner of a Personal workspace can now change its credential profile, remove secrets from its chats' stored history, configure Memory-to-Slack publishing and set its Slack task policy, like a workspace admin does in a shared workspace. These routes now use the workspace settings check (a workspace admin, or the verified owner of the Personal workspace); delegated owner lookalikes and non-admin members of shared workspaces are still refused.
- 139a2be: On a deployment that only lets listed email addresses in (`allowedUserEmails`), someone whose address isn't listed now gets a clear refusal at sign-in instead of the generic `401 FAILED_TO_CREATE_SESSION`, which read like an outage. Email sign-in answers `403 { code: "SIGN_IN_EMAIL_NOT_ALLOWED" }` before the password is checked, so a right, wrong or unknown password gets the same answer. Passkey sign-in returns the same code, and Google or GitHub sign-in redirects with `error=sign_in_email_not_allowed`. The sign-in page (also used by the desktop and phone apps) says "This email can't sign in here. Ask your admin for access." A phone or desktop app whose address was removed between web sign-in and code redemption still gets `403 access_denied`. New `MANAGED_AUTH_SIGN_IN_EMAIL_NOT_ALLOWED_CODE` in `@opengeni/contracts`.
- Updated dependencies [d5db2de]
- Updated dependencies [d91058a]
- Updated dependencies [b5c112c]
- Updated dependencies [32bc3e9]
- Updated dependencies [c2e0db6]
- Updated dependencies [923c161]
- Updated dependencies [e104fbb]
- Updated dependencies [ced76d5]
- Updated dependencies [40b79c9]
- Updated dependencies [4260008]
- Updated dependencies [d872b12]
- Updated dependencies [64beb77]
- Updated dependencies [c35704f]
- Updated dependencies [98542ad]
- Updated dependencies [6bbd24f]
- Updated dependencies [008d073]
- Updated dependencies [d0295f8]
- Updated dependencies [e8b24d1]
- Updated dependencies [99159e9]
- Updated dependencies [f4ad926]
- Updated dependencies [e53c5ad]
- Updated dependencies [83520e5]
- Updated dependencies [a550481]
- Updated dependencies [278ad58]
- Updated dependencies [59d708c]
- Updated dependencies [79605f2]
- Updated dependencies [af8fb16]
- Updated dependencies [bb16142]
- Updated dependencies [94ba6a2]
- Updated dependencies [3a47d0b]
- Updated dependencies [139a2be]
- Updated dependencies [2c3a01c]
- Updated dependencies [1afdda0]
  - @opengeni/contracts@6.3.0
  - @opengeni/db@6.3.0
  - @opengeni/core@6.3.0
  - @opengeni/config@6.3.0
  - @opengeni/runtime@6.3.0
  - @opengeni/codemode@6.3.0
  - @opengeni/artifact-tool@6.3.0
  - @opengeni/capabilities@6.3.0
  - @opengeni/codex@6.3.0
  - @opengeni/documents@6.3.0
  - @opengeni/events@6.3.0
  - @opengeni/github@6.3.0
  - @opengeni/interaction@6.3.0
  - @opengeni/observability@6.3.0
  - @opengeni/storage@6.3.0
  - @opengeni/tool-gateway@6.3.0
  - @opengeni/vaults@6.3.0
  - @opengeni/vaults-bitwarden@6.3.0
  - @opengeni/vaults-keeper@6.3.0
  - @opengeni/vaults-onepassword@6.3.0
  - @opengeni/vaults-protonpass@6.3.0
  - @opengeni/agent-proto@6.3.0
  - @opengeni/network@6.3.0
  - @opengeni/xai-subscription@6.3.0

## 6.2.1

### Patch Changes

- Updated dependencies [cbfd911]
- Updated dependencies [7c94b6e]
- Updated dependencies [7af3643]
  - @opengeni/contracts@6.2.0
  - @opengeni/core@6.2.0
  - @opengeni/db@6.2.0
  - @opengeni/config@6.2.0
  - @opengeni/runtime@6.2.0
  - @opengeni/artifact-tool@6.2.0
  - @opengeni/capabilities@6.2.0
  - @opengeni/codemode@6.2.0
  - @opengeni/codex@6.2.0
  - @opengeni/documents@6.2.0
  - @opengeni/events@6.2.0
  - @opengeni/github@6.2.0
  - @opengeni/interaction@6.2.0
  - @opengeni/observability@6.2.0
  - @opengeni/storage@6.2.0
  - @opengeni/tool-gateway@6.2.0
  - @opengeni/vaults@6.2.0
  - @opengeni/vaults-bitwarden@6.2.0
  - @opengeni/vaults-keeper@6.2.0
  - @opengeni/vaults-onepassword@6.2.0
  - @opengeni/vaults-protonpass@6.2.0
  - @opengeni/agent-proto@6.2.0
  - @opengeni/network@6.2.0
  - @opengeni/xai-subscription@6.2.0

## 6.1.1

### Minor Changes

- 0422c7b: Connecting Gmail now asks Google only to read mail. When an agent later needs to draft, send or organize mail, the chat shows "Give Gmail more access" with an Allow button, which reconnects the same account and asks only for the missing permission; everything already allowed stays. Once the account holds that access, the agent carries on by itself, the same way it does after a first connection. Every Gmail tool stays in the agent's tool list; a tool the account cannot use yet stops before anything runs and before any approval card. Accounts connected earlier keep their access.

  Connect begin requests accept an optional `requestedScopes` list for a reconnect (`reconnectAccountId` is required with it), and OAuth provider profiles can declare `incrementalScopes` that are asked for only when requested or already granted. The connection token resolver now returns `grantedScopes` for every OAuth credential. The capability continuation request also accepts `{ connectionId }`: after a reconnect from an account's own card, the chat continues once that account is active and holds the scopes the card asked for.

### Patch Changes

- 9552358: Managed authentication now runs on Better Auth 1.7.14 (from 1.6.26), the line that receives Better Auth's security fixes. The account schema is unchanged, so there is no migration. Deployments that set `OPENGENI_BETTER_AUTH_ALLOWED_HOSTS` keep resolving the public host from `x-forwarded-host`, which 1.7 no longer trusts by default; the host must still be one of the allowed hosts. Two 1.7 defaults are turned off so authentication behaves as before: auth writes stay outside a database transaction (otherwise a password sign-up without email verification failed, because the new user was not yet visible when its first session was admitted), and auth requests no longer wait on a schema introspection of the database (a test checks the migrated schema against Better Auth's instead).
- Updated dependencies [9552358]
- Updated dependencies [0422c7b]
- Updated dependencies [9f02c05]
- Updated dependencies [6573dc7]
- Updated dependencies [9cf4bc0]
  - @opengeni/core@6.1.0
  - @opengeni/contracts@6.1.0
  - @opengeni/runtime@6.1.0
  - @opengeni/db@6.1.0
  - @opengeni/artifact-tool@6.1.0
  - @opengeni/capabilities@6.1.0
  - @opengeni/codemode@6.1.0
  - @opengeni/codex@6.1.0
  - @opengeni/config@6.1.0
  - @opengeni/documents@6.1.0
  - @opengeni/events@6.1.0
  - @opengeni/github@6.1.0
  - @opengeni/interaction@6.1.0
  - @opengeni/observability@6.1.0
  - @opengeni/storage@6.1.0
  - @opengeni/tool-gateway@6.1.0
  - @opengeni/vaults@6.1.0
  - @opengeni/vaults-bitwarden@6.1.0
  - @opengeni/vaults-keeper@6.1.0
  - @opengeni/vaults-onepassword@6.1.0
  - @opengeni/vaults-protonpass@6.1.0
  - @opengeni/agent-proto@6.1.0
  - @opengeni/network@6.1.0
  - @opengeni/xai-subscription@6.1.0

## 6.0.2

### Minor Changes

- e8bc121: EU-only content stays in EU-only workspaces. A session reaching another workspace (session tools given a `workspaceId`, or `admin_action_call` naming one by id or by external identity) is refused when it would bring an EU-only workspace's content into a workspace that isn't EU-only, or carry an EU-only session's messages or changes there; nothing runs when the setting can't be read. API routes answer such a refusal with the new error code `region_restricted` (HTTP 422). New `@opengeni/db` exports: `assertWorkspaceContentFlowAllowed`, `assertWorkspaceContentExchangeAllowed`, `assertOrganizationContentFlowAllowed`, `assertOrganizationContentExchangeAllowed`, `workspaceContentFlowEnd` and `WorkspaceContentFlowRefusedError`.

  Opengeni's own MCP endpoints added to a workspace as a remote MCP server get the calling workspace in an opaque, encrypted `x-opengeni-calling-workspace` header, sent for Opengeni's own host however it is spelled and for any request carrying an Opengeni API key or MCP OAuth token. Each MCP endpoint refuses a call beyond the handshake before it runs unless content may go both ways between the calling workspace and what it reached, and one middleware on `/v1/mcp` and every `/v1/workspaces/:workspaceId/mcp` endpoint fails closed when an endpoint skipped that check. MCP OAuth consent for Opengeni's own client, and saving an Opengeni API key as an MCP credential, are checked both ways too. New `@opengeni/contracts` exports: `OPENGENI_CALLING_WORKSPACE_HEADER`, `signCallingWorkspaceProof` and `verifyCallingWorkspaceProof`; new `@opengeni/runtime/calling-workspace` entry point; new `@opengeni/core` export `assertMcpCredentialContentFlowAllowed`.

- 449bcae: An MCP server can now ask the person a question in the middle of a tool call (MCP form elicitation, revision 2026-07-28, multi round-trip): a confirmation or a form to fill in. Model calls to third-party MCP servers declare that they can answer forms (form mode only; URL mode is not offered, and a server that asks for a page anyway ends the call with an error result). When the server answers `input_required`, the call pauses as an approval of the same call, the person answers in the approval card (possibly hours later, including in unattended runs), and the call is retried with the answer and the server's byte-exact `requestState`. Declining is sent to the server too (`action: "decline"`), so it can release what it was holding and finish the call its own way; the model then sees the server's result followed by a short note that the person declined. The model never sees the question or the answers. `session.requiresAction` approvals carry a new `elicitation` field (`{ server, round, requests }`); `user.approvalDecision` takes `content` and `elicitationRound`. Approving an approval with `elicitation` requires `elicitationRound` to be the current question's round, and the API checks `content` against the server's form (422 with the reason otherwise), so a stale card or a surface that never showed the question cannot answer a newer one. The question shows on every approval surface: the session card (web and native), the inbox (the question as the title; Allow for a short confirmation, Answer for a form), phone push ("<server> asks: …", opening the app, with no lock-screen actions) and private Slack cards (Allow for a confirmation, a link to answer a form in Opengeni). Connector action records gain `input_round`, so a tool with an Ask policy or saved rule can be asked more than once and answered in a later worker attempt. New exports: the `McpElicitation*` schemas, `MCP_ELICITATION_MAX_ROUNDS` and helpers in `@opengeni/contracts` (also at `@opengeni/contracts/mcp-elicitation`), and their types including `McpElicitationAnswer` in `@opengeni/sdk`; `InboxItem.serverQuestion` (`{ server, kind, round }`); `sendApprovalDecision` accepts `content` and `elicitationRound`; React `ApprovalSurface` renders the question and passes `{ content, elicitationRound }` to `onApprove` as its second argument, and `McpElicitationRequest` is exported from `@opengeni/react/session-ui`; React Native `ApprovalStrip`'s `onDecide` receives the same answer as its third argument; `@opengeni/testing/mcp-elicitation-server` is a fake server for client tests. See `docs/mcp-elicitation.md`.
- 047bf8c: A Personal workspace now learns and keeps files like a shared workspace. Its workspace chats, scheduled tasks and Site guest chats save Knowledge, Skills and instructions to the Personal workspace's own Workspace layer under its modes, and its files and Sites follow the chat's audience. Only me chats still learn for their person. Nobody but the owner can be in a Personal workspace, so its Workspace layer stays private to them; organization admins, other members and other workspaces still cannot reach it. As in a shared workspace, a workspace chat there doesn't read the owner's Personal Knowledge or Only me files, and the files it makes are Workspace files; existing workspace chats and schedules there no longer read the owner's earlier Personal Knowledge or Only me files, and a schedule there takes Only me files only for an Only me target chat. Migration 1095 copies the owner's Personal learning modes, and their chat and task overrides from that workspace, to its Workspace layer when it has none, and existing personal data is unchanged: the owner and their Only me chats keep it. The Agent learning page in a Personal workspace shows its Workspace layer beside "Your private chats". Publishing an Only me Site no longer silently shares it; share it first, as in any workspace.
- 6c5a6b5: Projects get a profile like a chat's: a description and an avatar (an emoji, icon or letters on a colour, or a workspace image). The avatar replaces the folder icon in the sidebar, the new-chat project picker and the Move to project lists, and pointing at a project shows its description. **Edit project…** in the project's menu replaces **Rename project** and opens the same dialog as a chat's **Edit profile…**. `Channel` gains `avatar`, `POST`/`PATCH /v1/workspaces/:workspaceId/channels` accept it, and agents set it with `project_create` and `project_update`. Changing it needs the same permission as a rename, and an image avatar must be shared with the workspace.
- 942fcc1: Workspace owners and admins can remove a secret from stored session history with `POST /v1/workspaces/:workspaceId/secret-redactions`. Choose sessions (optionally with their descendants) and match either a vault reference, whose value is read in memory only and never returned, logged or audited (this also needs `secrets:use` on the item), or built-in patterns: URL passwords, optionally for named hosts only, and GitHub tokens. Every stored copy, including archived sessions' long-term storage, is replaced by `[redacted: <reference or kind>]`. `dryRun` counts without changing anything, a second run is a no-op, and the response and audit event carry counts only. New contract exports: `SecretRedactionRequest`, `SecretRedactionResponse`, `SecretRedactionMatch`, `SecretRedactionPattern` and `SecretRedactionCounts`. `@opengeni/storage` now exports `writeCompressedJsonLines`, `readCompressedJsonLines` and the `WorkspaceArchiveSpool` type.
- ac2e841: A Microsoft Teams 1:1 chat with the bot now lands in the sender's own Personal workspace, as a Slack bot DM already does, while Personal workspaces are on and they can start chats there. Otherwise it stays in the installation's shared workspace. The Personal workspace comes from the sender's active organization membership, never from Teams. Channels and group chats stay in the shared workspace. An existing 1:1 chat stays where it is; the next message starts a fresh chat in the Personal workspace, and turning Personal workspaces off returns to the earlier one. The bot's installation and the person's Teams link stay in the shared workspace, so losing access there still stops the chat. Migration 1097 adds `teams_bot_routes.session_workspace_id`.

### Patch Changes

- 9dc0923: When an agent acting for a person asks for something outside the access the person gave its connection, the refusal now reads "This agent's access doesn't cover this action." instead of naming the raw permission. The permission is still in the error details (`details.permission`), and refusal metrics classify it.
- 907e806: App action search now matches a verb and its noun, so "invite" finds the organization invitation actions (it found nothing before). Adding a workspace member, inviting someone to the organization and changing who in the workspace can see a chat now carry plain descriptions that point to `createSessionShareLink` for letting one person, such as family or a friend, read one chat.

  The bundled product-help guide no longer says that sharing a chat needs the other person in the workspace. Letting someone read a chat now uses a share link, explained in one plain sentence, and working together in the same chats keeps the invite path.

- e1ebd25: A browser session in the person's own Chrome that continues after being idle, or after its controller restarted, no longer opens a blank tab in the person's window when none of its tabs are left. It carries on in the tab it was using, or in another tab it opened that is still open, and otherwise has no tab until it opens one. Its tools then never pick one of the person's tabs by themselves: they say the session has no tab of its own and to open one, or to name one of the person's tabs. The API tells browserd it can take a session with no tab, so browserd and the API can be deployed in either order.
- b1cffc3: Record an audit event for every successful model subscription and connector disconnect, naming who disconnected it, what, where, and whether it came from the app, an API key or an agent.
- 073127d: A session parked in `wait_for_input` now resumes as soon as its background command's result is settled, instead of on the wake dispatcher's next 10-second sweep. Terminal background-command settlement returns the wake it commits. Its callers signal the session workflow after commit, concurrently and for at most 5 seconds: a Connected Machine's pushed completion, in-turn, API and reaper retained-process settlement, the selfhosted reaper, and lost or contained sandbox boxes. The dispatcher still delivers any wake a caller could not signal. Local Temporal (`docker compose` and the native dev stack) now serves each task queue from one partition, so queued turns start in the order they were queued. Start an existing local stack with no queued work, or reset its Temporal state, so no backlog is left in the removed partitions.
- d4fd76d: A managed browser that was stopped (for example after going unused for 10 minutes) and relaunched now tells the agent so on the tabs it reopened. Chrome reopens those tabs at the same URLs and they keep their IDs, but each page loaded again, so text typed into it, a dialog it had open and anything else it held only in memory are gone. Before, nothing said this: an agent that came back to the tab saw an emptied page with no explanation.

  The first observation of a reopened tab that the agent's own tools receive (browser_observe, the page after a browser_act, or a tab selected with browser_tabs) now carries a new optional `notice` field on `BrowserObservation`, shown to the model right after the tab line, for example: "This browser was stopped after going unused for 10 minutes and relaunched on its next call, so this tab's page reloaded: anything typed, selected or opened on it before then that the page did not save is gone." It is given once. Nothing is refused because of it: an element reference from before the reload already fails as stale, and anything else the agent does runs on the page as it now is, with the notice in the result. A caller receives notices only when it asks with the new `notices=1` query parameter (`BROWSER_OBSERVATION_NOTICES_PARAMETER`), which the API sends only for an agent's own requests, so a person watching the browser, an auth check or an API client neither sees the notice nor uses it up. Browser controllers that predate it ignore the parameter, and callers that do not send it never receive the field.

  Every tab a relaunched browser reopened now answers. Chrome loads the pages of only the first few tabs it restores and leaves the rest without a renderer until they are used, which browserd reported as "This browser tab crashed", so with five or more tabs the later ones could not be used after a relaunch. browserd now starts such a tab's page the first time it is used, in the background and without switching to it, and waits briefly for it to load.

  A tab showing the browser's error page (its last load failed) now also keeps its ID across a relaunch. Chrome reopens such a tab at the address it failed to load, not at its error page, so browserd now records and matches it under that address, read from the tab's history when the browser stops. Before, the tab was reported as replaced and reappeared under a new ID. Tab lists still show the error page's URL while the tab shows it.

- 67b4f88: Desktop download links (`/desktop/latest/<file>` and `/desktop/latest`) keep working when GitHub's REST API rate limit is used up. The server now lists the `desktop-v` tags over Git's smart HTTP protocol, the way `git ls-remote` does, which is not counted against the REST API's 60 requests an hour per IP address. The REST API remains a fallback. Previously, a server that shared its outbound address with other GitHub API callers could answer every desktop download with 503.
- 9abe3cc: Fiken, the Opengeni Slack bot and X/Reddit "Connect only for me" now connect in a person's own Personal workspace. A Personal workspace has no workspace membership row, so an OAuth callback finds its owner only through the signed personal-owner claim. The Fiken and Slack bot start routes never signed that claim, and the X/Reddit callback started from a chat re-checked with a plain membership lookup, so all three refused the owner after the provider consent screen (Fiken returned `fiken=error&reason=callback_failed`, the Slack bot `slack=error`, X/Reddit `not_authorized`).

  Every OAuth/install start that names its owner now signs the owner fields through one helper whose claim argument is required. The owner type that callbacks re-check makes the claim required too, so leaving it out no longer compiles. Every callback re-checks its owner through the shared authority check instead of a bare membership lookup, and a source test keeps new connectors on both paths. Ownership is unchanged: Fiken and the Slack bot stay workspace-owned, and X/Reddit "Connect only for me" stays personal. Because the chat-started X/Reddit callback now uses that shared check, it also accepts a workspace connection started with an API key, as the Connect flow already did.

  A Fiken or Slack bot state signed before this change carries no claim, so it is still refused in a Personal workspace; restart the connection after the upgrade. Shared workspaces are unaffected.

  Fiken OAuth states now carry their own kind, and the Fiken callback refuses a signed state of another kind. Before, a person's own Slack bot install state replayed into the Fiken callback was accepted as a Fiken state. A refused or expired owner claim, for example after the person is suspended between consent and callback, still fails before any provider call.

- 37538aa: Meetings get their notes written automatically. When a meeting's transcript is ready, Opengeni starts one chat for the meeting's owner (Only me for an Only me meeting, a workspace chat for a shared one) that writes the notes: an overview, topics, decisions and action items, with speakers and people linked as `speaker:` and `person:` mentions. The chat can only read that one meeting and save its notes, and nobody can widen it later. It runs on the workspace's shared Codex or Claude subscription accounts like other background work, and doesn't start when no subscription account can serve it, so it never spends credits or an API key. It never writes over saved notes and steps aside when the owner has their own automation for ready transcripts. Admins can turn it off with "Write notes after each meeting" in the meeting settings (`settings.recordings.autoSummary: false`). `meeting_read` now gives each speaker's label, and the "Meeting notes" template asks for the same format.
- a1a060b: Google Drive and Atlassian connections now record which account they belong to. Connecting the same account again reuses the existing connection, a different account can be added alongside it, and both are labelled with the account's email. Before, a second Drive or Atlassian account was refused because the account could not be told apart. An existing Drive or Atlassian connection needs one reconnect before a second account can be added.
- 7c481a8: Connecting a personal account again from another workspace reuses the account you already connected instead of adding a second connection for the same mailbox or login. Personal accounts are available in every workspace you belong to, but the duplicate check only looked at the workspace you connected from. Each reconnect from elsewhere added a copy without your saved tool approvals, and the agent could pick that copy and ask before every action again. Turning on a connector with your own account also accepts an account you connected in another of your workspaces.
- 8e0b7e2: Organization model API keys (Vercel AI Gateway, OpenRouter, Opper, OpenAI, Azure OpenAI, Anthropic, and ElevenLabs for voice) now reach Personal workspaces like the organization's subscriptions do. A key available in every workspace serves everyone's Personal workspace too, and "Only selected workspaces" has the same Personal workspaces switch; the model access response reports `personalWorkspacesSupported: true` for every organization connection. Keys never reach another organization's workspaces, and each workspace's Allowed models still apply. Rolling migration `1094_organization_model_keys_reach_personal.sql` widens the organization provider scope to Personal workspaces of the same organization and keeps the previous reach of keys limited to selected workspaces (their Personal switch is stored off).

  Billing note: when the organization's default model runs on an organization key, Personal chats and schedules with no saved default model of their own now use it too, so they bill that organization provider account instead of credits or a subscription.

- a2d28b5: In a Personal workspace, Connect provider now opens the key form for that workspace for OpenRouter, Vercel AI Gateway, Opper and Anthropic, as it already did from an organization key's page; organization keys can't be used there. Sandbox environment versions and changes, and Site Data records, now show the person's name (or "you") instead of a raw `user:user:<id>`. New sandbox environment versions record the person's subject once (`user:<id>`); older versions still show the right name. Site Data owners keep their documented form. Removes the unused Site agent member SQL tool list and corrects a stale comment about Site agent workspace tools.
- 36c1fea: GitHub status checks that run on their own (when the app loads or its window comes back into focus) no longer show a "GitHub status unavailable" toast when they fail. Where GitHub is used, the failure shows in place instead: the repository picker says GitHub couldn't load and offers **Refresh list** (rather than "No repositories" and setup), and the GitHub card and integration page show it with **Retry**. The check also runs again on its own when the window comes back into focus or the connection returns, and, when Opengeni is briefly unreachable (a deploy or a network drop), it tries again by itself with a growing pause until Opengeni answers. The person's own GitHub status and the workspace MCP tools, loaded with every workspace view including chats, do the same: a deploy no longer pops "Your GitHub account is unavailable" or "Couldn't load workspace MCP tools", and their other failures show one toast that a repeat replaces. A refresh or retry the person starts still shows one toast, and repeated failures replace it rather than stacking. `refreshGitHub` and `refreshPersonalGitHub` accept `userInitiated`.

  Reading a workspace's GitHub repositories no longer asks GitHub every time: the API reuses GitHub's repository list for a minute, shares one GitHub call between concurrent reads, and keeps answering with the last good list for up to 30 minutes while GitHub has an outage (not when the installation or configuration is gone). A list fetched before the workspace last connected GitHub is never reused, and connecting again reads GitHub's list fresh. Syncing repositories still asks GitHub and reports its failure. Which repositories the workspace may use is still checked on every read. When GitHub refuses the connected installation (401, 403 or 404 rather than an outage), listing or syncing repositories now answers 409 asking to reconnect GitHub instead of a 502, so clients don't keep retrying it.

- 676426c: Connected machines can renew their credentials again. Recording a machine's promotion proof decoded its install key with PostgreSQL's strict base64 decoder, but agents send that key as unpadded base64 (43 characters), which PostgreSQL rejects, so every `POST /v1/enrollments/renew` failed with a 500. Machines whose credentials had expired stayed offline, and connecting a new machine failed at its first proof. The key is now padded (and URL-safe characters translated) before it is hashed, giving the same hash as before for padded keys.
- fb41dfd: Known secret values are masked before they are stored or shown to the model. Each agent attempt remembers the values its secret references resolve to, the credentials Opengeni injects (Codemode bearer, git and broker tokens, host run credentials, MCP header values) and, best effort, the hosted vault values the session tree used before. Tool results, tool-call arguments, model input, context compaction, model-context snapshots and stored conversation text (events, history, messages, goals, notes, run state) replace a known value, and its JSON-escaped, percent-encoded and base64 forms, with the reference that resolved it. Values shorter than 8 characters are left alone, and masking never fails a tool call or a turn. The pure matchers (`SecretValueMemory`, `compileSecretValueMasks`, `maskSecretValues`, `maskSecretValuesInText`) are exported from `@opengeni/contracts`.
- 4246602: Add a SharePoint integration for work and school Microsoft 365 accounts: search SharePoint content, find sites, browse document libraries and read files, read lists, and add or update list items with review. Microsoft Search is a reviewed read limited to file, list and site results, so searching never asks for approval and cannot reach mail, calendar or chats. Reviewed read-only overrides are part of the revision identity. OneDrive and Outlook Contacts consent screens now label only the permissions they actually request. The Atlassian and Google Drive catalog entries are marked as verified vendor-hosted servers, and Atlassian gets consent copy and admin guidance for allowing the Opengeni domain.
- b0f7062: Signing up on a deployment that restricts accounts to `allowedUserEmails` with an address that isn't on the list now returns `403 { code: "SIGNUP_EMAIL_NOT_ALLOWED" }` (exported as `MANAGED_AUTH_SIGNUP_EMAIL_NOT_ALLOWED_CODE`) instead of the generic `FAILED_TO_CREATE_USER`, and a refused provider sign-up redirects with `error=signup_email_not_allowed`. The sign-in page uses it to say that only approved email addresses can sign up and to ask whoever runs the service to allow theirs (a team invitation doesn't approve an address), in place of a "try again" that couldn't succeed. The create-account subtitle no longer speaks only to developers.
- 0f77b2d: The chat beside a Site in the console's Site view is now the regular chat: the same composer, messages and status row as a chat on its own page, without the session panel. Screenshots and files can be pasted or dropped into it (a drop anywhere on the chat, or on the Site beside it, attaches to the chat instead of going to the Site's frame), and it has the attach button, dictation, voice, the model chip, the queue and steer row, find and fork. A new conversation started there uses the regular composer too, including attachments and voice-first start. The chat can move to the left of the Site from its ⋯ menu (Move chat to left or right); the side is remembered per person with its width and hidden state, and stays on the right by default. The API accepts file attachments on a new conversation created from the console's Site view (the Site's id and version without a frame marker); Site code still can't attach anything.
- e4f699c: The Slack bot starts a turn in a channel or channel thread only when it is mentioned; a bot DM still answers every message. An untagged message in a thread that already has an Opengeni session no longer starts a turn or calls Slack: it is only recorded, and the next mention in that thread continues the same session with the untagged messages since the previous invocation attached as model context (`listSlackThreadMessagesSinceLastInvocation`, rolling migration `1013_slack_inbox_thread_context_index`). The exact reply `stop` still pauses a mapped thread with or without a mention. A turn can now end without posting: a final response of exactly `NO_REPLY` settles the Slack task with no message. The Slack session instructions ask for short replies by default, and channel copy (hint, failure, billing and input prompts, the reaction start line and `info` card) says to mention Opengeni to continue. No setting existed for the previous answer-every-thread-reply behavior, so none is kept.
- 5c4f5b0: Account administrators without an organization membership (a deployment's configured access key, an account-scoped key or a signed delegation with `account:admin`) can administer the organization's subscription accounts again: connect, reconnect, rename, settings, access and disconnect for Codex, SuperGrok and Claude, in the API and on Organization > Models. Migrations 1103 (rolling) and 1104 let the API record its verified `account:admin` proof for one transaction, and the organization-administrator check accepts it for that subject and account only. The recording routine is created without runtime EXECUTE. A follow-up release grants it, as with any new runtime definer, and that is when the database starts honouring the proof. A workspace owner key can also remove its own workspace's account, starting with this release.
- 8bad70d: Show Teams setup and account linking as readable buttons instead of exposing long, unclickable proof URLs in chat messages.
- 5cab358: Preserve WebAuthn backup eligibility and backup state when importing vaulted passkeys into managed Chromium. Bitwarden, Vaultwarden and Proton Pass passkeys now retain the flags their authenticators used at registration, preventing relying parties from rejecting an otherwise correctly signed assertion. Hosted registrations retain their own flags. Negotiate flag support before sending it, keeping older controllers and APIs compatible with the original sync format.
- Updated dependencies [907e806]
- Updated dependencies [f252d90]
- Updated dependencies [205b05a]
- Updated dependencies [e1ebd25]
- Updated dependencies [b1cffc3]
- Updated dependencies [83ed5c0]
- Updated dependencies [073127d]
- Updated dependencies [44ba53b]
- Updated dependencies [9a450e3]
- Updated dependencies [202e3fd]
- Updated dependencies [c7e16f0]
- Updated dependencies [d4fd76d]
- Updated dependencies [f385091]
- Updated dependencies [7a5395e]
- Updated dependencies [d8a1b83]
- Updated dependencies [4d88263]
- Updated dependencies [aa6b340]
- Updated dependencies [765e264]
- Updated dependencies [df7dd0d]
- Updated dependencies [3ef97dc]
- Updated dependencies [12b773f]
- Updated dependencies [050ca2f]
- Updated dependencies [86c3295]
- Updated dependencies [7f627c9]
- Updated dependencies [3742a21]
- Updated dependencies [e8bc121]
- Updated dependencies [ecc876a]
- Updated dependencies [f6c6c0f]
- Updated dependencies [dfc7190]
- Updated dependencies [7bb4ea9]
- Updated dependencies [d25f0d4]
- Updated dependencies [9abe3cc]
- Updated dependencies [ad1dc82]
- Updated dependencies [089abc5]
- Updated dependencies [09972b5]
- Updated dependencies [8b06d0a]
- Updated dependencies [54f07b1]
- Updated dependencies [f249828]
- Updated dependencies [a6004c8]
- Updated dependencies [7b98d86]
- Updated dependencies [cebc433]
- Updated dependencies [ac9aeba]
- Updated dependencies [0ba40f0]
- Updated dependencies [28a87b9]
- Updated dependencies [449bcae]
- Updated dependencies [37538aa]
- Updated dependencies [6e33a98]
- Updated dependencies [bd7200d]
- Updated dependencies [d9df3db]
- Updated dependencies [0230e1a]
- Updated dependencies [c6ba725]
- Updated dependencies [5a3ed41]
- Updated dependencies [755adaf]
- Updated dependencies [a02dca4]
- Updated dependencies [8b727bf]
- Updated dependencies [a1a060b]
- Updated dependencies [7c481a8]
- Updated dependencies [b5e61c5]
- Updated dependencies [60c6c56]
- Updated dependencies [177de8d]
- Updated dependencies [8e0b7e2]
- Updated dependencies [a2d28b5]
- Updated dependencies [3b411ff]
- Updated dependencies [840d3fc]
- Updated dependencies [d166d88]
- Updated dependencies [047bf8c]
- Updated dependencies [f74d748]
- Updated dependencies [66d1e08]
- Updated dependencies [6833d1b]
- Updated dependencies [6c5a6b5]
- Updated dependencies [bdac9fc]
- Updated dependencies [a133a9d]
- Updated dependencies [676426c]
- Updated dependencies [21856c5]
- Updated dependencies [4b0dd0b]
- Updated dependencies [3c0113c]
- Updated dependencies [71bcf11]
- Updated dependencies [46f1de4]
- Updated dependencies [942fcc1]
- Updated dependencies [fb41dfd]
- Updated dependencies [31e07a6]
- Updated dependencies [fd80817]
- Updated dependencies [a744c56]
- Updated dependencies [a895f0b]
- Updated dependencies [4246602]
- Updated dependencies [c47b489]
- Updated dependencies [b0f7062]
- Updated dependencies [670913f]
- Updated dependencies [3aaf6ed]
- Updated dependencies [0f77b2d]
- Updated dependencies [77f483f]
- Updated dependencies [e4f699c]
- Updated dependencies [a1e75dc]
- Updated dependencies [5c4f5b0]
- Updated dependencies [ac2e841]
- Updated dependencies [7148073]
- Updated dependencies [7148073]
- Updated dependencies [7148073]
- Updated dependencies [7148073]
- Updated dependencies [7148073]
- Updated dependencies [c21b3f6]
- Updated dependencies [05a3728]
- Updated dependencies [067d06b]
- Updated dependencies [5cab358]
- Updated dependencies [35387c2]
- Updated dependencies [af0437b]
- Updated dependencies [149a15c]
  - @opengeni/runtime@6.0.0
  - @opengeni/contracts@6.0.0
  - @opengeni/db@6.0.0
  - @opengeni/core@6.0.0
  - @opengeni/codemode@6.0.0
  - @opengeni/config@6.0.0
  - @opengeni/observability@6.0.0
  - @opengeni/documents@6.0.0
  - @opengeni/capabilities@6.0.0
  - @opengeni/tool-gateway@6.0.0
  - @opengeni/storage@6.0.0
  - @opengeni/vaults@6.0.0
  - @opengeni/vaults-bitwarden@6.0.0
  - @opengeni/vaults-protonpass@6.0.0
  - @opengeni/artifact-tool@6.0.0
  - @opengeni/codex@6.0.0
  - @opengeni/events@6.0.0
  - @opengeni/github@6.0.0
  - @opengeni/interaction@6.0.0
  - @opengeni/vaults-keeper@6.0.0
  - @opengeni/vaults-onepassword@6.0.0
  - @opengeni/agent-proto@6.0.0
  - @opengeni/network@6.0.0
  - @opengeni/xai-subscription@6.0.0

## 5.5.1

### Minor Changes

- 1908715: Dictation listens for a vocabulary, and dictation from anywhere keeps each dictation's speech to play and transcribe again.

  - A dictation recording's `transcription` takes `keyterms` as well as `language`. The worker passes them to the voice input model when it takes keyterms: ElevenLabs Scribe and Azure Speech as keyterms, OpenAI and Azure OpenAI as the prompt (their text models now report `keyterms: true`, so meetings on them listen for keyterms too).
  - `useVoiceInput` takes `keyterms` and `onAudio`, which hands over each dictation's microphone audio with its text, and returns `transcribe(blob)` to transcribe audio kept earlier as a new dictation.
  - `@opengeni/sdk/recordings`: `uploadRecordingAudio()` uploads finished audio as a one-track recording.
  - `@opengeni/desktop/dictation`: settings gain `vocabulary`, `retryShortcut` (transcribes the last dictation again and types it) and `cancelShortcut`; the status reports `actionShortcutErrors`. The history keeps each dictation's speech on the computer (private to the person, deleted with the history), and `historyAudio(id)` and `transcribeAgain(id)` play and re-transcribe it. While dictation is on, the app opens at login.
  - `DesktopDictationSettings` offers the vocabulary, the retry and cancel shortcuts, and Play and Transcribe again on each recent dictation.

### Patch Changes

- fa7516a: A full-page browser screenshot no longer changes the page's layout. Chromium hides classic scrollbars for a capture beyond the viewport, so content used to widen by the scrollbar's width while it was captured, right-aligned elements moved, and the change stayed after the capture; the image was also narrower than the tab's viewport. The capture now keeps each scrollbar's space with a temporary inspector stylesheet that page scripts cannot see, re-evaluates scrollbars afterwards, and is as wide as the tab's viewport. Screenshot scale now comes from the emulated device scale factor instead of the image width, which excluded the scrollbar. When some scrollbars cannot be kept (horizontal ones, ones inside shadow trees), the browser_screenshot result and Code Mode screenshot metadata carry a short `note` saying so, and the SDK frame has `inexactScrollbars: true`.
- 093b9e2: Rotating the runtime database password no longer fails operations when many connections log in at the moment a pool switches passwords. Each refused login (SQLSTATE `28P01`) is now attributed to the password that login actually used, captured when it asked for its password, instead of to the password the operation saw when it started. A refusal of a password the pool has already replaced (a stale refusal) never moves the pool. An operation is retried whenever the pool then selects another password than the refused login used (a stale refusal, or a fresh one that moved the pool on, including back to a password a rollback made valid again), under a hard cap of five attempts; a single configured password still fails fast. The five-second straggler grace is removed, so a pool switches back at once when the password it switched to is refused (for example during a rollback); `DATABASE_CREDENTIAL_STALE_FAILURE_GRACE_MS` (now 0) and the `staleFailureGraceMs`/`now` options remain only as ignored, deprecated compatibility shims. `RotatingDatabasePassword.password(login)` records the position per login, `reportAuthenticationFailure` returns whether the refusal was stale, the `candidate_refused` event gains a `stale` flag and `candidates_exhausted` a `reason` (`every_candidate_refused` or `attempt_cap`). The session-list LISTEN connection retries a newly selected password at once at most four times until it listens again or the files change.

  Credential events now reach structured logs with their pool and facts: they are logged under the reviewed public fields `databasePool`, `credentialIndex`, `credentialFromIndex`, `credentialToIndex`, `credentialCandidates`, `credentialStale`, `credentialFile`, `credentialFileErrorCode` and `reason` (previously the public log projection dropped `pool` and the index fields). Refusals are logged too; repeated refusal, switch and exhaustion lines of one pool are rate-limited (once per 10 seconds per kind, with `suppressedCount`). The exhaustion message is now "database credential retries exhausted". New Prometheus counters, labelled by `pool`: `opengeni_database_credential_refusals_total` (`index`, `refusal` = `stale`|`fresh`), `opengeni_database_credential_switches_total` (`from_index`, `to_index`), `opengeni_database_credential_exhaustions_total` (`index`, `reason`) and `opengeni_database_credential_reloads_total` (`candidates`). `observeDatabaseCredentialEvents(pool, observability)` wires both; `databaseCredentialEventAttributes` and `DATABASE_CREDENTIAL_METRICS` are exported.

- a4b57e6: In-chat connection requests now read the same to the person and to the agent, and the sign-in window ends cleanly in embedded chats. When the person in the chat can't connect the requested integration from the card (their access doesn't allow it), `capability_authorization_request` now tells the agent so, instead of the generic "posted for confirmation" message, so it no longer asks them to use a card that can't help them. Results for people who can connect are unchanged. The card and the server share one rule for this decision (`inChatCapabilitySetup` in contracts), and the server applies it to the same access the person's chat has: what their sign-in could do when they sent the turn's message, or their latest message in that chat for a turn the platform started for them, such as a wake-up, a child's result or a goal continuation (an embed token narrows it, and their own workspace counts without a membership). Without such a message it falls back to their membership (`readTurnSenderAccess` in db). The console's chat card uses the same rule, so it no longer offers Connect to a member the agent was told can't connect.

  In-chat connect cards also start sign-in with a new optional `finishInPopup: true` flag on `POST /v1/workspaces/:workspaceId/connect/attempts`. The provider's callback then lands on a small server page that closes the sign-in window (or tells the person they can close it) instead of loading a second copy of the host page in the popup. Without the flag the return URL behaves as before. Against an older server that rejects the unknown field, `ConnectController.begin` starts again without it, so sign-in keeps working and returns to the host page as before. Browser cards set it, because they sign in through a popup. Phone cards don't, because the system sign-in browser returns to the app.

  Reviewed catalog integrations no longer carry an "MCP server" label on their connection cards and dialogs, on the web and on the phone. They read as the service itself, with its name and provider. Servers someone added by hand, and registry entries nobody reviewed, keep the label (`showsMcpServerLabel` in `@opengeni/react/in-chat-connect-model`).

- 8382bdb: Buying credits from a chat now takes one answer. When an agent opens a payment page through the app actions (`createBillingCheckout`, `createSubscriptionCheckout` and the two billing portals), the chat shows it as a card with one button that opens the exact page in a new tab, so nobody copies a long link by hand. For credits the card confirms the payment in place, with the new balance, once the person pays, in the web app and in `OpenGeniChat` alike; it checks only after the button was used, backs off from every 2 s to every 15 s and stops after 30 minutes. Links nobody opened show as expired once they lapse. The card is primary output like a presented image: conversation-first history keeps these calls (one classification shared by the client and the database filter), so it stays visible after a reload. Opening a checkout charges nothing, so the two checkouts no longer ask for a confirmation and also run in read-only chats; the billing portals, whose links can change the payment method or plan, keep a plain confirmation ("Open your billing page? It can change your payment method or plan.") and stay unavailable in read-only chats. The agent's result says what is true for each kind of page, including that test-mode pages are expected on deployments that take test payments. Action search now finds buying credits and the balance in everyday words. A checkout created without return URLs now returns to `/checkout-complete.html`, a small page that sends the person back and needs no sign-in, and the web app's `/billing` return opens organization billing instead of the general settings. The SDK session proxy now forwards `GET billing/checkout/:id` as the person, pinned to the workspace's organization and gated on `billing:read`. New contract exports: `PAYMENT_PAGE_ACTIONS`, `appActionPaymentPage`, `appActionNeedsConfirmation`, `appActionCallNeedsConfirmation`, `SESSION_EVENT_PRESENTED_APP_ACTIONS`, `SESSION_EVENT_PRESENTED_APP_ACTION_NAMES`, `SESSION_EVENT_APP_ACTION_ID_SPACE`, `presentedAppActionId`, `PresentedAppActionId`, `PresentedAppActionPage` and `isPresentedSessionToolCall` (also from the SDK); new React exports: `PaymentPageActivityProvider` and `PaymentPageActivity`.
- 83bd1e4: Closes several trust-boundary gaps reported by Vasu Bansal (#2664). The stream relay now enforces the viewer token's mode: a watch-only token can no longer type into or close a terminal, or send desktop input, and every input or close must name the viewer's own stream. Dropped messages are counted in `opengeni_relay_unauthorized_drops_total`. A connection replaced by a reconnect can no longer act on its successor. Terminal tokens for viewers with terminal access carry input authority, independent of desktop control. Approving a tool call that needs a person's approval now requires a person: an organization API key acting as itself gets 403 and must approve on behalf of a verified external actor (`x-opengeni-external-actor`), after the host shows its own approval UI. Managed sign-in no longer fails when the API host's clock runs ahead of the database, and the device-enrollment rate limiter no longer grows without bound.
- 18c7cfa: Opengeni's own tools that store text or pass it to other work (creating sessions, messages, Steer, goals, schedules, task notes, Knowledge, instructions, artifacts, notifications, built-in Slack and social posts, and any first-party tool added later) now keep secret references as text and never receive a resolved value. The session, scheduled run or goal continuation that gets the text resolves the reference when it runs something, under its own vault policy. Escaped references still arrive as plain reference text, and a missing or malformed reference no longer fails these calls. Connectors, Codex apps, shell commands, `run_on`, browser and desktop typing and `excel_run` still receive values. An `admin_action_call` gets a value only in a request field its action marks as a credential (and in a vault item it creates or updates); the rest of its body keeps reference text. Before, a reference written into a new session's first message was resolved and the value was stored in that session.
- b1673ab: When a setting blocks what the person asked for, the agent now offers to change it in the chat instead of describing where the setting is. The modular system prompt's blocked-tool rule names `admin_actions_search` and `admin_action_call` whenever those tools may be available; a change still waits for the person's confirmation in the chat unless the session has full access. Tool approval actions (`getConnectorToolPermissions`, `updateConnectorToolPermissions` and the chat MCP server equivalents) gain plain-language descriptions, and their confirmation reads, for example, "Let send_message run without asking in this workspace?" instead of "Update connector tool permissions in this workspace?". The `sites` Skill says a tool set to Ask can't run from a Site's own tool calls, so the agent offers to set it to Allow in the chat.
- 010e1e6: `startApi` accepts a `sessionAuthorization` option, so an embedding host that runs the packaged API entry instead of mounting `createApp(deps)` can bind its `SessionAuthorizationPort`. Unset keeps standalone startup unchanged. Contributed by Ali Ozaltin (Botel AI) in #2539.
- Updated dependencies [a6b3a97]
- Updated dependencies [fa7516a]
- Updated dependencies [23fb6ef]
- Updated dependencies [f23588a]
- Updated dependencies [1600e2d]
- Updated dependencies [e555018]
- Updated dependencies [22b129b]
- Updated dependencies [093b9e2]
- Updated dependencies [1908715]
- Updated dependencies [a4b57e6]
- Updated dependencies [b2e3119]
- Updated dependencies [c09ae08]
- Updated dependencies [729329e]
- Updated dependencies [5729b13]
- Updated dependencies [e473f84]
- Updated dependencies [4a86d4d]
- Updated dependencies [220c431]
- Updated dependencies [d569481]
- Updated dependencies [8382bdb]
- Updated dependencies [9e8fb2f]
- Updated dependencies [83bd1e4]
- Updated dependencies [45eec8d]
- Updated dependencies [fbcc3cd]
- Updated dependencies [18c7cfa]
- Updated dependencies [b1673ab]
- Updated dependencies [b56bf3f]
- Updated dependencies [031e173]
- Updated dependencies [81502bb]
- Updated dependencies [d450fe5]
- Updated dependencies [5eb6eb8]
- Updated dependencies [f980186]
- Updated dependencies [22fa944]
- Updated dependencies [9c8a5d5]
  - @opengeni/runtime@5.5.0
  - @opengeni/codemode@5.5.0
  - @opengeni/contracts@5.5.0
  - @opengeni/db@5.5.0
  - @opengeni/observability@5.5.0
  - @opengeni/interaction@5.5.0
  - @opengeni/core@5.5.0
  - @opengeni/config@5.5.0
  - @opengeni/agent-proto@5.5.0
  - @opengeni/artifact-tool@5.5.0
  - @opengeni/tool-gateway@5.5.0
  - @opengeni/capabilities@5.5.0
  - @opengeni/codex@5.5.0
  - @opengeni/documents@5.5.0
  - @opengeni/events@5.5.0
  - @opengeni/github@5.5.0
  - @opengeni/storage@5.5.0
  - @opengeni/vaults@5.5.0
  - @opengeni/vaults-bitwarden@5.5.0
  - @opengeni/vaults-keeper@5.5.0
  - @opengeni/vaults-onepassword@5.5.0
  - @opengeni/vaults-protonpass@5.5.0
  - @opengeni/network@5.5.0
  - @opengeni/xai-subscription@5.5.0

## 5.4.2

### Minor Changes

- 931325b: Agents operating Opengeni through the organization MCP actions (and admin access) can now see what each action takes and recover from mistakes. `admin_action_describe` and `opengeni_action_describe` show a `requestSchema` for every action whose route validates its body with a contract (including session events, steering, Skill saves and vault actions) and a new `queryParameters` list. An invalid request answers 400 or 422 with code `validation_failed`, a message that names each bad field, and `details.issues`; invalid query parameters that used to answer 500 or an unnamed error now do the same. Every 410 now has the new error code `gone`, and a retired route also returns `details.replacement`; retired actions are hidden from action search, and describe or call names their replacement. A JSON list too large for one action result keeps as many whole items as fit, with item counts and a hint naming the paging parameters to call again with, instead of being cut mid-item. New contract exports: `SaveWorkspaceSkillRequest`, `ApplyWorkspaceSkillRevisionRequest` and `RemoveWorkspaceSkillRequest`.
- 5aa883b: Automations have a new overlap choice, `overlapPolicy: "steer"`, and it is the default for new automations. When an automation that continues a chat gets its next run while its own earlier run is still working there, the run reaches that turn at its next model step, the way a person's Steer does: the step's tool calls finish, and the agent then reads the new run together with the work so far instead of waiting for the whole turn. A turn anyone else started (a person, a goal continuation, another automation) still finishes first, and the run follows it; a run waiting on a person's approval keeps waiting. Runs that each start a new chat never overlap, so the choice changes nothing for them.

  Creating an automation without `overlapPolicy` now gives `steer` (previously `allow_concurrent`, or `buffer_one` for a message scheduled into a chat). Existing automations keep their stored choice. Pass `buffer_one` to keep waiting for the whole turn. The automation form offers Steer, Queue and Skip, starting on Steer; the reusable automation panel creates chat automations with the default; and the agent tools now explain every overlap choice, including that `allow_concurrent` and `buffer_one` both wait in a chat.

  A turn whose steer watch had noticed a waiting Steer that was then withdrawn (or whose automation was paused) no longer has every later model request cut short; it listens again and keeps working.

- 3cd4985: Passkeys kept in a connected password manager now work for agents. A Bitwarden or Vaultwarden login with a passkey, a Keeper login record with a passkey, or a Proton Pass login with a passkey shows `hasPasskey`, matches a `passkey` search, and signs in through the agent's managed browser like a hosted passkey. Only which items hold a passkey is mirrored (credential id, site, account name); the private key is read live from the provider when a browser needs it and is never stored. After a sign-in the signature counter is written back to Bitwarden and Keeper unless the vault is linked read-only; for Proton Pass, whose CLI cannot edit items, Opengeni keeps the count itself. Providers implement the new optional `readPasskeys` and `updatePasskeySignCount`, and `capabilities().passkeys` becomes a boolean. 1Password's SDK does not expose passkeys, so 1Password passkeys stay unusable. Items that need approval for each use are no longer loaded into a browser, hosted passkeys included.

### Patch Changes

- 23e7e1e: Installing or updating the Connected Machine agent no longer leaves a machine worse off. Both installers stage the new binary and refuse one that cannot start on the machine (exit code 8, naming its exit code, for example `0xC0000135` STATUS_DLL_NOT_FOUND on Windows) before it replaces a working agent, and report a refused machine connection as exit code 9 with the agent's exit code, leaving the running agent untouched. On Windows, an upgrade whose new agent then fails to start in the background restores and restarts the previous agent. The agent's own Windows self-update now checks the staged binary before the swap, as on Linux and macOS. Windows machines report real CPU, memory and disk metrics instead of zeros. `OPENGENI_AGENT_STABLE_VERSION` is now optional: unset, `/agent/latest/*`, the stable update manifest and automatic updates use the agent release of the control plane's own source tree (`agent/Cargo.toml`) instead of the fixed, long-outdated `0.1.54`; an API that cannot name a release answers 404 and requests no updates.
- d649005: An open chat's artifact list no longer reads the catalog once per sub-session. `GET /v1/workspaces/:workspaceId/artifact-catalog` takes `includeSubSessions=true` with `sourceSessionId`. The server then lists that chat and the sub-sessions its lineage lists (depth 5, 200 at most) in one keyset-paged query. It authorizes those sessions in one batch and skips any the caller may not read, and each item keeps its own `sourceSessionId`. The session dock now makes two paged reads per refresh (active, then archived) however many sub-agents the chat started, with no lineage read or per-sub-session cache. It keeps at most one refresh in flight and runs one more afterwards if new tool output arrived meanwhile. Before, a chat with about 50 running sub-agents re-read up to about 100 catalog pages on every turn end and overlapped those reads on a busy chat. Rolling migration 0991 lets the published-file listing routine accept a bounded `sourceSessionIds` list. The previous release's single `sourceSessionId` keeps its meaning.
- 2408444: Stopping a browser recording no longer fails when object storage shows the freshly made video or action log a few seconds late, as storage that replicates in the background can. The save reads both back with the usual short visibility retry, keeps answering 202 so the client asks again for up to a minute after the video was made, and only then fails with a 503 `upstream_unavailable` whose message says the video was made but could not be read back, nothing was saved, and stopping again before the browser session ends saves it, with `details.code` `browser_recording_output_unreadable`. The minute is measured on the database's clock (`getBrowserRecordingVideo` now returns `readyForMilliseconds`) plus the API's monotonic clock for its own retries, so clock skew between them does not matter. Before, a single missed read answered a 503 with the generic "temporarily unavailable" text and ended the save.
- d21b12f: Explain the existing compact session-page query in organization and admin action discovery, so chat scans can avoid full per-session tool and agent projections. HTTP defaults and dispatch remain unchanged.
- 0b76a0a: A background command on a Connected Machine no longer stays "running" forever after the machine was offline. When the reconciler could not reach the machine, it left the command to the machine's own reports, but the machine reports only operations it knows, so a command whose start never reached it was never settled. Now the machine's next inventory report makes those commands due again; the reconciler asks the machine, and one it does not know settles lost (never as a success), while one it runs continues as before. Migration 0984 adds the private function behind this, with its runtime grant withheld for one release so the previous release stays ready, and makes commands already stuck this way due once. Until a later migration grants it, a report skips the re-arm. Compute sandboxes are unaffected: their running commands are still never polled.
- 7ba1be6: A Browser, Computer, Terminal or Files request that arrives while a chat's sandbox is still starting now waits for that start, as a turn does, instead of failing with "sandbox lease is not attachable". A fresh chat's first Browser or Computer open no longer needs a retry. The API and the worker share one wait for a starting sandbox.
- 995c16f: App actions in a chat driven by someone who uses Opengeni through another product (an external user, such as a person in an embedded chat) now work. Every call used to fail with 403 `invalid delegated human authorization`, because the person proof accepted only native accounts. These calls now run as that person in the chat's workspace only, with their live access there capped by the access frozen with their message, and no organization-level authority, so reads such as `getMyUsage` answer at once. Action search offers such a person only actions that can succeed for them: that workspace's actions, only reads unless their message allows changes, nothing that carries a secret, and only actions whose first access check their access passes (each catalog entry now records that permission as `permission` when its handler shows one). With full access, such a person can do everything they can in that one workspace, and every path (search, a call, a session tool reaching another workspace) gives the same answer. A call outside that workspace is refused before anything runs, with a plain message that names the one workspace they can use. Refusals and 403 hints for them no longer point to Opengeni app pages. The exact-workspace person proof used by published Sites is now also exported as `stampWorkspacePersonAuthorization`, and it also covers an external person's own workspace, as their active organization membership names it (`externalPersonPersonalWorkspaceId`).
- 53e1fe5: Agents now find and open any of the person's computers in one call.

  - interaction_discover lists the person's Connected Machines this chat can use (`machines`: name, OS, online state, whether it has a screen, the placement to open it with, and which one the chat is on). The model's view leaves out browser and computer sessions on machines listed as offline, and says how many it left out; Code Mode still receives every record.
  - computer_open and browser_open with a Connected Machine placement the chat is not on move the chat there first, exactly as sandbox_swap would, instead of failing and asking for a separate swap, and the result says the chat moved. A personal machine whose owner has not allowed the chat yet shows the card to allow that machine in the same call. An open that names a Connected Machine placement runs in model order with the other calls of a response, like sandbox_swap; other opens still run in parallel.
  - tool_search loads a tool by its exact name without the server prefix (`sandboxes_list` loads `opengeni__sandboxes_list`). When several servers share that name, Opengeni's own tool (else the first) loads and the others are listed as suggestions.
  - An agent's swap and machine list through the API act for the person who started its turn when it moves or lists its own chat, as sandbox_swap and sandboxes_list do, so that person's Only me machines are in reach. Repointing another chat it may control works as before. An agent attempt may list its own chat's machines with the session read permission sandboxes_list needs.
  - Moving a chat to a machine that has not reported its workspace root (or with an invalid working directory) is a typed refusal from the swap API, not a 500.
  - A computer or browser request while the chat's current machine is offline or no longer usable is a 409 that says so, not a 500. Asking for another machine in that state gets the wrong-placement answer.

- db28f4f: A GitHub App created from Opengeni's manifest now sends its webhooks to `OPENGENI_WEBHOOK_BASE_URL` when that is set, instead of the console's address. Deployments whose console is reachable only on a private network previously got an App whose webhook GitHub couldn't reach, so GitHub event triggers never fired until the webhook URL was fixed by hand.
- 5b9feb9: A meeting recorded with computer or tab audio now names its microphone after the person recording. Each new transcript version gives the microphone speaker the owner's person in the speaker directory, added for them if they have none, as "It's me" does, with `source: "track"` and no confidence, so it doesn't read as a voice suggestion. A name someone gave that speaker carries over through every later version instead (before, one that had already carried over once could be replaced), and a microphone alone stays diarized as Speaker 1, 2…. The naming enrolls nobody's voice: it gives no agreement, and an unconfirmed `track` speaker never teaches a voiceprint. Starting such a recording adds the owner to the directory, so the live preview shows the microphone under the owner's name to everyone watching (the person recording sees their own) and the computer or tab audio as "Others". New exports: `recordingMicrophoneIsOwner` (contracts), `ownerLiveLaneName` (react), `workspaceMemberDisplayName` and the `TrackSpeaker` type (db); `MeetingsListPage` and `RecorderPanel` take an optional `viewerName`, and `createRecording` an optional `ownerName`.
- 5769285: Meetings transcribe with a model the workspace can use. When nothing names a model, a meeting runs the deployment's default if this workspace can use it, else the first model in the provider order that serves meetings and is usable here, so a workspace signed in to a ChatGPT or SuperGrok subscription, or holding its own key, no longer fails with "No transcription provider is connected". `meetingModelFor` resolves it, and `GET …/recording-models` reports it as `default`.
- 57cfc37: Embedded meetings are transcribed in the workspace's meeting language. `GET …/recording-models` now returns the workspace's `language` (null detects), and the meetings list's recorder starts on it when the host passes no `defaultLanguage`. Until it is known, starting a meeting names no language, so the server uses the workspace's. Before, an embedding that passed no language asked every meeting to detect it, which overrode the workspace setting and could return Norwegian as Danish or Swedish.
- e4eaded: The runtime database password can now be rotated without restarting pods or failing requests and turns. New optional settings `OPENGENI_DATABASE_PASSWORD_FILE` and `OPENGENI_DATABASE_PREVIOUS_PASSWORD_FILE` name files with the runtime login's current and previous password. Every pool that logs in as the runtime role (the API and worker pools, the session-list LISTEN connection, the managed-auth pool and the runtime CLIs) re-reads them on each new connection, starts on the previous password and switches to the current one after a single refused login (SQLSTATE `28P01`). A pool query or transaction start refused with `28P01` is retried on the newly selected password, only while another distinct password exists and at most once per password. With a single password a refused login still fails fast, and unset or missing files keep today's behavior: the password in `OPENGENI_DATABASE_URL`. `createDb` accepts the same files as `passwordFiles` (with `databasePasswordFileOptions(settings)`) and reports content-free `onCredentialEvent` events; embedders that do not pass them are unaffected. The Helm chart's new `runtimeDatabasePasswordFiles.enabled` mounts the optional runtime Secret keys `OPENGENI_DATABASE_PASSWORD` and `OPENGENI_DATABASE_PREVIOUS_PASSWORD` as files into the api, worker-control and worker-turns pods. See docs/deployment.md, "Rotating the runtime database password".
- 54c2f9e: A session with full access now reaches a chat in another workspace of the person who gave it with the ordinary session tools: session_get, session_events, session_wait, session_send_message, session_steer, session_pause and session_resume take an optional workspaceId and run there as that person, through the same authority as admin_action_call. Without full access the tools say plainly that they reach only this workspace's chats; a chat that doesn't exist and a workspace the person can't use read the same. session_wait and session_steer now also serve sessionless callers (a sessionless steer is a human/API steer), and admin_actions_search also names reading, messaging or managing chats in another workspace with full access, so tool search finds it.

  Session tools also return each chat's canonical link (`chatUrl`), built from the deployment's web base URL (falling back to the public base URL) and the chat's own workspace: on every sessions_list row, session_get (including an agent's self read) and session_create's receipt facts. A chat in another workspace gets its link there. It is omitted when no base URL is configured.

- Updated dependencies [931325b]
- Updated dependencies [23e7e1e]
- Updated dependencies [d649005]
- Updated dependencies [5aa883b]
- Updated dependencies [f884a9b]
- Updated dependencies [a57cfa8]
- Updated dependencies [484a6ff]
- Updated dependencies [8a13aa9]
- Updated dependencies [9db3491]
- Updated dependencies [4488c59]
- Updated dependencies [5a48fe7]
- Updated dependencies [3ee89da]
- Updated dependencies [2408444]
- Updated dependencies [2a181e7]
- Updated dependencies [f6298be]
- Updated dependencies [58d272f]
- Updated dependencies [3708369]
- Updated dependencies [38f5eb2]
- Updated dependencies [4024f23]
- Updated dependencies [57e4bee]
- Updated dependencies [bed99c5]
- Updated dependencies [bd8e4b4]
- Updated dependencies [a345601]
- Updated dependencies [0b76a0a]
- Updated dependencies [801743c]
- Updated dependencies [b85edfc]
- Updated dependencies [d562814]
- Updated dependencies [01188c9]
- Updated dependencies [7ba1be6]
- Updated dependencies [995c16f]
- Updated dependencies [53e1fe5]
- Updated dependencies [db28f4f]
- Updated dependencies [f0e8083]
- Updated dependencies [f721495]
- Updated dependencies [3532517]
- Updated dependencies [d30a243]
- Updated dependencies [659f5a4]
- Updated dependencies [5b9feb9]
- Updated dependencies [de7087a]
- Updated dependencies [cb15454]
- Updated dependencies [1e015c1]
- Updated dependencies [a8b429e]
- Updated dependencies [5769285]
- Updated dependencies [57cfc37]
- Updated dependencies [f20b8fb]
- Updated dependencies [96502c5]
- Updated dependencies [e74e3db]
- Updated dependencies [1ed80fb]
- Updated dependencies [51915c3]
- Updated dependencies [d3d8ccf]
- Updated dependencies [cf22870]
- Updated dependencies [1d2b021]
- Updated dependencies [82a9da9]
- Updated dependencies [5f332c1]
- Updated dependencies [3cd4985]
- Updated dependencies [fd43805]
- Updated dependencies [47a0e5b]
- Updated dependencies [bd71666]
- Updated dependencies [ba4c9dc]
- Updated dependencies [e4eaded]
- Updated dependencies [24b71c6]
- Updated dependencies [50989e2]
- Updated dependencies [47a0e5b]
- Updated dependencies [7f9c06b]
- Updated dependencies [1320698]
- Updated dependencies [54c2f9e]
- Updated dependencies [936d9e0]
- Updated dependencies [4651b0d]
- Updated dependencies [616950d]
- Updated dependencies [f5b8289]
- Updated dependencies [7a02989]
- Updated dependencies [b833bfc]
- Updated dependencies [30b9cd2]
  - @opengeni/contracts@5.4.0
  - @opengeni/config@5.4.0
  - @opengeni/db@5.4.0
  - @opengeni/core@5.4.0
  - @opengeni/runtime@5.4.0
  - @opengeni/network@5.4.0
  - @opengeni/codemode@5.4.0
  - @opengeni/interaction@5.4.0
  - @opengeni/capabilities@5.4.0
  - @opengeni/github@5.4.0
  - @opengeni/observability@5.4.0
  - @opengeni/vaults@5.4.0
  - @opengeni/vaults-bitwarden@5.4.0
  - @opengeni/vaults-keeper@5.4.0
  - @opengeni/vaults-protonpass@5.4.0
  - @opengeni/storage@5.4.0
  - @opengeni/artifact-tool@5.4.0
  - @opengeni/codex@5.4.0
  - @opengeni/documents@5.4.0
  - @opengeni/events@5.4.0
  - @opengeni/tool-gateway@5.4.0
  - @opengeni/vaults-onepassword@5.4.0
  - @opengeni/xai-subscription@5.4.0
  - @opengeni/agent-proto@5.4.0

## 5.3.1

### Minor Changes

- e3782bb: Automation templates and a "This workspace" event source.

  - **Templates.** A template is where a new automation starts: its message, a schedule without a time zone, and event triggers that name a kind of source. Using one opens the ordinary form filled in; nothing is created until the person saves. `@opengeni/react/automations` ships built-in templates (`builtinAutomationTemplates(t)`, including "Meeting notes"), and `AutomationsPanel` takes `templates` (the host's own), `workspaceTemplates` (offer and save the workspace's saved templates, on by default) and `workspaceEvents` (offer this workspace's own events as a source, off by default). The new-automation view offers "Start from scratch", the host's templates and the saved ones; an automation's menu has "Save as template". `useEventSourceStandIns`, `AutomationTemplateList`, `AutomationTemplateTile` and `AutomationTemplateDialog` are exported for hosts that build their own.
  - **Saved templates.** Workspaces keep the templates their people save: `GET`/`POST /v1/workspaces/:workspaceId/automation-templates` and `PATCH`/`DELETE …/:templateId`, with `listAutomationTemplates`, `createAutomationTemplate`, `updateAutomationTemplate` and `deleteAutomationTemplate` in the SDK. Reading needs `scheduled_tasks:run`, saving needs `scheduled_tasks:manage`; whoever saved a template and workspace admins can rename or delete it (`viewerAccess`). A workspace keeps up to 200; saving more returns 409.
  - **"This workspace" source.** `createEventSource({ kind: "workspace" })` creates the caller's own source for the workspace's recording events (`recording.started`, `recording.finished`, `recording.transcript.ready` and the rest). It reads under the owner's row security, so a trigger only sees the meetings its owner may open.

- f3d19a2: Bitwarden and Vaultwarden connect directly, like the other password managers. A new package, `@opengeni/vaults-bitwarden`, talks to the server's client API with the account's personal API key and decrypts items itself, so connecting needs only the server address, the API key and the master password, entered once. No bridge program or Bitwarden CLI runs anywhere, and nothing has to be unlocked by hand. Opengeni stores the API key, the server's addresses and the account's user key; the master password is used during setup and never stored. Works with Bitwarden Cloud (US and EU), self-hosted Bitwarden and Vaultwarden.

  The account sees My vault and every organization collection it belongs to, each as its own vault, read-only where the collection is. A hide-passwords collection allows plain fields but refuses passwords, one-time passwords and files. Values are read live on every use and never cached. Writes create logins and notes, patch fields and move items to Bitwarden's trash, and a write that raced another client is a conflict instead of an overwrite.

  Breaking for Bitwarden connections only: the Bitwarden credential is now `{ provider: "bitwarden", serverUrl, clientId, clientSecret, masterPassword }`, Bitwarden is no longer a remote provider on the signed `opengeni.vault.v1` protocol (`VaultProviderWireProvider` is `"external"` only), and a connection saved with the old bridge settings reports that it must be removed and connected again. The bridge package is gone. The shared provider operation helpers Keeper and Proton Pass used now live in `@opengeni/vaults`.

- 21e7ecf: Feedback can now carry where it came from and what the person saw. `createFeedback` accepts an optional `context` (source, how it was opened, app version and build, OS, device model, the screen in view, locale, time zone and up to ten recent errors) and up to three JPEG or PNG `screenshots` of at most 3 MiB each. Screenshots are stored in object storage under create-only, content-addressed keys, so an identical retry stores nothing new, and returned feedback lists each one's index, type, size and SHA-256. The author can read an image with `GET /v1/workspaces/:workspaceId/feedback/:feedbackId/screenshots/:index`. In the phone app, shaking the phone opens Send feedback with a screenshot of the current screen (removable before sending); reports wait on the phone and retry until the server accepts them, and Settings has a Send feedback row and a Shake to send feedback toggle.
- f9f0607: Event sources that need no setting up are ready to use. An MCP server the person is signed in to that offers events, a Gmail account they connected and "This workspace" are listed by `GET /v1/workspaces/:workspaceId/event-sources/ready` (`client.listReadyEventSources`) with a key such as `mcp-server:<serverId>`, `gmail:<connectionId>` or `workspace`. A trigger's `sourceId` can be that key: saving adds the person's own source behind it, or reuses the one they have. Agents see them under `readyToAdd` in `event_sources_list` and can set up an automation on one without anyone adding a source first. `AutomationsPanel` and the web app's form offer them in the source picker; `useEventSourceStandIns` takes `readySources`, and stand-in ids are now the ready keys.
- 119f33d: Add independently gated Microsoft Teams agent tools and linked Teams conversations, with durable admission and delivery, private-message authority checks, and workspace setup APIs. Both integrations remain disabled by default.

### Patch Changes

- c8ddf55: A browser or computer action batch that legitimately runs longer than a minute (for example waiting for an upload, filling a field, pressing Enter and then waiting up to 90 seconds for a reply) now completes and returns its normal receipt instead of failing with "The workspace is temporarily unavailable". Each action request gets a deadline derived from its own declared waits: the sum of each action's longest wait, plus the settle after page input, plus a fixed margin. It is never less than the previous one minute and never more than 20 minutes. Every layer that carries the request honours that deadline: the API's controller request on every transport, the Connected Machine runner (whose cap rises from 15 to 20 minutes) and its reply timer, the socket idle timers of the API-to-controller and tool-to-API requests, and the API and browser controller servers, which no longer apply their idle timeout to a running action. A request that still outlives its deadline (or an older runner's 15-minute cap) is not retried and returns `504 action_timeout`, telling the agent that the action may still be running and to check the page or window before doing anything again. `@opengeni/contracts` exports the shared wait and settle bounds and `browserActionDeadlineMs` / `computerActionDeadlineMs`.
- e7f5d38: A new chat that starts with a file attached now reuses the cached prompt of a chat without one. Before, a turn with a file added an "Attached files" section to the system instructions and the sandbox's mount policy and filesystem layout listed the file, so the whole request missed the provider's prompt cache. The instructions no longer depend on the turn's files; that guidance now ends the turn's attachment notice, after history. Uploads completed without a client sha256 now get one computed from the stored bytes (files up to 20 MiB), so an image uploaded through the plain REST flow reaches the model inline like an SDK upload instead of only as a mounted file.
- 75dcbac: Batch concurrently pending command-completion lookups for the same runner process using the existing inventory classifier. This reduces database round trips for completion bursts without caching authority, changing collector concurrency, or suppressing retries for exits that race background adoption. Notification receipts and output custody are unchanged.
- f6f112a: Saving a browser recording now works when the browser runs on a machine with a slow link to storage. Previously a save waited for the whole recording to upload inside one request; anything that took longer than a minute failed, and every retry started the upload from scratch.

  The browser host now uploads the recording in the background. A save waits up to 45 seconds and then answers `202` with `retryAfterMs`. Repeating the save with the same `operationId` joins the upload that is already running. The SDK's `saveBrowserRecording` repeats the request until the save completes, or until its signal aborts.

  Staged recording objects are scheduled for deletion on a durable deadline, so a save that is never repeated leaves nothing behind. Controllers that predate background uploads are still waited on in a single request.

- 2dc5e41: An agent's browser recording is now a recording, so it is stored, owned, shared and deleted like any other. Saving one makes a recording whose purpose is `browser`, with one video track from the browser tab whose chunk is the frame bundle the browser host uploads. The worker encodes the MP4 and its action log in the background instead of the API encoding it inside the save request, then the save copies both into the chat's files and publishes the video as before. While the video is being made, the save answers 202 with `state: "encoding"`, and the SDK keeps repeating it as it does while uploading. The recording follows the chat: a private chat's recording is its owner's and private; a shared chat's belongs to the person the agent acts for. Meeting lists show meetings only, and browser recordings have no transcripts. A recording's tracks now say their `kind` (`audio` or `video`) and, for a video, its size and frame count; a recording says its `purpose` and, if its video failed, an `errorCode`. Migration 0945 adds the columns.
- 62595d1: `/v1/config/client` now reports `auth.emailVerificationRequired` from the same setting the server enforces (`OPENGENI_MANAGED_AUTH_REQUIRE_EMAIL_VERIFICATION`, defaulting to required outside local). A managed deployment that turns verification off no longer tells new people that a verification link was sent when none is.
- d6c7c4a: The agent now continues on its own after a person finishes setting up a capability from the agent's connect or add-credentials card, instead of waiting for them to say they are done. After setup is verified, the shared chat cards (and the OAuth return handlers) call the new `POST /v1/workspaces/:workspaceId/sessions/:sessionId/capability-continuations` endpoint (`client.continueAfterCapabilitySetup`). The API records one immediate `capability_setup_completed` internal update per card, and only when the capability is now usable in that chat, nobody has written since the card, and the caller is the person whose request it was. The agent sees one short internal update saying the setup is finished and its tools are available. Failed or cancelled setup sends nothing.

  `SessionConversation` and `OpenGeniChat` now render the shared connect card for the agent's OAuth capability requests with no host code, when the person's grant allows every setup step; otherwise the card says the integration can't be connected from here instead of showing a dead end. The session proxy reports a new `chatConnections` client-config field (`false` when its `createSession` hook owns chat tools), and `timelineProps.renderAuthNeeded` still takes precedence.

- 41bff65: Event source routing keeps no provider identity. The route table has no tenant RLS, so a GitHub route is now keyed by an HMAC of the installation under a secret derived from the deployment's encryption key, and Slack and Gmail sources need no route at all: Slack callbacks already arrive resolved to their workspace and Gmail is read, not delivered. Migration 0941 removes the old plain routes; adding a GitHub source again recomputes its routes. The GitHub binding writers take the route secret as `eventRouteSecret` (`eventRouteSecret(settings)` from `@opengeni/core`). A deployment without `OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY` can't add a GitHub source.
- 92d7a2e: Reuse one fresh tenant-scoped public metadata read for the HTTP model catalog, removing redundant transaction setup without caching authorization or provider readiness.
- 627b2f1: Google Calendar can now be connected from the chat or the Capabilities page, like Gmail: each person connects their own calendar with the deployment's existing Google sign-in app, and the agent can list events in a time range, read one event, check free/busy times, and create, move or delete events. Changes ask first by default, guests are emailed only when asked, and every answer uses the calendar's own time zone. Operators enable it with `OPENGENI_GOOGLE_CALENDAR_ENABLED=true` after enabling the Google Calendar API and adding the `calendar.calendarlist.readonly`, `calendar.events` and `calendar.freebusy` scopes to their Google consent screen.
- 826b002: Agents can find and read recorded meetings with two new first-party tools. `meetings_search` finds the meetings the person can see by words said or in the title, a named speaker, a start-time range or a product's reference, newest first, with each meeting's speakers and the transcript lines that matched. `meeting_read` reads one meeting's details and its transcript as speaker-named, timestamped lines with names and corrections applied, in parts or for a stretch such as 12:00 to 15:00, and reads the live preview while a meeting is still being recorded. Both are searchable (deferred) tools in the knowledge group and need `sessions:read`. The recordings list in the API and SDK also gains `person`, `startedFrom` and `startedTo` filters.
- d6c7c4a: New `connections:personal` permission: connect your own accounts and use them in your own chats without administering the workspace. It allows creating, listing and removing only the caller's own (personal) connections, signing in to one's own account through Connect, and turning a reviewed catalog OAuth integration on for personal accounts when it is not on yet (create-only, subject-scoped, no credentials or config, within the organization integration policy). It never covers custom MCP servers, shared or workspace connections, other people's connections, or disabling or reconfiguring integrations. `connections:write` includes it, so existing roles, keys and organization key policies keep their meaning, and workspace Members can now turn such an integration on for their own accounts. Once on, the integration is visible to the workspace's other members as optional; each must connect their own account.

  Organizations can reserve this for admins with the new `personalIntegrationSetup` integration policy setting (`members` by default, `admins`), also in Organization settings → Integrations (migration 0974).

  Embeds: per-user workspaces now get `connections:personal` by default, and the new `identities` option (`"per_user"` or `"shared"`) on the `Opengeni` facade and `createWorkspaceIdResolver` decides it for tenant workspaces: `per_user` adds signed-in tenant users with it, `shared` keeps it off everywhere. `memberPermissions` still overrides both. The shared connect card and the stock conversation's in-chat connect decision use the new `personalIntegrationSetupAccess` helper from `@opengeni/contracts/personal-integration-setup`, offering only a personal connection when that is all the person may do.

- e5446f1: Recordings can tell speakers apart without the transcription model's help: the worker runs its own CPU diarizer (pyannote segmentation and CAM++ voice vectors on ONNX Runtime), chosen with `diarizer: "ours"` per request or in workspace recording settings, and used automatically when the model has no diarization.
- 83682c3: Meetings can recognize people by voice. It is off by default. When a workspace turns on `settings.recordings.voiceprints`, each diarized speaker's voice vector is kept with the transcript. People who agreed to be remembered get a voiceprint learned from the speakers named as them, and new transcripts suggest them by name with a confidence. The new routes are `PUT` and `DELETE /v1/workspaces/:workspaceId/recording-people/:personId/voice`. A member agrees with `self` consent, and someone from outside the workspace with `attested` consent. Turning the setting off forgets every voice. `PATCH …/speakers` takes `rejectSuggestions` to turn a suggestion down. The SDK adds `rememberRecordingPersonVoice` and `forgetRecordingPersonVoice`, `useRecordingPeople` adds `rememberVoice` and `forgetVoice`, and `useTranscript` adds `rejectSuggestion`.
- efd5e62: Repeating event triggers keep an automation running after its schedule's last run: a spent one-time date or an ended interval no longer pauses an automation that still listens for events (migration 0951). A blocked run's owner notice now says whether more runs follow from the automation's triggers too, so a finished run-once automation no longer claims it keeps trying. Blocker review facts carry the automation's event policy as `task.events`.
- 0383280: User messages can now carry the sender's IANA time zone (`timeZone`) on `user.message` events, steer requests, composer submits and the initial message of a new session. The server validates the name, freezes it with the accepted turn, and the agent sees the sender's local time first, for example `[Message sent Sunday 2026-10-25 09:08 Europe/Oslo (08:08 UTC) by Ada]`. Messages without a zone render exactly as before. The zone is not part of a message's idempotency identity, so a retry that names another zone (or none) replays the original message. Published Sites forward their viewer's zone the same way.

  The SDK client fills the zone automatically on a person's device (browser, desktop app, React Native) from `Intl.DateTimeFormat().resolvedOptions().timeZone` when the caller did not pass one. Server-side callers never attach their own zone. Pass `messageTimeZone: false` in the client options to opt out. When an older server rejects the field, the client retries the message once without it.

  Schedules an agent creates or edits without a `timeZone` now use the zone of the message that asked for them instead of UTC (or, in a turn no person's message started, the chat's latest message that had a zone); an edited schedule keeps its current zone, and UTC applies only when there is neither. The create and update receipts report the zone that was used (`facts.scheduleTimeZone`). Requests from people and schedules that name a zone are unchanged.

- 1a7c434: An answer the agent gives before waiting is now shown exactly as written. `wait_for_input` takes a `reply` argument that becomes the agent's message, and agents are told to use it whenever the turn answers someone. Before, Claude Opus 5.5 and Sonnet 5.5 returned an answer written just before the wait as a progress update, so people saw only a one-paragraph summary of it, without its images or tables.
- 1e30d5c: Reuse the verified workspace account when client config checks subscription-backed voice readiness, avoiding redundant workspace hydration while retaining fresh provider checks.
- 286058a: New optional `OPENGENI_WEBHOOK_BASE_URL`: the public address other services send webhooks to, when it is not `OPENGENI_PUBLIC_BASE_URL`. Event source webhook URLs, the GitHub App's webhook URL and MCP Events callback URLs use it, so a deployment whose console is reachable only on a private network can publish just the signed webhook paths at another address. Unset, everything uses `OPENGENI_PUBLIC_BASE_URL` as before.
- 7c02dbd: Windows computer use can type into and click the app it just opened. Before input, the Windows backend brings the target window to the front itself: it dismisses Start or Search if one of them holds the foreground, restores a minimized window, activates it while attached to the foreground thread, and as a last resort clicks the window's own title bar. Only when all of that fails does it refuse, naming the window that kept the front, and none of the action's input is sent. After keyboard input the foreground goes back to the window that had it, as CUA itself does. After a click the clicked window deliberately stays in front, unlike CUA, so a menu or popup the click opened is not closed. Nothing is given back to a dismissed Start or Search, the desktop or the taskbar. A Windows "window was not in front" error from CUA is reported as retryable with nothing sent only when CUA says no input was sent; after a click CUA already sent, it is an unknown outcome to check before acting again.

  The Windows CUA tool catalog is regenerated from the bundled CUA 0.37 driver, so the native `cua_*` tools no longer fail with "CUA tool schema differs from this release". Each generated catalog now records the CUA version it came from, and a test fails unless every catalog names the `@trycua/cua-driver` version browserd pins.

  `computer_open` accepts `includeScreenshot`, like `browser_open`: the result then also carries a still image of the screen with its frame id and pixel size. With several screens it captures the one the computer works in, else the focused one or the one showing the focused window, and it returns no image when the screen changed while it was captured.

  A rejected computer session request body now names the first rejected field, for example `invalid request body: expectedFrameId: pointer action frameId must match expectedFrameId`.

- Updated dependencies [c8ddf55]
- Updated dependencies [de7e142]
- Updated dependencies [e0b3ccf]
- Updated dependencies [1988e97]
- Updated dependencies [0676499]
- Updated dependencies [4b3f4b7]
- Updated dependencies [e7f5d38]
- Updated dependencies [e3782bb]
- Updated dependencies [e1838ff]
- Updated dependencies [ce72530]
- Updated dependencies [4c6bf32]
- Updated dependencies [f3d19a2]
- Updated dependencies [f6f112a]
- Updated dependencies [2dc5e41]
- Updated dependencies [2ae88c7]
- Updated dependencies [9f6cab2]
- Updated dependencies [6f6c356]
- Updated dependencies [d502ba3]
- Updated dependencies [6e50f56]
- Updated dependencies [8b08c70]
- Updated dependencies [7023400]
- Updated dependencies [cccd692]
- Updated dependencies [3e52c3c]
- Updated dependencies [7ccc761]
- Updated dependencies [f8ed9e5]
- Updated dependencies [22cfb09]
- Updated dependencies [a59ecc1]
- Updated dependencies [226bb1d]
- Updated dependencies [3fa5c6e]
- Updated dependencies [d6c7c4a]
- Updated dependencies [bbc8f6d]
- Updated dependencies [392db50]
- Updated dependencies [f6f3ed1]
- Updated dependencies [31bca3c]
- Updated dependencies [41bff65]
- Updated dependencies [6acfbd3]
- Updated dependencies [21e7ecf]
- Updated dependencies [5c4cf54]
- Updated dependencies [627b2f1]
- Updated dependencies [0854838]
- Updated dependencies [2c34440]
- Updated dependencies [ae5963e]
- Updated dependencies [c307566]
- Updated dependencies [8bd2c99]
- Updated dependencies [e9dae07]
- Updated dependencies [1cac78f]
- Updated dependencies [826b002]
- Updated dependencies [4998a79]
- Updated dependencies [baf128f]
- Updated dependencies [4695d41]
- Updated dependencies [1ac6e9d]
- Updated dependencies [d6c7c4a]
- Updated dependencies [fa00bb2]
- Updated dependencies [e0f94c2]
- Updated dependencies [f9f0607]
- Updated dependencies [a42a3b5]
- Updated dependencies [cc319f3]
- Updated dependencies [986d7e0]
- Updated dependencies [3b1d8c1]
- Updated dependencies [3c486ea]
- Updated dependencies [7d419e2]
- Updated dependencies [e5446f1]
- Updated dependencies [83682c3]
- Updated dependencies [efd5e62]
- Updated dependencies [67f9ca6]
- Updated dependencies [2b72f7c]
- Updated dependencies [48cb71a]
- Updated dependencies [a5e68e4]
- Updated dependencies [a6f6c56]
- Updated dependencies [a9809ee]
- Updated dependencies [acac580]
- Updated dependencies [eafdd84]
- Updated dependencies [f3d19a2]
- Updated dependencies [31c3308]
- Updated dependencies [e509f04]
- Updated dependencies [34f54fe]
- Updated dependencies [4e44f04]
- Updated dependencies [7c9904b]
- Updated dependencies [119f33d]
- Updated dependencies [c194abb]
- Updated dependencies [19d9791]
- Updated dependencies [c665cd4]
- Updated dependencies [0383280]
- Updated dependencies [1a7c434]
- Updated dependencies [1e30d5c]
- Updated dependencies [286058a]
- Updated dependencies [7c02dbd]
  - @opengeni/contracts@5.3.0
  - @opengeni/runtime@5.3.0
  - @opengeni/observability@5.3.0
  - @opengeni/db@5.3.0
  - @opengeni/config@5.3.0
  - @opengeni/core@5.3.0
  - @opengeni/network@5.3.0
  - @opengeni/vaults-bitwarden@5.3.0
  - @opengeni/vaults@5.3.0
  - @opengeni/vaults-keeper@5.3.0
  - @opengeni/vaults-protonpass@5.3.0
  - @opengeni/vaults-onepassword@5.3.0
  - @opengeni/capabilities@5.3.0
  - @opengeni/events@5.3.0
  - @opengeni/artifact-tool@5.3.0
  - @opengeni/codemode@5.3.0
  - @opengeni/codex@5.3.0
  - @opengeni/documents@5.3.0
  - @opengeni/github@5.3.0
  - @opengeni/interaction@5.3.0
  - @opengeni/storage@5.3.0
  - @opengeni/tool-gateway@5.3.0
  - @opengeni/xai-subscription@5.3.0
  - @opengeni/agent-proto@5.3.0

## 5.2.1

### Patch Changes

- ce2b092: Ending a browser or Desktop that is still running on a Connected Machine its task has since moved away from now ends it in one call: the move is recorded, its controller is stopped on the former machine, and the end completes. Previously the first End failed with "belonged to a previous task placement and was retired" and left it lost, and only a second End finished it.
- Updated dependencies [e1126c2]
- Updated dependencies [fb72b9d]
- Updated dependencies [9413acc]
  - @opengeni/codex@5.2.0
  - @opengeni/db@5.2.0
  - @opengeni/contracts@5.2.0
  - @opengeni/core@5.2.0
  - @opengeni/config@5.2.0
  - @opengeni/runtime@5.2.0
  - @opengeni/documents@5.2.0
  - @opengeni/events@5.2.0
  - @opengeni/artifact-tool@5.2.0
  - @opengeni/capabilities@5.2.0
  - @opengeni/codemode@5.2.0
  - @opengeni/github@5.2.0
  - @opengeni/interaction@5.2.0
  - @opengeni/observability@5.2.0
  - @opengeni/storage@5.2.0
  - @opengeni/tool-gateway@5.2.0
  - @opengeni/vaults@5.2.0
  - @opengeni/vaults-keeper@5.2.0
  - @opengeni/vaults-onepassword@5.2.0
  - @opengeni/vaults-protonpass@5.2.0
  - @opengeni/agent-proto@5.2.0
  - @opengeni/network@5.2.0
  - @opengeni/xai-subscription@5.2.0

## 5.1.2

### Patch Changes

- Updated dependencies [4e1a73f]
- Updated dependencies [442354f]
  - @opengeni/db@5.1.0
  - @opengeni/runtime@5.1.0
  - @opengeni/core@5.1.0
  - @opengeni/documents@5.1.0
  - @opengeni/events@5.1.0
  - @opengeni/codemode@5.1.0
  - @opengeni/agent-proto@5.1.0
  - @opengeni/artifact-tool@5.1.0
  - @opengeni/capabilities@5.1.0
  - @opengeni/codex@5.1.0
  - @opengeni/config@5.1.0
  - @opengeni/contracts@5.1.0
  - @opengeni/github@5.1.0
  - @opengeni/interaction@5.1.0
  - @opengeni/network@5.1.0
  - @opengeni/observability@5.1.0
  - @opengeni/storage@5.1.0
  - @opengeni/tool-gateway@5.1.0
  - @opengeni/vaults@5.1.0
  - @opengeni/vaults-keeper@5.1.0
  - @opengeni/vaults-onepassword@5.1.0
  - @opengeni/vaults-protonpass@5.1.0
  - @opengeni/xai-subscription@5.1.0

## 5.0.2

### Minor Changes

- 487bd43: External users have an inbox. A product's own users (external actors resolved through its organization key) now receive their sessions' questions, approvals, paused goals and agent notifications in an Opengeni inbox, as members do, and `notify_user` delivers to them instead of reporting `no_human_recipient`. `createSessionProxyHandler` relays the user's own inbox: `GET /v1/inbox` and `PATCH /v1/inbox/items/{id}` limited to the resolved workspace, and `GET`/`PUT /v1/inbox/settings`, so the stock app shows it behind a product's sign-in. `PATCH /v1/inbox/items/{id}` accepts `workspaceId` to act only on an item in that workspace. Phone pushes still need an Opengeni native-app sign-in.
- 171cdb7: Organization owners and admins can turn Personal workspaces off under Security & data. Off hides them from the workspace switcher and landing, refuses new chats and schedules there, and routes Slack direct messages to a shared workspace; each person's machines, browsers and vaults keep working from shared workspaces, and existing chats stay reachable.

### Patch Changes

- 93bd89d: Chrome profiles on a personal or organization-wide Connected Machine now appear and open in every workspace where that machine can be used, not only the workspace it was enrolled in. Browser and computer sessions record which workspace their profile is stored in, keep using that exact profile, and end when its Chrome restarts. Deleting the workspace a profile is stored in is never blocked by sessions elsewhere that used it. Ending a browser or computer session in a Chrome profile always succeeds: when the profile is disconnected, has restarted, is gone or can no longer be reached from the session's workspace, the end completes in the control plane instead of failing with not found.
- b872089: Continuing another member's waiting work now also requires that the machine owner can control that chat, the same session authorization every other chat route applies.
- ca3f931: Workspace control events now reach a reader only for chats that reader can see; a cursor-only frame keeps hidden events from stalling the reader. Session start notices accept machinesEnabled so viewers without machine access never request the machine list.
- Updated dependencies [93bd89d]
- Updated dependencies [b331283]
- Updated dependencies [ca3f931]
- Updated dependencies [960ae8d]
- Updated dependencies [487bd43]
- Updated dependencies [3f6fd05]
- Updated dependencies [a9d20b3]
- Updated dependencies [2ffad67]
- Updated dependencies [6d29c01]
- Updated dependencies [217ed52]
  - @opengeni/db@5.0.0
  - @opengeni/runtime@5.0.0
  - @opengeni/events@5.0.0
  - @opengeni/contracts@5.0.0
  - @opengeni/core@5.0.0
  - @opengeni/documents@5.0.0
  - @opengeni/codemode@5.0.0
  - @opengeni/artifact-tool@5.0.0
  - @opengeni/capabilities@5.0.0
  - @opengeni/codex@5.0.0
  - @opengeni/config@5.0.0
  - @opengeni/github@5.0.0
  - @opengeni/interaction@5.0.0
  - @opengeni/observability@5.0.0
  - @opengeni/storage@5.0.0
  - @opengeni/tool-gateway@5.0.0
  - @opengeni/vaults@5.0.0
  - @opengeni/vaults-keeper@5.0.0
  - @opengeni/vaults-onepassword@5.0.0
  - @opengeni/vaults-protonpass@5.0.0
  - @opengeni/agent-proto@5.0.0
  - @opengeni/network@5.0.0
  - @opengeni/xai-subscription@5.0.0

## 4.8.0

### Patch Changes

- b0d752d: Batch artifact-list source-session authorization reads within existing response windows, while preserving per-source host authorization and a separate post-host visibility check.
- Updated dependencies [b0d752d]
- Updated dependencies [85fb89e]
- Updated dependencies [e4712be]
- Updated dependencies [238c599]
  - @opengeni/db@4.8.0
  - @opengeni/core@4.8.0
  - @opengeni/contracts@4.8.0
  - @opengeni/runtime@4.8.0
  - @opengeni/documents@4.8.0
  - @opengeni/events@4.8.0
  - @opengeni/codemode@4.8.0
  - @opengeni/artifact-tool@4.8.0
  - @opengeni/capabilities@4.8.0
  - @opengeni/codex@4.8.0
  - @opengeni/config@4.8.0
  - @opengeni/github@4.8.0
  - @opengeni/interaction@4.8.0
  - @opengeni/observability@4.8.0
  - @opengeni/storage@4.8.0
  - @opengeni/tool-gateway@4.8.0
  - @opengeni/vaults@4.8.0
  - @opengeni/vaults-keeper@4.8.0
  - @opengeni/vaults-onepassword@4.8.0
  - @opengeni/vaults-protonpass@4.8.0
  - @opengeni/agent-proto@4.8.0
  - @opengeni/network@4.8.0
  - @opengeni/xai-subscription@4.8.0

## 4.7.2

### Patch Changes

- 8301382: A sub-session's question can now be answered by the person or by the parent agent, and the first answer wins. The parent's `child_requires_action` notice now carries each question's id, kind, prompt and option ids and labels (never secret specs), so the parent can answer with `session_human_input_respond` without reading the sub-session's history. The notice now also wakes an idle parent that has no goal. An agent whose answer arrives after someone else's gets `outcome: "unchanged"` with `alreadyAnswered: true`, who answered, and a warning not to answer again; before, it got a success-looking `replayed` result. The `user.humanInputResponse` event records whether a person, API key, agent or the system answered. The agent instructions and the `request_human_input` and `session_human_input_respond` descriptions now say that a parent answers when it can from its task context, leaves questions only a person can answer (decisions, preferences, credentials, approvals) to the person, and never answers on the person's behalf. The conversation now says "Agent answered" instead of "You answered" when an agent gave the answer.
- Updated dependencies [c6499fc]
- Updated dependencies [9efd9b3]
- Updated dependencies [a6a1dac]
- Updated dependencies [106b430]
- Updated dependencies [7892bb5]
- Updated dependencies [8301382]
- Updated dependencies [61ec823]
- Updated dependencies [b3fc68b]
  - @opengeni/runtime@4.7.2
  - @opengeni/contracts@4.7.2
  - @opengeni/db@4.7.2
  - @opengeni/codemode@4.7.2
  - @opengeni/vaults-onepassword@4.7.2
  - @opengeni/core@4.7.2
  - @opengeni/artifact-tool@4.7.2
  - @opengeni/capabilities@4.7.2
  - @opengeni/codex@4.7.2
  - @opengeni/config@4.7.2
  - @opengeni/documents@4.7.2
  - @opengeni/events@4.7.2
  - @opengeni/github@4.7.2
  - @opengeni/interaction@4.7.2
  - @opengeni/observability@4.7.2
  - @opengeni/storage@4.7.2
  - @opengeni/tool-gateway@4.7.2
  - @opengeni/vaults@4.7.2
  - @opengeni/vaults-keeper@4.7.2
  - @opengeni/vaults-protonpass@4.7.2
  - @opengeni/agent-proto@4.7.2
  - @opengeni/network@4.7.2
  - @opengeni/xai-subscription@4.7.2

## 4.7.1

### Patch Changes

- Updated dependencies [2138bba]
  - @opengeni/db@4.7.1
  - @opengeni/core@4.7.1
  - @opengeni/documents@4.7.1
  - @opengeni/events@4.7.1
  - @opengeni/agent-proto@4.7.1
  - @opengeni/artifact-tool@4.7.1
  - @opengeni/capabilities@4.7.1
  - @opengeni/codemode@4.7.1
  - @opengeni/codex@4.7.1
  - @opengeni/config@4.7.1
  - @opengeni/contracts@4.7.1
  - @opengeni/github@4.7.1
  - @opengeni/interaction@4.7.1
  - @opengeni/network@4.7.1
  - @opengeni/observability@4.7.1
  - @opengeni/runtime@4.7.1
  - @opengeni/storage@4.7.1
  - @opengeni/tool-gateway@4.7.1
  - @opengeni/vaults@4.7.1
  - @opengeni/vaults-keeper@4.7.1
  - @opengeni/vaults-onepassword@4.7.1
  - @opengeni/vaults-protonpass@4.7.1
  - @opengeni/xai-subscription@4.7.1

## 4.7.0

### Patch Changes

- Updated dependencies [bf88717]
- Updated dependencies [31ef5b7]
- Updated dependencies [31095f1]
- Updated dependencies [5e3fb3c]
- Updated dependencies [0e9e59e]
- Updated dependencies [afb32f5]
- Updated dependencies [1ea2039]
- Updated dependencies [7308de5]
- Updated dependencies [b8452ee]
  - @opengeni/runtime@4.7.0
  - @opengeni/db@4.7.0
  - @opengeni/config@4.7.0
  - @opengeni/core@4.7.0
  - @opengeni/contracts@4.7.0
  - @opengeni/documents@4.7.0
  - @opengeni/events@4.7.0
  - @opengeni/github@4.7.0
  - @opengeni/storage@4.7.0
  - @opengeni/artifact-tool@4.7.0
  - @opengeni/capabilities@4.7.0
  - @opengeni/codemode@4.7.0
  - @opengeni/codex@4.7.0
  - @opengeni/interaction@4.7.0
  - @opengeni/observability@4.7.0
  - @opengeni/tool-gateway@4.7.0
  - @opengeni/vaults@4.7.0
  - @opengeni/vaults-keeper@4.7.0
  - @opengeni/vaults-onepassword@4.7.0
  - @opengeni/vaults-protonpass@4.7.0
  - @opengeni/agent-proto@4.7.0
  - @opengeni/network@4.7.0
  - @opengeni/xai-subscription@4.7.0

## 4.6.1

### Patch Changes

- Updated dependencies [d0eb91c]
  - @opengeni/db@4.6.0
  - @opengeni/codemode@4.6.0
  - @opengeni/runtime@4.6.0
  - @opengeni/core@4.6.0
  - @opengeni/documents@4.6.0
  - @opengeni/events@4.6.0
  - @opengeni/agent-proto@4.6.0
  - @opengeni/artifact-tool@4.6.0
  - @opengeni/capabilities@4.6.0
  - @opengeni/codex@4.6.0
  - @opengeni/config@4.6.0
  - @opengeni/contracts@4.6.0
  - @opengeni/github@4.6.0
  - @opengeni/interaction@4.6.0
  - @opengeni/network@4.6.0
  - @opengeni/observability@4.6.0
  - @opengeni/storage@4.6.0
  - @opengeni/tool-gateway@4.6.0
  - @opengeni/vaults@4.6.0
  - @opengeni/vaults-keeper@4.6.0
  - @opengeni/vaults-onepassword@4.6.0
  - @opengeni/vaults-protonpass@4.6.0
  - @opengeni/xai-subscription@4.6.0

## 4.5.0

### Patch Changes

- af53167: A browser controller resource that is gone for good, such as an attached Chrome profile that reconnected under a new connection, now reaches the agent as a 409 with the controller's guidance ("open a new browser session") instead of a generic "temporarily unavailable, retry" that never succeeds.
- 65fc9ab: `sandbox_file_publish` is on the first model request, like the other harness control tools, so a task that hands the person a file no longer spends a tool search to find it. Its description is also shorter (about 20% fewer characters) and names the session's workspace instead of a fixed /workspace path.
- Updated dependencies [6c7b552]
- Updated dependencies [cfefee3]
- Updated dependencies [f838cb7]
- Updated dependencies [65fc9ab]
- Updated dependencies [e142b9e]
- Updated dependencies [1b8ca50]
- Updated dependencies [acbf24e]
- Updated dependencies [bce44cc]
- Updated dependencies [4e8a749]
- Updated dependencies [d0bc2d6]
- Updated dependencies [60e9756]
- Updated dependencies [51d84b7]
  - @opengeni/runtime@4.5.0
  - @opengeni/codemode@4.5.0
  - @opengeni/db@4.5.0
  - @opengeni/config@4.5.0
  - @opengeni/core@4.5.0
  - @opengeni/contracts@4.5.0
  - @opengeni/interaction@4.5.0
  - @opengeni/documents@4.5.0
  - @opengeni/events@4.5.0
  - @opengeni/github@4.5.0
  - @opengeni/storage@4.5.0
  - @opengeni/artifact-tool@4.5.0
  - @opengeni/capabilities@4.5.0
  - @opengeni/codex@4.5.0
  - @opengeni/observability@4.5.0
  - @opengeni/tool-gateway@4.5.0
  - @opengeni/vaults@4.5.0
  - @opengeni/vaults-keeper@4.5.0
  - @opengeni/vaults-onepassword@4.5.0
  - @opengeni/vaults-protonpass@4.5.0
  - @opengeni/agent-proto@4.5.0
  - @opengeni/network@4.5.0
  - @opengeni/xai-subscription@4.5.0

## 4.4.1

### Minor Changes

- e697879: Make Knowledge search eager for new configured sessions where search is already
  available, without changing existing sessions' saved tool selections. Reduce
  search schema overhead and default MCP searches to five results instead of 20.
  Model callers receive discovery cards with short snippets; use knowledge_get
  for full text, citation revision IDs and update versions. Codemode retains the
  complete result shape, HTTP list defaults are unchanged, and previously stored
  model results are never re-rendered. Existing explicitly eager search tools can
  incur a one-time schema-prefix cache miss after upgrade.
- 84b1a18: Every subscription account now has exactly one owner: the organization, one workspace, or one person, and it is used wherever it reaches and nowhere else. The per-workspace split between a workspace's own copy of an account and the organization's copy, the preference that chose between them, and "Set aside" are gone; each account has one on/off switch. A migration keeps everyone's access exactly as it was.

  The organization's account lists now include `reach` (who each account reaches), and the organization's Models page lists every account once, grouped by provider, with its owner and a summary of how many are on and how many need reconnecting. Accounts that are turned off fold away when a provider has several, and the page no longer reads every workspace's accounts or each account's access one by one.

### Patch Changes

- b1539d8: Publishing or uploading a file outside the session's workspace now names the workspace root and says to copy the file in first, instead of only saying the path is outside "the active workspace root".
- 5c113c6: Managed browsers are now started by the browser controller itself instead of through the separate agent-browser daemon, so the controller is the browser's only DevTools client. This removes launch settings that set managed browsers apart from an ordinary Chrome (hidden scrollbars in headless mode and disabled popup blocking), a second DevTools client attached to every page, one extra process per browser with its launch overhead, and the agent-browser companion from sandbox images and agent installs. It also fixes problems the daemon had been hiding: dedicated web workers on headless pages stayed paused and never ran, a click that opened a JavaScript dialog from an upload control was reported as a completed upload, a network-idle wait could hang on unfinished requests of the page that was replaced, and a full-page overlay was mistaken for a sticky bar when the page showed scrollbars.
- 7c8a57d: Avoid unused Skill preparation for turns with Skills disabled or no bundled Skills selected, reuse caller-scoped metadata within full-detail session MCP reads, and repair stranded reasoning runs in one pass. Existing tool selection, live authority checks, model inputs and recoverable tool-call pairing remain unchanged.
- e59b801: The `excel_run` tool description now names the Office.js reads that most often fail with PropertyNotLoaded: each `get…()` call returns a new unloaded object, a sheet's `name` must be loaded too, and range properties are plural.
- 25d1500: Infrastructure-only session events, such as the idle sandbox reaper terminating a shared box, no longer move a session's `updatedAt`, so stopped sessions keep their real last-activity time in the sidebar and session lists (migration 0904). Sessions and session list entries now carry `hasUpcomingSchedules`, and the sidebar schedule icon only appears for schedules that can still fire. A session whose schedules are all paused or expired keeps a distinct "No upcoming runs" schedule button in its header. Editing only a schedule's timing now refreshes open session lists (migration 0905).
- 12d13b6: Resolve the current database and workspace model catalog for published Sites, including member model admission and guest credit-model fallback. Models available in the console are no longer rejected solely because the Site used the startup fallback catalog.
- 60e031c: Voice conversations now pass on what the person said instead of writing their own task for the agent. The voice model is told to relay requests in the person's own words and language, without adding tools, methods or details they didn't say, and to answer directly when the answer is already in the conversation. Each voice request the agent receives now notes that it was relayed and that the person's own words in the transcript take precedence over the relay.

  A voice call that reconnects no longer loses track of things. What was said since the last request carries over to the next request after a reconnect or a same-browser reload. The agent's progress and results for a request made before the reconnect reach the voice model as session context, labelled as work requested earlier in the call, instead of being sent to a conversation item the new connection doesn't have and being dropped. The voice model is also told to pass instructions on to the agent rather than answer them with a promise, and never to state a result, status, name, number or time the agent hasn't reported.

- f7f7987: Show an actionable error when a connector account was removed while a chat was open. Refresh account choices without replacing explicit selections or retrying a failed message with different credentials.
- Updated dependencies [6930cf0]
- Updated dependencies [2677b14]
- Updated dependencies [032d671]
- Updated dependencies [d705817]
- Updated dependencies [d948555]
- Updated dependencies [e697879]
- Updated dependencies [11e56da]
- Updated dependencies [7c8a57d]
- Updated dependencies [9ba6486]
- Updated dependencies [005c442]
- Updated dependencies [9c25110]
- Updated dependencies [926e0b8]
- Updated dependencies [eec0cab]
- Updated dependencies [25d1500]
- Updated dependencies [9a3df31]
- Updated dependencies [73a4ad9]
- Updated dependencies [dbc847f]
- Updated dependencies [ec6a821]
- Updated dependencies [a9a54f4]
- Updated dependencies [f1a619f]
- Updated dependencies [9979e45]
- Updated dependencies [d295544]
- Updated dependencies [81a516c]
- Updated dependencies [9c0c6d1]
- Updated dependencies [81e817c]
- Updated dependencies [2581842]
- Updated dependencies [ea21aa0]
- Updated dependencies [6282659]
- Updated dependencies [a75f55e]
- Updated dependencies [f4508d6]
- Updated dependencies [f0c2065]
- Updated dependencies [9850b5b]
- Updated dependencies [84b1a18]
- Updated dependencies [47dbfdf]
- Updated dependencies [aa280c9]
  - @opengeni/core@4.4.0
  - @opengeni/db@4.4.0
  - @opengeni/runtime@4.4.0
  - @opengeni/contracts@4.4.0
  - @opengeni/config@4.4.0
  - @opengeni/tool-gateway@4.4.0
  - @opengeni/documents@4.4.0
  - @opengeni/events@4.4.0
  - @opengeni/artifact-tool@4.4.0
  - @opengeni/capabilities@4.4.0
  - @opengeni/codemode@4.4.0
  - @opengeni/codex@4.4.0
  - @opengeni/github@4.4.0
  - @opengeni/interaction@4.4.0
  - @opengeni/observability@4.4.0
  - @opengeni/storage@4.4.0
  - @opengeni/vaults@4.4.0
  - @opengeni/vaults-keeper@4.4.0
  - @opengeni/vaults-onepassword@4.4.0
  - @opengeni/vaults-protonpass@4.4.0
  - @opengeni/agent-proto@4.4.0
  - @opengeni/network@4.4.0
  - @opengeni/xai-subscription@4.4.0

## 4.3.1

### Minor Changes

- 03947ed: Keep idle session sidebars quiet using authorized commit-level invalidations on
  the existing workspace live stream. Web and desktop refresh dirty loaded scopes
  within the existing 15-second cadence and reconcile on reconnect/focus. Private
  session IDs are filtered with the same RLS and membership fence as list reads.

  Database hosts using a transaction pooler may configure a separate direct/session
  notification URL. Older servers, external host ACLs, injected database handles
  without a listener, and finite HTTP/1 streams keep their polling fallback. The new
  SDK workspace event is transient and does not advance either durable stream cursor.

- 579239a: Sites can be duplicated: `POST /v1/workspaces/:workspaceId/published-artifacts/:artifactId/duplicate` (SDK `duplicateWorkspaceArtifact`) copies a Site's current version (HTML, source and requested tools) into a new Site owned by the caller, with the original's visibility. The copy is titled "… (copy)" unless a title is given; its publication, Site Data and history stay with the original. The copy references the original's immutable stored content instead of copying bytes, and a retry with the same key replays only a copy of the same Site.

### Patch Changes

- 5170489: The `goal_set` tool description now says goals are for long-running objectives that need several turns or continued autonomous work, and that a short or single-step request is answered directly. It used to open with "Create a goal when this session has none", which agents read as an instruction to wrap every request in a goal, adding a goal_set and a goal_complete round trip to one-step tasks.
- 23fed2a: Chat history no longer depends on the server and `@opengeni/react` being released in a particular order. The events API now says when it applies the conversation filter (`X-OpenGeni-Conversation-Filter: 2`, read as `SessionEventPage.conversationFilter`). When a server does not say so, the React history reads keep tool calls in and drop the ones that are not presented in the browser, so an older server that ignores `presentedToolCalls` no longer makes images, published files or Skill cards vanish from history.

  A long turn's model bookkeeping also stops filling the history window: each model call's `agent.model.request` and `agent.model.usage` rows load with the turn's steps. The server keeps the request rows up to a turn's first model response, which draw its startup phase, and every bookkeeping row of a turn that has no other steps, so what the conversation shows is unchanged. `createEmbeddedSessionClient` now keeps `listEventPage` when the base client has it.

- 559eaa8: Remove unused Drizzle relational-schema registration from `createDb`, avoiding hundreds of query-builder allocations on every transaction. SQL, row-level security, and commit boundaries are unchanged.

  Breaking: the exported `Database` port and its transaction callbacks no longer expose `db.query.<table>`. Use explicit-table queries instead, for example `db.select().from(schema.sessions).where(eq(schema.sessions.id, id))`. Hosts may still inject their own schema-configured Drizzle handles and use relational queries through their original handle; Opengeni's structural port only needs explicit-table builders.

- 1aa8cb3: Connecting a Claude or SuperGrok subscription (and the other subscription pool, site publishing and account routes) now works from the web app of a local `bun run dev` stack, as Codex already did. Every cookie-authenticated state change now uses one browser-origin rule: managed and configured deployments still require the configured public origin with `same-origin` fetch metadata, while local access mode accepts the stack's own loopback web origin instead of failing with 503 (no public base URL) or 403 (web and API on different ports).
- 1d62cf3: When an agent tries to use someone's personal (Only me) computer that they have not yet allowed in the chat, the chat now shows them the card to allow it right away. The agent is told the card is posted in the chat and gets the chat link, so it tells the person in one sentence (or gives the link when they are reading in Slack or a worker chat) instead of waiting or retrying the same command. Cards for other connections, such as Slack and GitHub together, are not limited; only a repeated computer refusal in the same turn reuses that turn's computer card, even when several are refused at once.
- 5934780: Remote MCP servers that answer the 2026-07-28 `server/discover` probe but send 2025-era results (no `resultType`) are reconnected over the 2025 handshake instead of losing every tool. This covers agent turns, connector tool permissions, capability probes and OAuth connection checks. A best-effort server's failed `tools/list` warning now names its structural cause (error class, SDK or numeric code, validation violation) without message text.
- 1e63001: Make the named shared-workspace Member role a full teammate. Members can now take over a session's desktop and terminal, edit a session's files, connect their own accounts and model subscriptions, attach session MCP servers, create Sandbox Environments, see and pick Connected Machines, manage any Site they can see (Site Data, Site SQL, publication, takedown and restore), and author, install and review workspace Skills. Rolling migrations 0865-0867 update the preset, lift older named Member sets written by overlapping binaries, and backfill exact-match memberships in batches; custom and external memberships are unchanged. Settings-class powers (workspace settings, members, API keys, the GitHub App, integration and plugin install, machine enrollment, workspace provider keys, the Slack bot and the default Sandbox Environment) stay Admin-only. Personal-workspace owners also gain `rigs:manage`. A Personal-workspace owner now administers their own Sites (limits, the outside-visitor agent switch and extra Site agent tools). Members can also replace or disconnect workspace-shared integration credentials that someone else connected, and as Site managers they read every record in per-viewer and append-only Site Data collections. Person-less API keys with `rigs:manage` still set the default Sandbox Environment. Installing the workspace Slack bot, through either its install route or the shared Connect flow, now requires `capabilities:manage`; embedding or API keys that hold `connections:write` without `capabilities:manage` can no longer set up the Slack bot.

  Release note: the migrations run before every API instance has the new settings checks, so for the few minutes of a rolling deploy an old instance could let a Member change a workspace provider key, install the Slack bot or set the default Sandbox Environment. This short window is accepted; an admin can revert any such change.

- a00e4bb: Avoid loading full session presentations when API routes need only existence and the canonical event sequence. Preserve RLS and cursor integrity checks while removing unrelated metadata, model, and workflow reads.
- d8761a7: Use native Ed25519 for NATS authorization JWT signing and reuse the current signing seed's imported key. Preserve JWT bytes, seed validation, permissions, expiry, and key-rotation behavior while avoiding repeated pure-JavaScript key derivation and signing.
- 7517fbc: Organization owners and admins can now connect OpenAI and Azure OpenAI once for the whole organization in Organization settings → Models, next to the other organization providers. OpenAI stores an encrypted API key; Azure OpenAI stores an encrypted key plus the Azure resource endpoint. Admins add the organization's OpenAI model IDs or Azure deployments as its models, and each is checked with the organization's key (and Azure endpoint) before it is saved. The models (`organization-openai/<model>` and `organization-azure-openai/<deployment>`) inherit into the organization's current and future shared workspaces (Personal workspaces stay local), work for sessions created through the web app and the public API, and are billed to the organization's own provider account with no Opengeni credits. `OrganizationModelProviderKind` and `ModelConnectionAccessKind` gain `openai` and `azure_openai`; organization provider connection requests and responses gain an optional `endpoint` (Azure only). A missing or revoked connection fails closed and never falls back to deployment credentials. Host `OPENGENI_MODEL_PROVIDERS_JSON` can no longer use the reserved `organization-openai` or `organization-azure-openai` provider ids. Rolling migration `0898_organization_direct_openai_model_providers.sql` widens the provider-kind, lifecycle-fact and analytics allow-lists and adds the nullable endpoint columns.

  An organization ElevenLabs key no longer counts as an OpenRouter access policy when a workspace's model restrictions are read.

- 18030c8: Sites and documents work in Personal workspaces. The owner can now create, open and edit documents, spreadsheets and presentations there; they used to be refused because a Personal workspace has no membership row. Publishing an Only me Site from a Personal workspace (every Site an agent makes there) now shares it with that one-person workspace as it publishes, instead of stopping at a "Share this Site with the workspace first" notice with no way to share. On their published Site the owner is a member again: they can open members-only and invited Sites, and their Site AI chats run as themselves rather than as an outside visitor.

  Workspace Viewers can use a Site's assistant wherever people outside the workspace can (invited or anyone-with-the-link Sites), as an outside visitor would; they used to get "missing permission: sessions:create" while anonymous guests could chat. On members-only Sites the page is now told the assistant is unavailable to them instead of offering it.

- 7774791: Avoid unused legacy Memory reads when preparing first-party agent MCP requests. Tool catalogs, Knowledge scope checks, and live attempt/session authorization remain unchanged.
- c0b0736: Wait for realtime connection billing settlement before returning the connection response, rather than detaching the first-minute debit and relying on a later heartbeat.
- d0c8261: Distribute machine state ingestion across API replicas instead of repeating every heartbeat and Hello write in every replica. Renew the exact runner lease and return its accepted metadata in one database statement, preserving independent optional inventory and metrics processing.
- 86f1f65: Share the four-call Codex overview budget across concurrent organization account prefetches and workspace overview requests in each API instance.
- 4f0a299: Return a stable diagnostic when personal sign-in mutations fail same-origin browser admission. The web security page detects mismatched API origins before showing sign-in controls and explains how the administrator can correct the deployment.
- Updated dependencies [75101c9]
- Updated dependencies [e907c46]
- Updated dependencies [2d1350b]
- Updated dependencies [cca885b]
- Updated dependencies [29a1d94]
- Updated dependencies [31c6406]
- Updated dependencies [1b1805f]
- Updated dependencies [b1a5fad]
- Updated dependencies [a363a8c]
- Updated dependencies [49f2177]
- Updated dependencies [29a1d94]
- Updated dependencies [3d83bfd]
- Updated dependencies [3fbbe43]
- Updated dependencies [d142e5b]
- Updated dependencies [0e135b2]
- Updated dependencies [03947ed]
- Updated dependencies [5e32e0f]
- Updated dependencies [cd3fdb2]
- Updated dependencies [74f6ab1]
- Updated dependencies [f1fd83b]
- Updated dependencies [ed3a64c]
- Updated dependencies [659c01a]
- Updated dependencies [c8c2ca9]
- Updated dependencies [d776a1f]
- Updated dependencies [bf39d5e]
- Updated dependencies [b7ee3dc]
- Updated dependencies [fda625e]
- Updated dependencies [f47e3b2]
- Updated dependencies [b8aaefa]
- Updated dependencies [c2cbeae]
- Updated dependencies [d1de8b4]
- Updated dependencies [2acb52c]
- Updated dependencies [2963eca]
- Updated dependencies [374dd81]
- Updated dependencies [91329fc]
- Updated dependencies [ec0855c]
- Updated dependencies [1ce8ea5]
- Updated dependencies [46a2ef3]
- Updated dependencies [579239a]
- Updated dependencies [ffe09c2]
- Updated dependencies [1b57d74]
- Updated dependencies [277c99c]
- Updated dependencies [b20c9b2]
- Updated dependencies [70f0522]
- Updated dependencies [dc9a23b]
- Updated dependencies [a252bf9]
- Updated dependencies [18030c8]
- Updated dependencies [23fed2a]
- Updated dependencies [29a1d94]
- Updated dependencies [95c5219]
- Updated dependencies [8c58607]
- Updated dependencies [eeab39f]
- Updated dependencies [8f66667]
- Updated dependencies [ebdd6dc]
- Updated dependencies [f83cd2a]
- Updated dependencies [4a2e10f]
- Updated dependencies [559eaa8]
- Updated dependencies [00a0865]
- Updated dependencies [e4915c1]
- Updated dependencies [1d62cf3]
- Updated dependencies [5934780]
- Updated dependencies [6794bf2]
- Updated dependencies [1e63001]
- Updated dependencies [9eae8df]
- Updated dependencies [d3996f9]
- Updated dependencies [fa5347a]
- Updated dependencies [d8289f0]
- Updated dependencies [dc1dd93]
- Updated dependencies [a00e4bb]
- Updated dependencies [d8761a7]
- Updated dependencies [16781e5]
- Updated dependencies [0432630]
- Updated dependencies [27a5a89]
- Updated dependencies [7517fbc]
- Updated dependencies [6f150d1]
- Updated dependencies [29a1d94]
- Updated dependencies [9ff7e74]
- Updated dependencies [18030c8]
- Updated dependencies [59a90e2]
- Updated dependencies [9976132]
- Updated dependencies [b45d380]
- Updated dependencies [0cc6b93]
- Updated dependencies [724b529]
- Updated dependencies [bc64dbb]
- Updated dependencies [3915617]
- Updated dependencies [4fadd37]
- Updated dependencies [9508318]
- Updated dependencies [29a1d94]
- Updated dependencies [726c332]
- Updated dependencies [b1a2e5b]
- Updated dependencies [390562e]
- Updated dependencies [a1265ca]
- Updated dependencies [7b1da5b]
- Updated dependencies [734ad21]
- Updated dependencies [4199cd5]
- Updated dependencies [017121f]
- Updated dependencies [7851b64]
- Updated dependencies [cc0d008]
- Updated dependencies [d21ada4]
- Updated dependencies [72e00f6]
- Updated dependencies [a78e908]
- Updated dependencies [6e61993]
- Updated dependencies [1bc6fe5]
- Updated dependencies [72e032c]
- Updated dependencies [d0c8261]
- Updated dependencies [a82b6a4]
- Updated dependencies [a5d6f8a]
- Updated dependencies [06b8b74]
- Updated dependencies [b95784c]
- Updated dependencies [d6a83bc]
- Updated dependencies [22e3585]
- Updated dependencies [b603f10]
- Updated dependencies [67262de]
- Updated dependencies [db09421]
- Updated dependencies [e6b2285]
- Updated dependencies [1b76e0d]
  - @opengeni/runtime@4.3.0
  - @opengeni/observability@4.3.0
  - @opengeni/db@4.3.0
  - @opengeni/events@4.3.0
  - @opengeni/core@4.3.0
  - @opengeni/config@4.3.0
  - @opengeni/contracts@4.3.0
  - @opengeni/agent-proto@4.3.0
  - @opengeni/vaults-protonpass@4.3.0
  - @opengeni/network@4.3.0
  - @opengeni/tool-gateway@4.3.0
  - @opengeni/codex@4.3.0
  - @opengeni/documents@4.3.0
  - @opengeni/codemode@4.3.0
  - @opengeni/github@4.3.0
  - @opengeni/storage@4.3.0
  - @opengeni/artifact-tool@4.3.0
  - @opengeni/capabilities@4.3.0
  - @opengeni/interaction@4.3.0
  - @opengeni/vaults@4.3.0
  - @opengeni/vaults-keeper@4.3.0
  - @opengeni/vaults-onepassword@4.3.0
  - @opengeni/xai-subscription@4.3.0

## 4.2.0

### Minor Changes

- 641e179: Add an opt-in `compute` sandbox backend for Opengeni compute. Each compute sandbox runs the Opengeni machine agent with no credential; its host carries the agent's traffic over one link to a new agent gateway in the API, so the sandbox gets the same session as a Connected Machine and a message to a sleeping sandbox wakes it. Opengeni creates the sandbox's enrollment itself (kind `sandbox`, bound to its sandbox group, never listed or attachable as a Connected Machine), treats the sandbox as a managed sandbox, and deletes it and revokes the enrollment when its group ends. Configure it with `OPENGENI_COMPUTE_API_URL`, `OPENGENI_COMPUTE_API_KEY`, `OPENGENI_COMPUTE_LINK_URL` and `OPENGENI_COMPUTE_IMAGE`; the default backend is unchanged.

### Patch Changes

- 7dcb1d5: Making room on a full browser controller is now safer. A browser is saved to make room only if it is still idle, active on the same controller and free of other operations at the moment it is claimed, and a browser another request already saved no longer counts as room made. A failure while preparing the save returns the browser to active instead of leaving it stuck suspending. Downloads kept when any browser is saved stay private to the owner of a private chat instead of becoming workspace files, even when another person's request made the room, and are read back as that owner once the request is authorized for the chat. Keeping downloads no longer risks the save expiring before capture. The memory-based browser limit now honours memory limits on the controller's own nested cgroup and its ancestors, wherever the cgroup hierarchy is mounted.
- e189078: A JavaScript dialog (alert, confirm, prompt) that a browser action opens no longer leaves the call hanging or silent. The action returns at once with the dialog's type and text, even when no page view was requested; a batch stops at the dialog and says how many of its actions ran; and page reads, fenced batch steps and screenshots that the dialog blocks end immediately with the same guidance to answer it with `handle_dialog`, instead of waiting out their timeouts. This holds in managed browsers and in the user's own Chrome.
- 8aa733f: A browser resume that reaches a full controller saves the least recently used idle browser once and retries, like a create, so a capacity-saved browser can come back while its machine is at the limit.
- 7344f8e: Computer screenshots from adapters that only produce PNG (such as the Windows CUA adapter) no longer fail on large, photographic windows. When a PNG frame exceeds the model image size limit, the API re-encodes the same pixels as JPEG, keeping the frame's identity and dimensions so pointer coordinates stay valid, before falling back to a smaller capture. If nothing fits, the request now fails with a clear, non-retryable error instead of "temporarily unavailable".
- b8d5b64: A machine's browser limit now follows its memory instead of a flat 64: half of the machine's memory (or its container's limit) at 300 MiB per browser, never under 8, so a 48 GiB machine runs 81 browsers and an 86 GiB one 147. `OPENGENI_BROWSERD_MAX_SESSIONS` still overrides it. When a new browser would exceed the limit, the least recently used browser that has been idle for at least five minutes is saved and stopped to make room; it resumes from its saved working copy the next time it is opened. Nothing changes below the limit.
- 4c90154: Agents handle the person's own computers better. `sandboxes_list` describes the person's Connected Machines, so tool search finds it. Its description says to check the list before saying a computer cannot be reached, to use the only fitting machine without asking which, and to work on a machine by swapping to it, where staying afterwards is fine. Agents never mention internal terms, tool names or ids to the person. The `sandboxes_list` result carries a short notice: when no machine is connected, some are offline, or the computer the person means is not listed, it asks for one `capability_authorization_request` call for `api:connected-machine` instead of described setup steps. Opening the screen on a machine with no display now says this may not be the person's own computer and points to `sandboxes_list` and `sandbox_swap`, instead of leading the agent to tell the person their computer has no display. A `run_on` command that times out says it may be waiting on a dialog on the person's screen. Nothing tells agents to swap back any more: the wrong-machine message for computers and browsers only says to swap to the requested machine, and a swap to `session` on a deployment without a managed sandbox says to keep working on the current machine. `computer_open` says to swap to another machine to use its screen and to operate apps through the computer tools rather than `osascript`, which makes macOS ask for permission and hang.
- Updated dependencies [641e179]
- Updated dependencies [641e179]
- Updated dependencies [7dcb1d5]
- Updated dependencies [e189078]
- Updated dependencies [49b121d]
- Updated dependencies [b02f045]
- Updated dependencies [aebb860]
- Updated dependencies [c27cffc]
- Updated dependencies [93e20fe]
- Updated dependencies [641e179]
- Updated dependencies [1830cf0]
- Updated dependencies [507caf7]
- Updated dependencies [e018445]
- Updated dependencies [b8d5b64]
- Updated dependencies [a336e51]
- Updated dependencies [5715a3e]
- Updated dependencies [4c90154]
- Updated dependencies [523bac6]
- Updated dependencies [47eeb80]
- Updated dependencies [78bd3fd]
- Updated dependencies [641e179]
- Updated dependencies [da09a6e]
- Updated dependencies [32c356f]
- Updated dependencies [dfd0ce5]
- Updated dependencies [641e179]
- Updated dependencies [184167c]
- Updated dependencies [6c603cb]
- Updated dependencies [fd7e63f]
- Updated dependencies [ac63730]
- Updated dependencies [daec93b]
- Updated dependencies [25c316a]
  - @opengeni/runtime@4.2.0
  - @opengeni/db@4.2.0
  - @opengeni/core@4.2.0
  - @opengeni/codemode@4.2.0
  - @opengeni/contracts@4.2.0
  - @opengeni/config@4.2.0
  - @opengeni/agent-proto@4.2.0
  - @opengeni/events@4.2.0
  - @opengeni/observability@4.2.0
  - @opengeni/documents@4.2.0
  - @opengeni/artifact-tool@4.2.0
  - @opengeni/capabilities@4.2.0
  - @opengeni/codex@4.2.0
  - @opengeni/github@4.2.0
  - @opengeni/interaction@4.2.0
  - @opengeni/storage@4.2.0
  - @opengeni/tool-gateway@4.2.0
  - @opengeni/vaults@4.2.0
  - @opengeni/vaults-keeper@4.2.0
  - @opengeni/vaults-onepassword@4.2.0
  - @opengeni/vaults-protonpass@4.2.0
  - @opengeni/network@4.2.0
  - @opengeni/xai-subscription@4.2.0

## 4.1.3

### Patch Changes

- Updated dependencies [1e77fbc]
- Updated dependencies [3beb7bc]
- Updated dependencies [175f595]
  - @opengeni/runtime@4.1.2
  - @opengeni/db@4.1.2
  - @opengeni/core@4.1.2
  - @opengeni/documents@4.1.2
  - @opengeni/events@4.1.2
  - @opengeni/codemode@4.1.2
  - @opengeni/agent-proto@4.1.2
  - @opengeni/artifact-tool@4.1.2
  - @opengeni/capabilities@4.1.2
  - @opengeni/codex@4.1.2
  - @opengeni/config@4.1.2
  - @opengeni/contracts@4.1.2
  - @opengeni/github@4.1.2
  - @opengeni/interaction@4.1.2
  - @opengeni/network@4.1.2
  - @opengeni/observability@4.1.2
  - @opengeni/storage@4.1.2
  - @opengeni/tool-gateway@4.1.2
  - @opengeni/vaults@4.1.2
  - @opengeni/vaults-keeper@4.1.2
  - @opengeni/vaults-onepassword@4.1.2
  - @opengeni/vaults-protonpass@4.1.2
  - @opengeni/xai-subscription@4.1.2

## 4.1.1

### Patch Changes

- 938050b: Lost browsers recover in more cases and refuse clearly otherwise. A browser whose controller died is relaunched in its own directory even when the agent-browser daemon that launched it is still running: that daemon is identified from its own environment and stopped. macOS controllers now prove that nothing runs a profile from one full process listing, so lost browsers there resume like on Linux. Daemons whose browser is gone are stopped when a session ends and when a controller starts, instead of running forever. A recovery proof that cannot be completed is a 409 with its reason instead of an internal error, and a lost browser's preserved working copy can be inspected and adopted through the controller generation that owns it.
- 9be9a82: Steer reaches the agent within seconds and no longer kills work in progress. A model request still generating when a Steer arrives is cut short: assistant messages the provider had completed stay in history, unfinished text and unstarted tool calls are dropped, and the next request carries the Steer on the unchanged history. Short tool calls finish; long `exec_command`/`write_stdin`, `command_wait`/`command_read` and `session_wait` waits return early with their handle while the work keeps running (`session_wait` reports kind `steer`). The turn then hands over (`turn.superseded` with reason `steer`, `atModelStep: true` and, for a cut-off answer, `cutOffText`) and the Steer runs next. Several Steers are read together, in the order they were sent. Agent Steer (`session_steer`) behaves the same way. Queue (an ordinary Send) is unchanged and still runs after the whole turn. Custom model transports can honour preemption with the exported `isModelPreempted` and `preemptedResponseDone`.

  The web and React Native session screens show a Steer only as the person's message: no status row, chip or "Send now". API callers can still stop the running attempt with `interrupt: true` on `steerQueueItem` on the turn that `steerMessage` returned. A new workspace setting `busySend` (`queue` by default, or `steer`) and a matching `busySend` option on `useComposer`, `SessionConversation` composer options and `useOpenGeniNativeSession` let a product make a normal Send act as Steer while the agent is busy; Cmd/Ctrl+Enter then does the other one.

- Updated dependencies [a254a76]
- Updated dependencies [373f408]
- Updated dependencies [afff3f9]
- Updated dependencies [6156fab]
- Updated dependencies [e6f56a1]
- Updated dependencies [84688e2]
- Updated dependencies [cf899f4]
- Updated dependencies [cf899f4]
- Updated dependencies [c602300]
- Updated dependencies [e4e30b8]
- Updated dependencies [7837e4f]
- Updated dependencies [57e3a3e]
- Updated dependencies [89ac8a8]
- Updated dependencies [781a3c1]
- Updated dependencies [f20f60c]
- Updated dependencies [91dc10d]
- Updated dependencies [9be9a82]
- Updated dependencies [3b980e6]
- Updated dependencies [523d8f9]
  - @opengeni/core@4.1.0
  - @opengeni/db@4.1.0
  - @opengeni/runtime@4.1.0
  - @opengeni/contracts@4.1.0
  - @opengeni/codex@4.1.0
  - @opengeni/config@4.1.0
  - @opengeni/agent-proto@4.1.0
  - @opengeni/codemode@4.1.0
  - @opengeni/vaults-protonpass@4.1.0
  - @opengeni/documents@4.1.0
  - @opengeni/events@4.1.0
  - @opengeni/artifact-tool@4.1.0
  - @opengeni/capabilities@4.1.0
  - @opengeni/github@4.1.0
  - @opengeni/interaction@4.1.0
  - @opengeni/observability@4.1.0
  - @opengeni/storage@4.1.0
  - @opengeni/tool-gateway@4.1.0
  - @opengeni/vaults@4.1.0
  - @opengeni/vaults-keeper@4.1.0
  - @opengeni/vaults-onepassword@4.1.0
  - @opengeni/network@4.1.0
  - @opengeni/xai-subscription@4.1.0

## 4.0.4

### Patch Changes

- cf10a4c: Agent requests to the API no longer re-read the attempt's frozen learning policy on every call. The policy is a per-turn snapshot that never changes, so the API remembers it per exact attempt after the live-attempt check, which still runs on every request. This removes a row-locking database read from each agent tool call.
- e8779af: When an older agent reports a full browser supervisor, opening a browser now fails right away with the clear capacity message. Previously the browser session sat in "starting" for about three minutes until its transition expired, and a later open could reuse that stuck session.
- b5fe653: A browser that was marked lost because its suspension found the controller had restarted can now be resumed from its preserved working copy. The resume continues the same browser and profile on the generation that owns that copy, instead of refusing the browser forever. If the copy can't be continued, resume says so plainly and leaves the browser lost; it never silently rolls back to an older checkpoint.
- 1e2ebb6: A browser resume that fails before its controller is dispatched (for example because the browser's machine is offline or the task moved to another machine) now returns the browser to suspended. Previously the browser stayed in restoring indefinitely and every later resume was refused.
- 155106f: Resuming a browser that was lost when its controller restarted now says why its working copy could not be continued, for example that its last browser process could not be proven stopped, or that the chat that created it moved to another machine. Before, every such refusal gave the same message without a cause. The API also logs the controller's reason for operators.
- e428801: Completed browser downloads stay saveable after the browser is suspended. Suspension removes the browser's working directory, so before an explicit suspend or an automatic idle or deadline save, each completed download is now kept as a workspace file. Listing, reading and saving a download then work while the browser is suspended, after it resumes on a new controller, and after the task moves to another machine, which imports the file from storage. A download that cannot be kept is logged and never blocks the suspension.
- 38f74de: Suspending a browser whose controller restarted (for example after a Connected Machine agent update) no longer marks it `lost` with `controller_resource_missing`. Suspension first reaches the controller the way any use does, relaunching the browser from its intact private profile, and then saves that profile. A browser that cannot be recovered is still recorded as lost.
- 402e43e: A browser or computer controller that refuses a request with its own 4xx (for example a stale computer target) is now counted in Channel-A failure telemetry as a rejected request with that status, not as an unexpected 500. The API response was already the controller's 409, but the failure counter and warning log reported every such refusal as an unexpected internal error, which made computer reads look like they were failing with 500s.
- 5747f5d: Opening a computer session on a Connected Machine other than the one the chat is routed to now says so. Before, it could fail with the routed machine's own desktop state instead, for example "This Mac is locked" when the request named a Linux machine.
- 3b87e9b: An agent can now end a managed browser or computer on its owner's personal (Only me) Connected Machine even when the chat that opened it is idle, or when the end comes from another chat. Previously the end needed that chat's live per-chat machine permission, failed with an "agent offline" error, and left the browser processes running on the machine until it ran out of browser capacity. Ending runs nothing new on the machine, so it now needs only the owner's access. Every other operation still needs the chat's permission.
- 71dfe30: When a machine already runs its limit of Opengeni browsers or computer sessions, opening another now fails with a clear, non-retryable `capacity_exhausted` error (HTTP 409) telling the agent to end sessions it no longer needs. Previously it was a retryable `resource_unavailable` 503, which agents saw as "Opengeni is temporarily unavailable" and retried. The API gives errors from older agents the same message.
- 5a1b30d: Browser and computer session lists check each distinct source chat's read access a bounded number at a time instead of one after another, so a workspace inventory spanning many chats no longer takes one database round trip per chat in sequence. Visibility rules are unchanged.
- df545fe: Agents now choose where a remembered rule or fact is saved, and they tell the person when a save is refused.

  `skill_save` and `skill_publish` gain an optional `scope` argument (`personal` or `workspace`), and `knowledge_save` gains an optional `scope: "workspace"`. With it, an agent can save a new Skill or Knowledge entry for everyone, or a Skill for only the person it acts for, when the person wants that. The descriptions of `skill_save`, `knowledge_save` and `instruction_policy_save` now say where a save goes by default. An explicit destination still follows its own Agent learning mode.

  When a Skill, workspace instruction or Knowledge save is refused, the result says "Nothing was saved" and why in plain words. If the agent can fix the problem itself, it says how to retry. Otherwise it says what would make the save work and asks the agent to tell the person. It no longer says "Do not ask for approval to continue".

- f010292: When an agent's Skill, workspace instruction or Knowledge save is refused, the chat now tells the person. A "Not saved to Skills" (or workspace instructions, or Knowledge) row appears beside the agent's reply and stays visible when the turn folds. It appears only for genuine refusals: Agent learning is off where the change would be saved, the chat isn't allowed to make the change, or the agent was started from a Site page. It says why in plain words and links to Agent learning settings or the item. Mistakes the agent can correct and retry itself, such as citing evidence the destination's readers can't see, show no row. Previously a refusal was visible only inside the folded tool call, so a request to remember something could be lost silently.

  The refusal travels as a content-free `_meta["opengeni/learningRefusal"]` fact on the tool result (destination, reason and the targeted Skill ID only), which the model never sees. New exports: `learningRefusalFromToolOutput` and the `LearningRefusal` type from `@opengeni/sdk/learning-refusal`; the full fact from `@opengeni/contracts/learning-refusal`; and `LearningRefusalActionsProvider` and `LearningRefusalPlace` from `@opengeni/react`, which let a host open the right page. `NoticeItem` gains an optional `learningRefusal`.

- 40b175f: Stamp session activity with transaction IDs instead of serializing new writers on a workspace counter. Preserve gap-free, at-least-once incremental monitoring with snapshot xmin watermarks, restart legacy cursors conservatively, and retain the old database gate during rolling upgrades.
- 790ac6e: Stop browsers and Desktops a task leaves running on a Connected Machine it moved away from. Retiring a browser now also stops one that an agent restart left running detached (its profile and downloads stay on disk) and every later request that notices the move retries earlier retirements of that task's browsers and Desktops that found the machine offline or refusing.
- 3e061d6: Preserve default-following tool selection in schedules while retaining explicit choices and permission limits. Route ordinary notifications to the human whose authority the calling turn uses, including scheduled turns in an existing chat.
- ba9ff31: Browsers and Desktop sessions no longer keep running on a Connected Machine after the task that opened them moves to another machine. When such a session is marked lost, the server now reaches the former machine directly (with the owner's access, as any end does), ends that exact controller generation while keeping its on-disk state, and only then releases the record's controller binding; the session stays `lost`. Ending a lost session also stops it on the former machine first, instead of failing with a placement error and leaving its processes behind. If the machine is offline, nothing is released and the end explains that it can be retried once the machine is back.
- Updated dependencies [e7113e3]
- Updated dependencies [35dcfa0]
- Updated dependencies [fb0a25f]
- Updated dependencies [9c0c567]
- Updated dependencies [26b4c24]
- Updated dependencies [a0c07e5]
- Updated dependencies [a819a58]
- Updated dependencies [b5fe653]
- Updated dependencies [1e2ebb6]
- Updated dependencies [e428801]
- Updated dependencies [327d53a]
- Updated dependencies [a8c5057]
- Updated dependencies [6e8ab51]
- Updated dependencies [958d157]
- Updated dependencies [b4a3b7f]
- Updated dependencies [88459ff]
- Updated dependencies [3f21c12]
- Updated dependencies [575b127]
- Updated dependencies [2f6b8bd]
- Updated dependencies [01b790e]
- Updated dependencies [9482fe0]
- Updated dependencies [2708a32]
- Updated dependencies [09758fd]
- Updated dependencies [08a7a88]
- Updated dependencies [2a81601]
- Updated dependencies [f2d5d8b]
- Updated dependencies [903a3f5]
- Updated dependencies [aeea237]
- Updated dependencies [605af85]
- Updated dependencies [d5b0003]
- Updated dependencies [9cc3e18]
- Updated dependencies [4098e67]
- Updated dependencies [62a3815]
- Updated dependencies [85889a5]
- Updated dependencies [eeab688]
- Updated dependencies [bf7a8f7]
- Updated dependencies [b1b51e2]
- Updated dependencies [0f1ea90]
- Updated dependencies [71dfe30]
- Updated dependencies [f010292]
- Updated dependencies [9fb9db3]
- Updated dependencies [6f005fa]
- Updated dependencies [c378f15]
- Updated dependencies [47584d8]
- Updated dependencies [bd35473]
- Updated dependencies [b1c5753]
- Updated dependencies [42f4213]
- Updated dependencies [e278e4d]
- Updated dependencies [0eab0c8]
- Updated dependencies [c6be5c7]
- Updated dependencies [7931f9c]
- Updated dependencies [79ec9fd]
- Updated dependencies [40b175f]
- Updated dependencies [6384b14]
- Updated dependencies [ddaebe9]
- Updated dependencies [1d24639]
- Updated dependencies [7bac0d9]
- Updated dependencies [a34aebb]
- Updated dependencies [5927aae]
- Updated dependencies [ff38f1d]
- Updated dependencies [5632ffc]
- Updated dependencies [790ac6e]
- Updated dependencies [6ab7b55]
- Updated dependencies [3e061d6]
- Updated dependencies [9c61ebd]
- Updated dependencies [a22ed79]
- Updated dependencies [0ce7609]
- Updated dependencies [cc182c7]
- Updated dependencies [a312aaf]
- Updated dependencies [6e15cfe]
- Updated dependencies [2072131]
- Updated dependencies [a2a47b3]
- Updated dependencies [0c82106]
- Updated dependencies [e47c979]
- Updated dependencies [ba9ff31]
- Updated dependencies [eaf6de4]
- Updated dependencies [7b7b2b5]
- Updated dependencies [23fc624]
- Updated dependencies [9ddadf6]
  - @opengeni/contracts@4.0.0
  - @opengeni/network@4.0.0
  - @opengeni/runtime@4.0.0
  - @opengeni/db@4.0.0
  - @opengeni/interaction@4.0.0
  - @opengeni/codemode@4.0.0
  - @opengeni/agent-proto@4.0.0
  - @opengeni/core@4.0.0
  - @opengeni/codex@4.0.0
  - @opengeni/observability@4.0.0
  - @opengeni/config@4.0.0
  - @opengeni/artifact-tool@4.0.0
  - @opengeni/capabilities@4.0.0
  - @opengeni/documents@4.0.0
  - @opengeni/events@4.0.0
  - @opengeni/github@4.0.0
  - @opengeni/storage@4.0.0
  - @opengeni/tool-gateway@4.0.0
  - @opengeni/vaults@4.0.0
  - @opengeni/vaults-keeper@4.0.0
  - @opengeni/vaults-onepassword@4.0.0
  - @opengeni/vaults-protonpass@4.0.0
  - @opengeni/xai-subscription@4.0.0

## 3.4.0

### Minor Changes

- ceaf911: Browsers: a browser whose working directory was copied or restored (for example after a machine's disk was replaced) can now be continued from that copy instead of staying unavailable. `inspectBrowserSessionWorkingCopy` reports why the copy is refused and, when it can be adopted, the exact digest of its bytes; `adoptBrowserSessionWorkingCopy` adopts exactly those bytes under the browser's existing control authority, and `getBrowserSessionWorkingCopyAdoption` reports an adoption's recorded outcome, without changing it, when a reply was lost; retrying the same adoption settles one that stopped part way and never repeats a step. How recent the copy is stays explicitly unknown. Only controller-owned derived entries are left out of the copy, and inspection lists them. An adopted copy is never replaced by an older checkpoint afterwards, the directory it replaced is kept, and every step is journaled so a crash at any point is finished or reported, never guessed. Supported on Linux machines only for now. When a preserved browser is refused, its error now says why and what to do next.
- 7998676: Add default-off organization subscription checkout, paid-invoice plan synchronization, immediate paid upgrades, period-end changes/cancellation, and hosted portal endpoints with typed SDK methods. Serialize Stripe customer creation across billing entry points and recover duplicate subscriptions without treating their payments as prepaid credit purchases.

### Patch Changes

- 28844d8: Opening a new browser makes two fewer API round trips. A create that launches the browser now returns `initialView` with the tab inventory and the opened tab's observation exactly as the controller produced them, so an agent's browser_open no longer lists targets and observes again. Replayed, failed and older-controller creates omit it, and callers fall back to reading as before. The tool result the model sees is unchanged.
- b7a7c93: Creating a browser reads its replay record and source session alongside the authorization check instead of after it. A denial still wins, neither read is used before the request is authorized, and each failure is reported at the same point as before.
- 888d82f: First-party MCP handshakes cost one database read. Every POST to the first-party MCP route used to build the whole tool surface first: session authorization, the agent's learning policy, the workspace, its model catalog, Memory scope and admin access, about 42 statements in eleven transactions. A client connect is three POSTs (initialize, notifications/initialized, tools/list), so each turn's connect paid that three times. For a session-bound agent attempt, `initialize`, `ping` and notifications now only prove that the caller is the live attempt (BEGIN, setup, one read, COMMIT) and are answered by a tool-less server with the same name, version and capabilities, so the reply is identical. A stale attempt is refused with the same error as before, and `tools/*` requests still build the full surface.
- 960fea8: A first-party MCP tool listing reads its tool surface (workspace settings, model catalog, Memory selector and admin access) together and alongside the bound-session check, and an agent attempt's learning policy alongside its liveness check. Authorization still decides before anything is disclosed. The listing now waits on two rounds of database reads instead of nine, and no longer reads the workspace's control state and kind.
- Updated dependencies [28844d8]
- Updated dependencies [e5a48d2]
- Updated dependencies [a544972]
- Updated dependencies [0ed367a]
- Updated dependencies [ceaf911]
- Updated dependencies [42caae1]
- Updated dependencies [fbb2765]
- Updated dependencies [acc2718]
- Updated dependencies [462fa87]
- Updated dependencies [2f370c3]
- Updated dependencies [960fea8]
- Updated dependencies [3418893]
- Updated dependencies [ad17c9e]
- Updated dependencies [cac0334]
- Updated dependencies [33bf04d]
- Updated dependencies [ab48465]
- Updated dependencies [8d93488]
- Updated dependencies [c594c1d]
- Updated dependencies [7998676]
- Updated dependencies [7998676]
- Updated dependencies [7998676]
- Updated dependencies [8053c9b]
  - @opengeni/contracts@3.4.0
  - @opengeni/runtime@3.4.0
  - @opengeni/db@3.4.0
  - @opengeni/codex@3.4.0
  - @opengeni/core@3.4.0
  - @opengeni/config@3.4.0
  - @opengeni/artifact-tool@3.4.0
  - @opengeni/capabilities@3.4.0
  - @opengeni/codemode@3.4.0
  - @opengeni/documents@3.4.0
  - @opengeni/events@3.4.0
  - @opengeni/github@3.4.0
  - @opengeni/interaction@3.4.0
  - @opengeni/observability@3.4.0
  - @opengeni/storage@3.4.0
  - @opengeni/tool-gateway@3.4.0
  - @opengeni/vaults@3.4.0
  - @opengeni/vaults-keeper@3.4.0
  - @opengeni/vaults-onepassword@3.4.0
  - @opengeni/vaults-protonpass@3.4.0
  - @opengeni/agent-proto@3.4.0
  - @opengeni/network@3.4.0
  - @opengeni/xai-subscription@3.4.0

## 3.3.0

### Patch Changes

- d6a5631: Browser and computer actions on a Connected Machine make fewer database round trips before reaching the controller. The source session is read alongside its authorization check (a denial still wins), the machine route check reuses the live-attempt reads that authorization just made instead of repeating them, and computer actions reuse the machine connection the request already resolved instead of looking it up again. Everything from the controller call onward still reads fresh.
- Updated dependencies [190a322]
- Updated dependencies [38ac98e]
  - @opengeni/agent-proto@3.3.0
  - @opengeni/runtime@3.3.0
  - @opengeni/contracts@3.3.0
  - @opengeni/core@3.3.0
  - @opengeni/db@3.3.0
  - @opengeni/codemode@3.3.0
  - @opengeni/artifact-tool@3.3.0
  - @opengeni/capabilities@3.3.0
  - @opengeni/codex@3.3.0
  - @opengeni/config@3.3.0
  - @opengeni/documents@3.3.0
  - @opengeni/events@3.3.0
  - @opengeni/github@3.3.0
  - @opengeni/interaction@3.3.0
  - @opengeni/observability@3.3.0
  - @opengeni/storage@3.3.0
  - @opengeni/tool-gateway@3.3.0
  - @opengeni/vaults@3.3.0
  - @opengeni/vaults-keeper@3.3.0
  - @opengeni/vaults-onepassword@3.3.0
  - @opengeni/vaults-protonpass@3.3.0
  - @opengeni/network@3.3.0
  - @opengeni/xai-subscription@3.3.0

## 3.2.2

### Minor Changes

- a0c35a1: Add `@opengeni/vaults-protonpass`, a Proton Pass provider that runs an operator-installed `pass-cli` 2.4.2 under a scoped personal access token (live reads, file reads, creating logins, notes and custom items, and moving items to trash), and `@opengeni/vaults-keeper`, a Keeper Secrets Manager provider on the pinned official SDK 17.6.0 (one-time token bootstrap, persisted key rotation, live reads, file reads, creating logins and notes, and field updates with revision checks).

  The API and worker load both through `createNativeExternalVaultFactories(settings)`: Keeper always, with every request and file download DNS-pinned, and Proton Pass only when `OPENGENI_PROTON_PASS_CLI_PATH` names an operator-installed CLI, with one pooled CLI session per token. Both images ship the Keeper SDK as an installed package.

### Patch Changes

- a0c35a1: Settle connected-vault inventory and status together against the cache epoch read before provider I/O. A late overlapping refresh cannot overwrite another completed check, including unchanged checks and failures. Superseded refreshes are not replayed; reference resolution rereads the settled inventory.

  Preflight managed 1Password creation through the exact local link checks, rolling back all local trial effects before provider I/O. Predictable name, quota and authority refusals create nothing upstream. If a race or a later step fails after confirmed creation, return the existing provider vault identity and link/refresh recovery guidance instead of inviting another create. Failed group grants retain the created identity and still link the vault; unknown creates are never automatically retried. No destructive compensation or exactly-once guarantee is introduced.

- Updated dependencies [5af5889]
- Updated dependencies [a0c35a1]
- Updated dependencies [7e50b4a]
- Updated dependencies [a0c35a1]
- Updated dependencies [a0c35a1]
- Updated dependencies [a0c35a1]
- Updated dependencies [a0c35a1]
- Updated dependencies [a0c35a1]
- Updated dependencies [d5858bb]
- Updated dependencies [a0c35a1]
- Updated dependencies [a0c35a1]
  - @opengeni/db@3.2.0
  - @opengeni/core@3.2.0
  - @opengeni/config@3.2.0
  - @opengeni/vaults-protonpass@3.2.0
  - @opengeni/vaults-keeper@3.2.0
  - @opengeni/vaults-onepassword@3.2.0
  - @opengeni/vaults@3.2.0
  - @opengeni/runtime@3.2.0
  - @opengeni/contracts@3.2.0
  - @opengeni/documents@3.2.0
  - @opengeni/events@3.2.0
  - @opengeni/github@3.2.0
  - @opengeni/storage@3.2.0
  - @opengeni/artifact-tool@3.2.0
  - @opengeni/capabilities@3.2.0
  - @opengeni/codemode@3.2.0
  - @opengeni/codex@3.2.0
  - @opengeni/interaction@3.2.0
  - @opengeni/observability@3.2.0
  - @opengeni/tool-gateway@3.2.0
  - @opengeni/agent-proto@3.2.0
  - @opengeni/network@3.2.0
  - @opengeni/xai-subscription@3.2.0

## 3.1.2

### Patch Changes

- 17d61c6: Schedules no longer stay stuck without anyone knowing. When no later run can start until a person acts (its chat is paused or gone, a pinned account or machine is unavailable, or the run is refused for good), the schedule pauses itself and its owner gets one inbox notice saying why and what would unblock it. When runs keep failing or being skipped for a reason that may clear by itself, the owner is told once after three in a row. The notice goes away when a run succeeds or the schedule is resumed, paused or deleted, and the schedule page and API show the current blocker.
- 0b164a9: Unexpected request and Channel-A failures now say which component refused them. The failure logs carry the reviewed class of the underlying error, plus the browser or computer controller's closed error code and status, the connected machine's error number, or the database SQLSTATE when there is one. Browser and computer operations are now named in Channel-A failure logs too. Messages, paths and identifiers are still never logged.
- 2bdc71f: Resuming a browser whose earlier resume expired now continues it from its retained working copy instead of failing with an internal error. The continuation kept its controller authority alive by checking an operation that is only recorded after the controller adopts the working copy, so every such resume stopped before reaching the controller. It now checks the expired resume itself: the browser must still be lost from that resume and still be bound to the same controller generation.
- 79af429: Restore direct connector tools on published Site pages for signed-in workspace members, including older bundled SDKs. Page catalogs and calls use exact immutable Site declarations, live viewer permissions and account-qualified connections through the normal console gateway. Keep approvals and revocation enforced, deny nonmembers, and make page tools independent of the embedded agent's configuration.
- Updated dependencies [17d61c6]
- Updated dependencies [0b164a9]
- Updated dependencies [3f3b476]
- Updated dependencies [2bdc71f]
- Updated dependencies [99d545d]
- Updated dependencies [1e67711]
- Updated dependencies [0bdb953]
- Updated dependencies [79af429]
- Updated dependencies [877c70d]
- Updated dependencies [86df483]
  - @opengeni/db@3.1.0
  - @opengeni/contracts@3.1.0
  - @opengeni/observability@3.1.0
  - @opengeni/core@3.1.0
  - @opengeni/codemode@3.1.0
  - @opengeni/runtime@3.1.0
  - @opengeni/events@3.1.0
  - @opengeni/documents@3.1.0
  - @opengeni/artifact-tool@3.1.0
  - @opengeni/capabilities@3.1.0
  - @opengeni/codex@3.1.0
  - @opengeni/config@3.1.0
  - @opengeni/github@3.1.0
  - @opengeni/interaction@3.1.0
  - @opengeni/storage@3.1.0
  - @opengeni/tool-gateway@3.1.0
  - @opengeni/vaults@3.1.0
  - @opengeni/vaults-onepassword@3.1.0
  - @opengeni/agent-proto@3.1.0
  - @opengeni/network@3.1.0
  - @opengeni/xai-subscription@3.1.0

## 3.0.0

### Minor Changes

- 957f6ee: Sites can have their own SQL database. Where a deployment turns on Cloudflare storage (`OPENGENI_SITES_CLOUDFLARE_STORAGE_ENABLED`, `OPENGENI_SITES_GATEWAY_INTERNAL_ORIGIN` and the gateway secret), a Site's owner can enable a per-Site SQLite database, one Durable Object per Site in the Sites gateway, next to Site Data. Agents define schema migrations and named queries with the new `site_sql_*` tools (`site_sql_inspect`, `site_sql_enable`, `site_sql_migrate`, `site_sql_define_query`, `site_sql_query`, `site_sql_run`, `site_sql_execute`, `site_sql_export`, `site_sql_import`, `site_sql_reset`), and Site code runs those queries with `site.sql.run(name, params)` from `@opengeni/sdk/site`. Sites never send SQL; each query has an audience (`everyone`, `signed_in` or `managers`), and `:viewer` is bound from the verified viewer. Statements are checked against an allowlist (one statement per named query; no ATTACH, VACUUM, extensions or PRAGMA writes; no recursion in named queries; no reserved `_cf_`/`_og_` names, even as string literals; schema changes only through migrations), results are bounded, unique and primary-key violations return `conflict`, and rows read, rows written and storage are metered in `usage_only` mode under the Site's limit profile (`OPENGENI_SITES_SQL_*` settings). Data can always be exported as SQL, CSV or JSON, in pieces with a cursor for large databases (`exportSiteSql` takes `cursor` and `maxBytes` and returns `nextCursor`); export, inspect and dropping a database keep working after the flag is turned off while the gateway stays configured. `signed_in` queries need a viewer signed in as a person, guests' write queries count against the Site's guest write limit, and only Site page calls count toward the monthly caps. An agent started from a Site page gets the page's reach: it cannot manage Site SQL and `site_sql_run` runs only the named queries the page itself could run. Postgres keeps the settings, migrations and queries in new FORCE-RLS `site_sql_*` tables so a database can be rebuilt. The SDK client adds `getSiteSql`, `updateSiteSqlSettings`, `migrateSiteSql`, `defineSiteSqlQuery`, `deleteSiteSqlQuery`, `runSiteSqlQuery`, `querySiteSql`, `executeSiteSql`, `inspectSiteSql`, `exportSiteSql`, `importSiteSql` and `resetSiteSql`. Without the settings nothing changes.
- 6339cec: Published Site limits now follow the viewer. Workspace members have no Site caps, only the flood brakes, and keep the embedded agent even when it is off for everyone else. Invited and signed-in people share one Site spend limit ($10 a month by default, or a daily limit) with an optional per-person limit; guests also meet the bot guards (20 conversations per visitor per day, 500 per Site per day, 50 turns and $1 per conversation). Workspace tools reach only members who may use connections, and outsiders never get a subscription-billed model: they use the workspace's credit-billed default or are refused. Sites also meter platform usage (gateway requests, Site SQL rows read and written, stored bytes) against a monthly workspace allowance with overage prices, in `usage_only`, `shadow` or `credits` billing mode, and a deployment-wide monthly spend brake an operator can lift with `scripts/operator/site-platform-brake.ts`. Managers see what each audience can use, readiness warnings with one-click fixes and a View as visitor preview; Site code reads `site.capabilities`. The SDK adds `applySitePublicationFix` and `getSitePlatformUsage`, and agents get `site_publication_apply_fix`.

  Breaking: `agent.guestTools` is accepted but ignored. On published hosts, `not_available_for_viewer` (with the feature name) replaces `site_agents_unavailable`, `site_tools_unavailable` and audience-only Site Data and Site SQL forbidden errors. `details.legacyCode` retains the earlier code for migration; clients must explicitly adopt the new code or read that alias. Ownership refusals keep their own code. `effectiveLimits` now describes non-member limits, never a member's budget. The `free` profile is now `standard` (`free` remains an accepted alias). Limits follow the viewer. These immediate user-directed semantic changes are recorded in the API compatibility exception log, not claimed as a 90-day transition or security exception.

  Migration 0790 adds platform metering, spend windows and verified conversation viewer emails. Migration 0791 is a no-write compatibility checkpoint: legacy stored kinds and overrides stay readable by old releases, with no locked backfill. New writers store standard as free. Request-time normalization ignores old-free defaults in unmarked custom overrides and preserves other owner values; new explicit overrides carry an internal version marker so intentional old-default values are preserved. Existing Sites and old-pod writes pick up the new defaults without republishing. See `docs/published-sites.md` for the exact values and compatibility mapping.

  Members receive no Site budget or session usage-limit stamp. Every published-host conversation gets its own Site Data tools, viewer-bound Site SQL named queries when enabled, and member-only read-only SQL, never management tools. Site agents have no sandbox; publication settings expose no sandbox opt-in. Console-frame tools are narrowed per tool name. Non-member models are explicit and existing subscription conversations are refused. A configurable $0.25 per-turn reservation avoids consuming entire conversation caps; reservation contention returns retryable 429 `site_budget_busy`. React renders audience, budget and platform-brake refusals inline.

  Migration 0790 also adds nullable pending-admission tokens. Funding stays reserved across dispatch, and enqueue transactions verify the token. Crash/unknown-outcome recovery revokes delayed requests and reconciles the locked canonical queue before refunding; neither an idle label nor a timeout can double-allocate funds.

  Keyed Site Start retries also repair sessions whose shell committed but whose first turn did not. Repair reuses the original prompt/model, acquires fresh funding without duplicating conversation or turn counts, and invokes the existing core initialization path.

  Platform usage excludes model spend and defaults to metering only. Site SQL has no monthly row quotas by default and 5 GiB storage per Site. Publishing can return 402 `site_platform_quota_exhausted` only in credits mode and 503 `site_platform_brake_engaged` while the global brake is engaged. The `OPENGENI_SITES_FREE_*` agent settings are deprecated fallbacks for `OPENGENI_SITES_AGENT_*` and `OPENGENI_SITES_GUEST_*` settings.

### Patch Changes

- aa8fae1: An agent acting as a person with their full access (session admin access, or a connected agent with Full access over all workspaces) can now change who can use a connected machine, Workspace or Only me, through the `previewMachineAudience` and `changeMachineAudience` admin actions, exactly as the person can on the Machines page. An agent acting as itself, or one with less than the person's full access, is still refused.
- a1d31ec: Agent-facing account-picking descriptions and the bundled help reference now say Primary first instead of Primary only, and describe Spread as sharing new chats evenly across accounts that can serve them rather than picking the account with the most usage left.
- b0f5351: Resuming a browser whose earlier resume timed out no longer gets stuck. Before, the resume first tried to end that interrupted attempt, and when the machine still held the attempt's working copy it refused in order to protect it, so the browser could neither be continued nor resumed.

  Now, when the attempt's browser launch completed (still running, or launched and then the machine restarted), the resume asks the machine to re-adopt that exact attempt from its own profile directory, on the same machine instance and under the same controller generation, and marks the browser active again under the same record and history. Nothing is restored over the working copy and nothing is discarded.

  When the launch never recorded completion (for example the machine went down mid-launch), the attempt can't be adopted. If a complete process scan proves no browser is running its profile (Linux), the machine moves the attempt's whole session directory aside intact, under `set-aside/<browser>/<generation>` in its browser state directory, and the browser resumes from its saved checkpoint under the same record. A launch that completed, or whose profile may still be in use (including any platform without that proof), keeps refusing and stays preserved. Machines on agents without this option keep their original refusal.

  Set-aside directories are kept until an operator removes them; nothing deletes or restores them automatically, because they can hold a private signed-in profile.

- aa5b7d8: Only a person's explicit end discards a browser whose controller lost it. Previously any end that removed state did, including the cleanup a failed or expired resume runs, so resuming such a browser could silently throw away its preserved working copy and restart from an older checkpoint. Now that cleanup keeps refusing and preserving it, as before. The end action first asks for a normal end and, only when the machine reports the browser's runtime preserved, asks again with an explicit discard. Machines on agents without the discard option keep their original refusal.
- 5087e5d: Browsers whose runtime or machine is gone can be ended. Previously such a browser could never be closed, so people kept seeing dead browsers:

  - After the agent restarted, ending a managed browser it had launched was refused with "Current browser is unavailable; its browser record and recovery state are preserved". An explicit end of the exact bound controller generation now retires it on the machine: any browser still running that session's private profile is stopped by verified identity (a reused PID is never signalled), the working runtime is retired and the session's local state is removed. Recovery state of any other generation stays preserved.
  - Ending a browser on a removed (revoked) Connected Machine, or a browser in a person's own Chrome whose device is disconnected or whose machine was removed, failed (for example "sandbox not available" or "Attached browser is disconnected"). It now completes in the control plane under the bound controller generation, so that controller stays fenced and the browser's private checkpoint goes to normal retention. Tabs a Chrome browser opened stay with the person as ordinary tabs. A managed browser on a machine that is only offline still waits for the machine, which holds its process and profile.

  `interactionControllerGone` (db) decides this through the viewer's owner-aware machine listing, so a machine hidden from a person is never judged gone.

- d1d72ae: Scheduled tasks that start a new agent on an organization Claude subscription model run again. Their fresh-run admission did not pass the task's accepted Claude authority, so the model was always refused and the run was rolled back, leaving no run, no session and no visible failure. The scheduler now admits the model against the task's accepted authority as the person accountable for the task. A refused model is recorded as a visible run with its reason instead of vanishing. Every custom-model admission now states its Claude authority explicitly, so an omitted authority can no longer refuse a model silently.
- 970601b: Typing a saved secret on a Connected Machine or attached browser whose agent predates secret values (older than 0.1.56) now fails before anything is resolved or typed, with a clear "update this machine's agent" error, instead of the agent rejecting the whole action as "computer action is invalid".
- 99e48a0: The saved-secret agent version check on a connected Chrome placement now looks up the device with the same owner-aware viewer as other attached-browser paths, so it compiles against the owner-aware device lookup and never reads another person's personal machine.
- 6339cec: Site-started agents need both declared editing tools and artifact resource scope. Edits and exports are limited to artifacts created within the same Site-clamped session tree, using immutable create/import receipts rather than recent-use associations. Reading an unrelated workspace artifact cannot grant editing access. Parent and child sessions can work on their tree's creations; another conversation on the same Site cannot. HTTP mutation routes and MCP apply/export/export-status enforce the same boundary. No existing-artifact declaration field is introduced.
- 6339cec: Keep old-reader-compatible Site profiles without a locked backfill. Couple non-member session execution to metered spend plus funded reservations, and fund top-ups before further execution. Correct legacy three-window reservation release, revalidate current viewer audience for every Site data-tool call, and retry old member cap removal after transient failures.
- ae3a892: Refresh the organization MCP action catalog to include Site platform usage and publication readiness fixes, including the required fix body schema in action descriptions. Both actions continue through the existing API authorization checks.

  Existing published-host Site chats now acquire the Site's own viewer-bound data tools, matching permissions and artifact capability, and no sandbox before their next admitted message, steer or resume. This retry-safe host normalization does not restore workspace-default tools or change accepted in-flight execution.

- 297ccea: Opening a linked vault's item list now refreshes a stale mirror, because the items route reaches the vault's provider. Before, the route had no provider, so items added straight in 1Password still waited for Sync.
- Updated dependencies [99ab991]
- Updated dependencies [ec2bb80]
- Updated dependencies [a1d31ec]
- Updated dependencies [2fef158]
- Updated dependencies [b5a790a]
- Updated dependencies [1e4bed2]
- Updated dependencies [b0f5351]
- Updated dependencies [501bb83]
- Updated dependencies [dfb3ef7]
- Updated dependencies [d7da8e4]
- Updated dependencies [aa5b7d8]
- Updated dependencies [5087e5d]
- Updated dependencies [03ff7a1]
- Updated dependencies [0031661]
- Updated dependencies [664368a]
- Updated dependencies [e9a4fee]
- Updated dependencies [2077293]
- Updated dependencies [db3efc5]
- Updated dependencies [6fd7005]
- Updated dependencies [f7abc0b]
- Updated dependencies [d1d72ae]
- Updated dependencies [6339cec]
- Updated dependencies [957f6ee]
- Updated dependencies [6339cec]
- Updated dependencies [6339cec]
- Updated dependencies [37169cd]
- Updated dependencies [ae3a892]
- Updated dependencies [d367818]
- Updated dependencies [76c6a73]
- Updated dependencies [d3595a7]
  - @opengeni/db@3.0.0
  - @opengeni/core@3.0.0
  - @opengeni/runtime@3.0.0
  - @opengeni/contracts@3.0.0
  - @opengeni/vaults-onepassword@3.0.0
  - @opengeni/config@3.0.0
  - @opengeni/codemode@3.0.0
  - @opengeni/documents@3.0.0
  - @opengeni/events@3.0.0
  - @opengeni/artifact-tool@3.0.0
  - @opengeni/capabilities@3.0.0
  - @opengeni/codex@3.0.0
  - @opengeni/github@3.0.0
  - @opengeni/interaction@3.0.0
  - @opengeni/observability@3.0.0
  - @opengeni/storage@3.0.0
  - @opengeni/tool-gateway@3.0.0
  - @opengeni/vaults@3.0.0
  - @opengeni/agent-proto@3.0.0
  - @opengeni/network@3.0.0
  - @opengeni/xai-subscription@3.0.0

## 2.0.1

### Patch Changes

- dfc66e9: Attached browsers follow their machine's audience.

  - A personal (Only me) machine's browsers are listed, read and controlled only for the machine's owner. Before, any workspace member could see them, and the browser and linked-desktop control paths reached the machine without the owner check that normal machine use applies. An agent counts as the person whose turn it runs for; keys and services see no personal machines.
  - A revoked machine's browsers no longer show as connected with their old profiles and tab counts. They read as disconnected (from when the machine was revoked) and leave the default listing.

- a9052e9: Connected 1Password vaults work again and stay current on their own.

  - The API and worker images ship the 1Password SDK as a real package. Bundling it left its WASM core behind, so every 1Password connect, sync and read failed with a generic error.
  - An Only-me vault's personal 1Password token now loads in every workspace the vault reaches, not only the one it was added in. Before, using or syncing it elsewhere marked the vault "expired, reconnect 1Password" for everyone. Organization vaults likewise load their organization connection in every workspace they are available in.
  - Linked vault mirrors refresh themselves: agent secret search refreshes mirrors older than 10 minutes, and a reference that finds nothing refreshes mirrors older than 2 minutes and looks again. Each refresh is one provider call (plus an item listing only when the vault changed), honours provider rate limits, and retries a failing vault at most once per period.

- Updated dependencies [dfc66e9]
- Updated dependencies [a9052e9]
- Updated dependencies [2ea5f7b]
- Updated dependencies [f2ffb76]
  - @opengeni/db@2.0.1
  - @opengeni/core@2.0.1
  - @opengeni/contracts@2.0.1
  - @opengeni/documents@2.0.1
  - @opengeni/events@2.0.1
  - @opengeni/artifact-tool@2.0.1
  - @opengeni/capabilities@2.0.1
  - @opengeni/codemode@2.0.1
  - @opengeni/codex@2.0.1
  - @opengeni/config@2.0.1
  - @opengeni/github@2.0.1
  - @opengeni/interaction@2.0.1
  - @opengeni/observability@2.0.1
  - @opengeni/runtime@2.0.1
  - @opengeni/storage@2.0.1
  - @opengeni/tool-gateway@2.0.1
  - @opengeni/vaults@2.0.1
  - @opengeni/vaults-onepassword@2.0.1
  - @opengeni/agent-proto@2.0.1
  - @opengeni/network@2.0.1
  - @opengeni/xai-subscription@2.0.1

## 2.0.0

### Minor Changes

- fc57bd2: An agent acting as a person with their full access (an agent with session admin access, or a connected agent given Full access over all workspaces) can now do what that person can in the organization: give their sessions admin access and allow it for the organization, approve an agent sign-in they started, manage connected agents, read and tidy their inbox and session mutes, and redeem usage-limit resets. An agent with less access is refused the steps that give or approve access, so it can never widen its own. Creating organizations, invitations, organization recovery and identity links stay with the person in the browser. The session control action now describes that cancel is permanent while pause is reversible, and the agent sign-in and connected-agent bodies are named contract schemas (`McpConnectionDecision`, `UpdateOrganizationMcpConnectionRequest`).
- 40e2542: Expose optional cached usage snapshots on already-authorized model-account choices. Preserve partial and unknown readings, snapshot timestamps and historical reset times without polling providers or changing account eligibility or visibility.
- 945490f: A connected machine can switch between This workspace and Only me in place, keeping its enrollment, sandbox id, credentials and live connection, so chats, schedules and the installed agent are not registered again. The Machines page gains **Who can use it?**, a dialog that summarizes what one confirmation does, backed by `POST .../machines/:enrollmentId/audience/preview` and `PUT .../machines/:enrollmentId/audience` (`previewMachineAudience` and `changeMachineAudience` in the SDK). Narrowing applies everything in one transaction: the owner's chats stay (shared ones stay shared, usable only by the owner) and their running attempts are re-authorized; other people's chats move off; turns that may no longer use the machine end as cancelled through the terminal `authority_change` interruption; the owner's Workspace schedules on it become Only me (or pause) and other schedules pause; and each affected person gets one inbox notice. Only a second live connection of the same computer blocks the switch. The worker reads the machine's current audience on every operation, so running sessions follow the change without a rebuild and the agent needs no restart or upgrade.
- 9701372: Agents can notify another member of their workspace. `notify_user` takes an optional `recipient` (email or member name); it reaches that member only while they allow other members' agents to notify them in that workspace, a per-person setting that is off by default (`GET`/`PUT /v1/workspaces/:workspaceId/inbox/member-notifications`, `getMemberNotifications` and `updateMemberNotifications` in the SDK). Otherwise the agent gets a clear refusal, as it does for non-members and for sessions that work for no person. Inbox items now carry `sender` (who the notification came from) and `sessionAvailable`: another member's private session is never linked, titled or opened from the inbox or the phone notification. Inbox items are kept per recipient, so one key can reach the owner and a teammate separately, and `notification_withdraw` can withdraw one member's copy.
- 3426850: Personal API keys: an organization member can create a key (`ogp_…`) that acts as them. A script or outside agent using it does what that person can do in the organization right now, capped by the key's access setting, and shows up as them, including on the organization MCP server. A changed role applies on the next request, suspension pauses the key, and leaving the organization revokes it. Keys are created in Organization settings > Developer with a choice of access and an expiry of 30, 90 (the default) or 365 days, or never; the key is shown once. People see and revoke their own keys; owners and admins see and revoke everyone's. Only the person, or an agent or key with their full access, can create one, so a limited key never mints a broader one. New routes `GET|POST /v1/organizations/:id/personal-api-keys` and `DELETE …/:apiKeyId`, with SDK methods `listPersonalApiKeys`, `createPersonalApiKey` and `revokePersonalApiKey`. Migration `0722` is rolling: older API instances read a personal key as having no access.
- 3a4a435: Organization privacy settings: owners and admins choose whether new chats and schedules start as Workspace or Only me, and whether admins see Only me schedule summaries. Deployment settings can turn Only me off, require the Workspace default, or require admin summaries, and organizations cannot widen past them.
- 14343e4: Leftover records no longer block making a chat Only me. The private visibility change now settles them in the same transaction: turns stuck `queued`, `recovering` or `waiting_capacity` on an idle chat are cancelled, RunState rows, questions and capacity waiters on finished turns are ignored, a finished background-command result carrying someone else's authority is cancelled, and schedules that can no longer run stop counting (rolling migration 0768). Work the person can see (a running or parked response, queued messages, an active goal) answers a typed `active_work` conflict unless `UpdateSessionVisibilityRequest.stopActiveWork` is sent; with it the change cancels that work, pauses the goal, interrupts a response a worker is executing and then completes, answering a retryable `stopping_active_work` with the same idempotency key if the worker is slow. New owner-only `GET /v1/workspaces/:workspaceId/sessions/:sessionId/visibility/preview?visibility=private` (SDK `previewSessionVisibilityChange`) reports that work and any block stopping it would not clear; the console shows one summary and one "Stop work and limit to me" confirmation. Blocks that protect another person's authority are unchanged.
- 2b8ee21: Nothing in a chat refuses making it Only me any more (rolling migration 0769). Another member's authority is dropped by the change: their pending updates are cancelled, a subscription account choice pointing at their personal connection is removed, and a pending update that later arrives with someone else's authority on a private chat is stored cancelled. A live voice session ends. Schedules, sandbox processes, file operations and viewers no longer count. `SessionVisibilityWork` gains `liveVoice`, `otherPeoplePendingUpdateCount` and `otherPeopleAccountChoiceCount`; any of them, like running work, needs `stopActiveWork` ("make private anyway"). The visibility preview's `blocker` is deprecated and always `null`. The console skips the dialog when nothing is in the way and otherwise shows one short list with a single button.
- 6861501: Scheduled task reads now include `accountPlan` for a viewer who can act on the task: for each connector, whether it follows the owner's current accounts (`default`) or uses accounts a person pinned (`pinned`), which accounts a run would use if it started now, and any pinned account that can no longer be used. It is resolved at read time from the owner's live connections and never stored.

  The schedule page shows this as an Accounts section, and a pin that can no longer be used can go back to the owner's current accounts in one step.

- a81a567: Schedules can now be Only me, like chats. An Only me schedule is visible only to its owner through the API, the agent's schedule tools and Slack, and each run creates an Only me chat owned by that person after rechecking that they may still create one. A schedule that posts into an Only me chat or saves to personal knowledge is always Only me; existing ones become Only me. Workspace admins see other people's Only me schedules only as a summary (owner, cadence, status, last run and 30-day cost) and can pause them, but never see their name, message or runs. `ScheduledTask.visibility` reports the audience, create and update requests accept `visibility`, and `GET .../scheduled-tasks/private-summaries` and `POST .../scheduled-tasks/private-summaries/:taskId/pause` serve the admin summary. The schedule form asks who can see it, and the Schedules list marks Only me schedules.
- 6861501: Schedules that start their own session now follow the workspace's default connectors at each run, the way a new chat does. A schedule created without choosing tools stores `agentConfig.toolPolicy` (`{ mode: "workspace_default", excludedMcpServerIds }`) instead of a copy of the defaults, so a connector the workspace adds later reaches its next run. Its `tools` list only connectors added on top, and an edit that does not name a policy keeps the existing one. Creating a schedule with an explicit `tools` list and no policy still gives it exactly that list.

  The schedule editor shows what the next run gets and saves defaults a person turns off as exclusions. Agent schedule tools cannot set `toolPolicy`; their reads report where a run's connectors come from (`configuration.connectors`).

  Migration 0754 moves agent- and service-created schedules that start their own session to follow the defaults, keeping their saved tools as additions. A list a person created directly is kept exactly.

- 6861501: Schedules use the owner's current connector accounts on every run instead of a saved snapshot. Saving a schedule no longer stores which accounts were connected at that moment, so a reconnected, renamed or newly added account is picked up by the next run, and an account that was removed is simply no longer used.

  A person can still pin accounts on a schedule that starts its own session, with `pinnedAccounts` on create and update (`[]` unpins everything). A pin narrows only its own connector; every other connector keeps following the owner's current accounts. Agents, API keys and services cannot pin accounts (403). A schedule that posts into an existing chat has no pins: that chat supplies its connectors and the owner's current accounts.

  When a pinned account can no longer be used, the run goes ahead without that connector and never substitutes another account; the run records it in `degradedAccounts`. Set `pinnedAccountsRequired: true` to skip the run instead.

  Migration: `connectionAccounts` and `connectionAccountsFrozen` are removed from schedule requests and `ScheduledTask.agentConfig`, and `attachableAccounts` is removed from `ScheduledTaskPolicyDrift`. Requests that still send `connectionAccounts` for a schedule are rejected; send `pinnedAccounts` only for an account a person chose, or nothing to follow the owner's current accounts. A database migration turns every saved account snapshot into the default behaviour. Session and message `connectionAccounts` are unchanged.

- b90e5fa: Only me schedules can run on their owner's own connected machine. Saving the schedule is the owner's consent; each run gets a grant for exactly that run's chat, and every attempt rechecks that the owner is still a member, the machine is still theirs and the grant is still active. Workspace schedules and other people's schedules are still refused, and the schedule form locks Who can see it to Only me when a personal machine is picked.
- e8c3557: Admin access for a session now has a time limit. It lasts one hour by default; the person giving it can choose 8 hours, a day or no limit, and can change the limit while it is on. Access ends by itself when the time is up. `PUT .../admin-access` accepts `{ durationHours }` (1 to 720, or null for no limit), and `SessionAdminAccess` reports `expiresAt`.
- 5cdfbaa: Owners and admins can give one of their own sessions admin access. When the organization allows it (Organization settings > Security & data > Agents, off by default), "Give admin access…" in a session's header menu lets its agent find and run every organization action the person can, across all workspaces, through `admin_actions_search`, `admin_action_describe` and `admin_action_call`. A small shield beside the session title shows it is on and turns it off. Access is checked on every call and ends when either switch is turned off or the person stops being an owner or admin. SDK: `getOrganizationAgentAdminAccess`, `updateOrganizationAgentAdminAccess`, `getSessionAdminAccess`, `grantSessionAdminAccess`, `revokeSessionAdminAccess`.
- 09928dc: Agents can choose a Site's audience. `artifacts_create` takes an optional `visibility` (`private` or `workspace`); without it, a Site published from an Only me chat starts Only me and other Sites start shared. `artifacts_list`, `artifacts_get_source` and the create, publish, rollback, archive and restore results include each Site's `visibility` and `ownerSubjectId`. Agents still cannot change an existing Site's audience; only its owner can, from the Site page.
- 66b3026: Sites now have an audience, like chats and schedules: **Only me** or **Workspace**. An Only me Site is visible only to its owner, everywhere it can be reached: the Site page, versions, content and downloads, the artifact library, Site tools and Site conversations; admins cannot see it, as with an Only me chat. New Sites start shared unless `visibility` is set when creating one over HTTP; Sites agents publish start shared and are owned by the person the agent acts for. The Site page shows who can see it and gives its owner a "Share with workspace" action (and "Limit to me" while Only me is allowed), each confirmed first. Only the owner changes the audience, through `PUT /v1/workspaces/{workspaceId}/published-artifacts/{artifactId}/visibility` or the SDK's `updateWorkspaceArtifactVisibility`; agents cannot. Sites expose `visibility` and `ownerSubjectId`, and artifact catalog items for Sites include `visibility`. Existing Sites stay shared with the workspace; migration 0737 records their owner.

### Patch Changes

- dbb2cb6: Connected Machines now update to their channel's promoted agent build without anyone clicking "Update now". Each live machine behind its promoted build is asked to update from its next heartbeat. The agent applies the update only at an idle point, so running work is never interrupted. An older agent that postpones because it is busy is asked again every 10 minutes, an unanswered request is re-sent after 10 minutes, and other retryable failures are retried hourly. Non-retryable failures, rollbacks to an older build, and Macs that need the whole-app installer still need an explicit request. Set `OPENGENI_AGENT_AUTO_UPDATE=false` to update only on request. "Update now" no longer re-requests the build a machine already runs after an earlier attempt failed.
- 70031df: Archiving a chat you started now also pauses it when it still has work: a running or queued turn, a pending wait, or an active goal. Before, an archived chat kept running out of sight. The pause is the ordinary Pause (Resume brings it back, and a paused chat runs no goal continuations), it happens once per archive even if the request is retried, and it only applies when you may control chats. Archiving a chat someone else started still only hides it for you, and settled chats are not paused.
- c2f4153: Record why each attached Chrome profile connection ended. Every connection generation change ends that profile's live browser sessions, but the reason only existed in machine logs, so a Chrome-side port close could not be told apart from a crashed native host. The native host now sends a final closing frame naming why it is shutting down (Chrome closed the port, Chrome sent an unreadable message, writing to Chrome failed); an end without that frame means the native host itself vanished, and a hello or message the agent refuses is reported as rejected. The agent includes its recent connection ends in every inventory snapshot, and the server keeps a bounded per-profile history in `attached_browser_devices.connection_history` (rolling migration `0770`). Generations that ended without a report are still recorded: as `agent_restarted` when the whole bridge was replaced, otherwise `unreported` for agents too old to report.

  The bridge is also harder to disconnect by accident. An oversized tab title is truncated and an oversized tab URL makes that tab uncontrollable, instead of either one tearing down the whole profile connection. Fields a newer extension adds are ignored rather than rejected. Native-host diagnostics now go to stderr, never to the stdout channel Chrome reads frames from.

- d4c17b3: Automatic agent updates no longer close open browsers. Agents before 0.1.58 close every managed browser when they restart, so the automatic updater now leaves such a machine on its current agent while it still has a managed browser that may be open, and looks again on the usual busy backoff. The machine card shows "Update to vX postponed: open browsers would close" and notes that updating by hand closes them; "Update now" still works. Agents from 0.1.58 on keep their browsers across a restart and are updated as before.
- b969da0: Saving a browser download to a workspace path now creates missing folders on that path, instead of failing with "mutation path not found". Every existing folder on the path must still be inside the workspace.
- 1ee99c1: Report a crashed browser tab as a definite, non-retryable `tab_crashed` diagnosis with open-a-new-tab guidance through browserd and the API. Previously the API turned it into a generic "temporarily unavailable, retry" outage, so agents kept retrying a dead tab.
- 1756cfe: Preserve a typed tab_not_responding diagnosis and recovery guidance when page-scoped CDP commands time out. Reads and pre-input failures are definite; actions whose input was already sent retain uncertain effects and must not be replayed automatically. Healthy tabs remain usable.
- 262e6b5: A managed browser whose restored launch failed before it finished can be resumed again. Previously, if Chrome started from a restored private profile but the launch then threw, cleanup removed the profile but left the launch record "in progress". Every later cleanup or resume of that browser was then refused as "Current browser is unavailable", and the stuck resume eventually marked the browser lost.

  Now the browser service records such a launch as failed, with a short error code, and logs the original error. Cleanup of that exact controller generation succeeds, so the next resume restores again from the saved private checkpoint. Launch records left "in progress" by earlier versions are treated the same way when no process was recorded and the restored profile is gone. A launch that might still be running stays protected as before.

  A browser that was lost because its resume timed out (`controller_transition_expired` after a resume) can now be resumed through the normal resume request. The API first ends the old controller generation, then returns the browser to suspended and restores it from the same checkpoint under a new generation. Browsers lost during create, suspend or end are unchanged.

- 01b1a62: API images ship a bundled `scripts/admission-settings.ts` command that prints the parsed user-admission policy and deployment revision, so deployment verifiers can prove the serving policy now that the API runtime is bundled and `@opengeni/config` is no longer importable by name.
- 8d3b860: Bundled database commands in server images run only when executed directly. Importing a bundled command module, for example from an image smoke check, no longer runs migrations or other commands against whatever database the environment points at.
- a8f67a7: Fix bundled database commands (migrate, provision-roles, session-content-compaction) silently doing nothing in release images: code splitting moved their `import.meta.main` entry into a shared chunk, so the release assembly now calls each command's exported runner explicitly and refuses to build an entry that would no-op.
- b194e31: Agent capability catalog search now tolerates near spellings, so "Wispr" or "Wisprflow" finds a custom MCP named "Whisprflow". Typo-only hits rank below exact, prefix and substring hits and carry `approximate: true`. Custom catalog entries without a provider domain are also matched by their endpoint's registrable domain (for example `api.wisprflow.ai` matches `wisprflow.ai`). When nothing matches, `capability_catalog_search` returns the closest catalog names as labelled `suggestions` instead of a bare empty result, so the agent does not conclude an existing integration is missing.
- 15c5c35: A request refused because its agent-attempt credential is no longer valid now carries a detail code (for example `agent_attempt_caller_stale` when a process keeps using the credential after its turn ended), so request telemetry reports why instead of "unclassified".
- 35fb6fd: Remove the legacy Claude subscription runtime now that Claude runs on the shared subscription core. Claude turns, refusals, waits and readiness use only the shared core; without the Claude cutover a Claude turn fails closed instead of using the old account pool. Organization Claude custom models are offered and admitted only while the shared core serves the model in that workspace (an enabled cutover and a usable shared Claude connection that allows it); otherwise they are refused. Workspace-scoped Claude custom models are not offered for new selections on the shared core, and their admission check follows the same core rule. A single Claude model call (the API model-calls endpoint) fails closed with capacity unavailable in every case, including after the cutover, until the shared core serves it. Until the shared core serves them, the Claude account, usage, sign-in, setup-token and access-policy endpoints keep their permission checks (the strictest workspace check where the old check depended on the account's scope) and then answer 503 instead of reading or writing the old account pool. The no-legacy runtime check now covers Claude.
- bfed4f1: Web client error reports now say why a page failed, not only where: the beacon carries the error's name, message and stack, plus React's component stack for a render failure. The browser and the API apply one shared projection that removes URL query strings, redacts obvious credentials and bounds each field, and the API logs the result as `clientErrorName`, `clientErrorMessage`, `clientErrorStack` and `clientComponentStack` on the `Web client error reported` line.
- c62a3ac: A key-only deployment (configured access mode) can now connect a Claude subscription to its workspace with the deployment key, from the console or the API. Before, the sign-in asked for an Opengeni browser sign-in that this mode doesn't have. Agents and requests without the exact key are still refused, and managed and local deployments are unchanged.
- 496ce55: Manage each connected account on a connector page. OAuth start accepts `newAccount: true` to sign in a further account instead of re-authorizing the first one. The web connector page now offers a per-account Reconnect (only for accounts that need it), a confirmed Remove that deletes exactly that account, and an Add account action beside the list. Accounts whose sign-in never finished are labelled as such. The header action that only disables the connector now reads "Turn off for this workspace".
- 3962da3: Sessions keep one subscription account choice per provider on the shared subscription core, as they did before it. Work on one provider's model never reads, replaces or clears another provider's pinned account, so switching back to the pinned provider's model uses the pinned account again, and a session can hold a pin for each provider. Choosing "automatic" for Codex changes only the Codex choice. A pinned account that was deleted now waits for a new choice instead of silently pinning a different account. Migration 0733 rekeys the bindings table in a rolling-compatible way; a session still holds one binding until the next drained provider cutover.

  The neutral model-account API lists all provider choices in `bindings`. Choosing an account changes only that provider's choice. Returning to automatic accepts an optional `provider` to clear only that choice; omitting it resets all explicit choices, preserving the original whole-session action.

- c7b786b: A key-only deployment's operator can now save, remove, approve and move Skills with the deployment key. Such deployments have no sign-in, so a request made with the key itself counts as the person; agents and signed attempts stay refused.
- 225fcfc: Docker sandbox: draining an idle box to cold no longer leaves its whole host workspace directory (`openai-agents-docker-sandbox-*`) behind. After the workspace archive is published and the exact container is removed, the drain re-checks its ownership evidence and deletes the directory, including read-only Go module caches. A retry after a crash finishes without recapturing, and `bun run dev:clean` also removes the workspace directories of the sandbox containers it removes. Object-storage restore downloads now use owner-marked temporary directories as well, so a process killed mid-download leaves nothing behind once the next process starts.
- ce7b403: Track built-in tool default inheritance independently of connector selection. New sessions and explicit resets follow current workspace defaults on the next attempt, while explicit lists, exclusions, deployment ceilings, capability restrictions, and frozen catalogs remain authoritative. A rolling migration adopts default intent only for older root sessions whose latest retained policy event proves a full reset and still matches their stored selection; ambiguous legacy selections remain pinned.
- f0244af: Forking a chat at a message that cannot be a fork point now says why, instead of the generic "Invalid session tenancy request". The fork routine's four boundary refusals (not a user or agent message, the message's history was superseded by compaction, the history up to it was compacted, or it splits an unfinished tool exchange) reach `SessionTenancyInvalidRequestError.forkPointRefusal`. The API returns them as 422 `validation_failed` with `details.reason` `fork_point_<reason>`, and the fork dialog explains each one. Other invalid requests keep the generic error.
- 3558595: The GitHub connection pages now render in the web app's own Inter and DM Sans fonts (inlined, no external requests), so the Opengeni wordmark and text match the app on machines without those fonts installed.
- 8751a2e: Show the GitHub mark on every GitHub connection page, next to the Opengeni mark, in light and dark mode. The Opengeni Lens GitHub pages now use the same design.
- 1eda9e3: Restyle the GitHub connection pages (account chooser, connected, pending and connect-failure pages) to match the Opengeni web app, with light and dark mode and a mobile layout.
- 121f6ed: A new chat without a goal no longer logs failed `GET .../goal` 404s in the browser console. `GET /v1/workspaces/:workspaceId/sessions/:sessionId/goal?absent=null` answers 200 `null` for a goal-less session (without the opt-in the 404 is unchanged, and a missing session is always 404). The SDK adds `findGoal`, which sends the opt-in and resolves `null`; the session proxy forwards it. `useGoal` reads through `findGoal` when the client has it (falling back to `getGoal` and its absorbed 404 otherwise), and no longer re-reads a goal-less session when the stream's opening events race the first read, so an embedded Opengeni chat makes one successful goal read per new chat. A goal set later still arrives through its `goal.*` event.
- 2654237: Fix Google Drive publishing setup failing with `invalid_scope` when the account already has other Google permissions. Keep the folder picker limited to `drive.file`, then use a separate OAuth step to preserve source-read access before enabling publishing.
- b061e43: An idle deployment no longer starts a Temporal workflow on every tick of the session wake dispatcher (every 10 seconds), Knowledge indexing (every 15 seconds) and site-auth maintenance (every minute). The control worker now runs these cadences itself: each tick is one cheap read-only check of whether the job's claim could find work, and the workflow starts only when it could. Periods and claims are unchanged, and a failed check still starts the workflow. The old per-tick Temporal Schedules are deleted at startup; an older release recreates them, so rollback keeps working. Immediate wake requests now signal-with-start one fixed dispatcher execution, and a request that arrives during a sweep runs exactly one more sweep. New migration 0730 adds the read-only checks with the same owner and grants as the claims they preview. New metrics: `opengeni_maintenance_cadence_ticks_total{job,outcome}` and `opengeni_maintenance_cadence_last_success_timestamp_seconds{job}`. `registerKnowledgeIndexingSchedule`, `registerSiteAuthMaintenanceSchedule` and `registerSessionWorkflowWakeDispatcherSchedule` are replaced by `startInternalMaintenanceCadences`.
- 8e7cb8d: Allow release bundlers to remove unused contract validators, including their nested schema construction. Used schemas remain eager, retain their exact validation and JSON-schema behavior, and add no first-request initialization work.
- 72b0312: MCP OAuth always sends providers the short reference `state`, so connecting Stripe and other providers that cap `state` length works on every deployment. `OPENGENI_INTEGRATIONS_OAUTH_SHORT_STATE_ENABLED` is retired: it is ignored with a one-time startup warning and can be removed from deployment configuration.
- bc40348: Tell the model who sent each person's message. Members of a shared workspace talk to the same agents, and the model previously saw only the message time, so it could mistake one member for another. A claimed human message's metadata part now reads `[Message sent <time> by <sender>]`, using the sender label frozen with the turn at acceptance (normally the member's email). The label is made safe for the one-line part: no brackets or line breaks, at most 200 characters. Agent, service and scheduled turns carry no sender. Realtime voice requests and the end-of-call transcript handoff now carry the caller's own label instead of the generic "Realtime" label when the request has one.
- 5eb1c32: Choosing a session's model account is now classified internally as the provider-neutral `session.model_account.write` operation, for the neutral `PUT .../model-account` route and the older Codex pin route alike. Hosts receive the older name `session.codex_account.write` by default, preserving existing allow/deny policies. After migrating policy keys, hosts opt in to neutral delivery with `SessionAuthorizationPort.capabilities.modelAccountOperation: true`. Both names remain valid; `canonicalSessionAuthorizationOperation` and `SESSION_AUTHORIZATION_OPERATION_ALIASES` normalize old names, but input normalization alone does not migrate policy keys. Each authorization calls the host once, never retrying a denial under another alias. Turning a person's personal-fallback opt-in on now wakes only that person's own waiting turns instead of every waiting turn in the organization, because no other session can place on their personal accounts.
- da01634: Add a provider-neutral explicit model-account choice for sessions and a person's own personal-fallback opt-in. `GET`/`PUT /v1/workspaces/{workspaceId}/sessions/{sessionId}/model-account` lists the workspace's shared accounts and the caller's own personal accounts with whether each can be chosen, and sets or clears an explicit choice; the database still decides, so a personal account is accepted only for its owner's private session or Personal workspace while personal accounts are allowed. An ownerless session lists every account as not choosable (`session_has_no_owner`). `GET`/`PATCH /v1/organizations/{organizationId}/me/model-account-preferences` reads and changes only the caller's own opt-in; turning it on wakes waiting turns so they can fall back at once. The SDK gains `getSessionModelAccount`, `setSessionModelAccount`, `getModelAccountPreferences` and `updateModelAccountPreferences`. Rolling migration 0729 adds the owner's own access to their preferences row and nothing else. `isCodexAccountEvent` in `@opengeni/react` also matches `model_account.selection.changed`.
- 0152516: Add low-cardinality money and per-model usage metrics: `opengeni_model_responses_total{provider,model,priced}`, `opengeni_model_tokens_total{provider,model,type}` (input, cached input, cache write, output, reasoning), `opengeni_model_provider_cost_micros_total{provider,model,payer,pricing_source}` (estimated upstream cost), `opengeni_model_credits_charged_micros_total{provider,model,funding}` (credits debited, promotional grant vs general credit), and paid credit purchases `opengeni_credit_purchases_total{mode}`, `opengeni_credit_purchased_micros_total{mode}` and `opengeni_credit_purchase_paid_usd_micros_total{mode}`. `model` is the bounded deployment catalog product id; account and user ids are never labels. A raced Stripe checkout delivery no longer double-counts `opengeni_credit_micros_total{kind="topup"}`.
- eb68b58: Notification webhooks now carry the notification itself. `session.notification.posted` deliveries include its bounded `key`, `title`, `subtitle`, `body`, `facts`, `link`, `urgency`, `replaced`, and member `recipientSubjectId`/`sender`, and `session.notification.withdrawn` includes its `key`, on both workspace and organization lanes. Other event fields are never copied. When Opengeni notified nobody because the session works for no person (an API key or service started it), the event and its webhook carry `undeliveredReason: "no_human_recipient"`, so an integration can deliver it itself.

  Deployment policy no longer narrows an explicit request silently. A resolved agent configuration now reports `unavailableReasons` next to `unavailable`, naming why each capability is off. Updating a session's tool policy with first-party tools the deployment disables now fails with 422, naming every such tool and the allowed set; tools echoed from the session's stored selection or defaults are still filtered as before, so a later policy change never blocks an unrelated edit.

- 86797dd: Importing a workspace DOCX, XLSX, or PPTX file as an editable document, spreadsheet, or presentation no longer fails with 409 "The workspace file changed during import." `headFile` now reports the object version token (S3 ETag, Azure Blob etag, GCS generation) that the import's before/after consistency check requires, on every storage backend.
- 6960770: Opper is a first-class model provider with the same three rails as OpenRouter and Vercel AI Gateway. `OPENGENI_OPPER_API_KEY` adds reviewed EU-pinned `opper/vertexai/gemini-3.8-flash-eu` and `opper/aws/claude-sonnet-4-6-eu` routes billed in Opengeni credits at the exact Opper-reported cost +5% (reviewed list price as fallback); workspace admins can connect their own Opper key (`workspace-opper/…`, billed to their Opper account) and add exact custom Opper ids; organization owners can connect Opper once for every shared workspace (`organization-opper/…`). The SDK adds `listWorkspaceOpperCustomModels`, `createWorkspaceOpperCustomModel`, `deleteWorkspaceOpperCustomModel`, `ModelConnectionAccessKind`, and `"opper"` as an organization model provider kind. Opper management keys (`op-mak-…`) are rejected with an explanation. Deployment catalog documents accept a reviewed `opperModels` list. Host `OPENGENI_MODEL_PROVIDERS_JSON` can no longer use the reserved `opper`, `workspace-opper`, or `organization-opper` provider ids; move a hand-written Opper registry entry to `OPENGENI_OPPER_API_KEY`. Rolling migration `0636_opper_model_providers.sql` widens the provider-kind, lifecycle-fact, and analytics allow-lists.
- 7b825ec: Organization administrators can see and redeem Codex usage limit resets for organization-managed subscription accounts on the organization Models account page, including accounts that serve no workspaces. Organization account rows show the reset count. Redemption stays a signed-in human administrator action; agents and non-administrators are refused.
- b4d2829: Asking for a computer or browser on a Connected Machine the session is not placed on now names the exact fix in the error: switch with sandbox_swap to that machine, retry, and swap back when done.
- ae01a91: An Only-me session can now share a sandbox or Connected Machine with other sessions. Who can read a conversation and who can use a box are separate: making a session private, or creating one private, no longer requires its own sandbox group, and its conversation, events, command records, terminals and stream access stay scoped to its audience while files on the box stay as shared as the box. Migration 0739 (rolling) drops the singleton-group requirement from visibility transitions and whole-session forks, counts only sandbox access attributed to the session itself as a quiescence blocker, and lets a top-level private create join a group its creator can already see. Effective control now walks the complete ancestry, so a paused private parent still pauses its workspace-visible children, shown to other members only as "An ancestor session". Variable Set changes still require a singleton group, now counted across every member including private ones, and the stream-capabilities shared-exposure flag counts every session on the box while listing only the ids the caller can read.
- 9a7c8fe: Sites published from an "Only me" chat are readable by the whole workspace again. The private-chat row policy had also been applied to Site versions and Site history through their source-chat column, so other members saw the Site listed but could not open any version. Versions and history now follow workspace access only; the source chat, turn and attempt stay redacted for anyone who cannot read that chat. A Site with no version the viewer can open now shows a clear message with Retry instead of loading forever.
- 9ea1ad6: Ship API and worker containers with verified frozen runtime dependency closures instead of the development install and checkout. Preserve native parsing/image bindings, conversion tools, signed installers, Skill assets, workflows, migration commands and the stock catalog-import Job. Defer Temporal's source-workflow compiler until compilation is requested, avoiding its retained idle graph for prebuilt workflow hosts.
- 536dc1d: Tests for manual schedule runs stub the visibility-checked schedule lookup the trigger route now uses.
- fe9bbb4: Secret references follow one rule in every tool call: a reference resolves where it is written, including Opengeni's own tools such as admin actions, messages, schedules and goals, and an escaped reference passes on unresolved for later work. Interaction tools (resolved by the API at dispatch) and the secret tools, whose arguments name references, keep their arguments unchanged. The agent instructions and the secrets skill describe the escape for handing a reference on.
- d1796f9: Load only the selected object-storage SDK, preparing it during worker startup rather than on the first activity. Preserve synchronous storage construction and avoid retaining unused cloud-provider SDK modules at idle.
- a10dd2d: Keep only the action catalog's request validators in the organization MCP schema lookup, instead of retaining the entire contracts namespace. Preserve every action's schema object, JSON-schema output, description, and permission handling.
- 5cb6d71: `session_create` now advertises in `firstPartyMcpTools` only the deployment-allowed tools the calling session actually holds, instead of the whole first-party catalog, and its description tells agents to omit the field in almost every case. Its `agent`, `goal` and `machineTarget` object inputs also accept the same object sent as a JSON string, validated exactly like the object form; anything else is still rejected.

  Creating a session with first-party tools the deployment disables now names every such tool and the allowed set, instead of only the first one, and checks the caller's own tool names before legacy aliases expand them. A capability unavailable because its tools are not allowed now names those tools. `notify_user` results report `undeliveredReason: "no_human_recipient"` when no one was notified.

- b63b529: `session_events` returns a named tool's latest result in one call (`toolName` with `includeOutput`, up to three calls per page), and its refusals for a corrupted cursor, a guessed event type, or selectors on the wrong view now name the corrected call. `callId`/`toolName` sent with a non-tools view read `view: "tools"` and report it in `notice`.
- 726bdc1: Add `PUT /v1/workspaces/:workspaceId/sessions/:sessionId/skills` and SDK `updateSessionSkills` to replace the Skills a session carries itself. It uses the session's tool-policy version, applies from the next turn and records a `session.skills.updated` event; an agent can only remove Skills.
- 6d97d6a: Pinning a Site checks that the caller can see it with a single lookup (`isWorkspaceArtifactVisible`) instead of loading the Site's full history, and the artifact catalog route tests now cover the Site audience: catalog Sites carry `visibility`, and pinning someone else's Only me Site answers 404 without writing a pin.
- 001977c: Remove LibreOffice, OCR language data and the unused native Documents parser
  closure from the API image. Documents uploads continue to index on the existing
  control worker, whose converter dependencies are unchanged. Keep FFmpeg local to
  voice transcription and fonts available for native artifact rendering; no new
  process or network hop is introduced.
- 9087c66: Signed setup state now verifies on every API replica. Without an explicit `OPENGENI_GITHUB_APP_MANIFEST_STATE_SECRET`, each process used its own random key, so a Codex sign-in (or GitHub App setup) whose next request reached another replica failed with "state is invalid or expired". The key is now derived from an existing stable deployment secret, and a per-process key is used, with a startup warning, only when none is configured.
- a9a0395: Add a stateless OpenAI-compatible Chat Completions endpoint for single model calls without tools (`POST /v1/workspaces/:workspaceId/chat/completions`, `GET /v1/workspaces/:workspaceId/models`). Calls route through the workspace model catalog, including Codex, Claude and SuperGrok subscription accounts, admit on a positive credit balance, and settle actual usage once per request. Session titles use the same single-call path and stay on the turn's subscription account (Codex titles with `codex/gpt-6-luna`, Claude with Haiku 5.5).
- 35fb6fd: Once a deployment records the Claude cutover, organization administrators can refresh an organization Claude account's usage live from organization settings, and people can refresh their own personal Claude account's usage live from their Personal workspace, as before the move to the shared subscription core. Nothing changes until that cutover.
- ab4378c: Claude account routes, setup-token and browser sign-in, and Claude access settings can now run on the shared subscription core once a deployment records the Claude cutover. Until then every Claude, SuperGrok and Codex route answers exactly as before. A reconnect on the core replaces exactly the account and version it names.
- 733f01d: Claude account usage, model readiness and organization custom-model admission can now run on the shared subscription core, the same runtime Codex uses, once a deployment records the Claude cutover. Until then every Claude and Codex route, model listing and admission answers exactly as before. Usage decoding can now receive the models a connection serves.
- 347b581: SuperGrok account routes, access settings and connection writers can now run on the shared subscription core, the same runtime Codex uses, once a deployment records the SuperGrok cutover. Until then every SuperGrok and Codex route answers exactly as before. Accepted work also writes the newer authority record for every registered provider and copies its compatibility record on every path that carries authority forward, and a personal connection can record its credential format.
- 35fb6fd: Remove the legacy SuperGrok subscription runtime now that SuperGrok runs only on the shared subscription core. The old SuperGrok account repository, its waiters, leases, pins, legacy quota refresh, organization surface, API authorization helper, legacy video token envelope and shadow comparison are deleted; a SuperGrok request that does not reach the shared core fails closed, as it does during maintenance. The stateless Chat Completions API (`GET /v1/workspaces/:workspaceId/models`, `POST .../chat/completions`) no longer lists or serves SuperGrok subscription models, because the shared core's single-call operation is Codex-only; a request for one answers `model_not_found`. A SuperGrok video operation whose stored credential is not a shared-core connection reference now ends at its recovery deadline instead of retrying. The legacy tables stay read-only. Claude is unchanged. Rolling change; no migration.
- 35fb6fd: Let a personal subscription account's owner, when also an organization administrator,
  explicitly share that account through the existing access editor. The form explains
  consumer-plan limits and requires a chosen workspace reach before sharing. Other
  administrators cannot discover or convert someone else's personal account.

  Migration 0752 adds the owner- and version-fenced transition. The connection identity,
  encrypted credentials, quota, pins and accepted history stay intact. Old personal
  resource authority is revoked, never reinterpreted as shared authority. Conversion
  and the requested reach commit together; stale versions, conflicting upstream
  identities and invalid reach leave the personal account unchanged.

- 35fb6fd: On the shared subscription core (still inactive for SuperGrok), a person whose SuperGrok account is personal now shows as connected in SuperGrok status. Only the signed-in owner (or an agent with their full access) gets a live check of it there. Before the owner's own private turn treats their personal account as still exhausted, its billing is re-checked; no other turn re-checks it.
- 8906166: Targeted tool resolution, invocation, approvals and Site manifests evaluate one live fence per physical provider request instead of re-running nested caller, Site, registry, account and policy checks. The fence reads only the selected rows in a `statement_timeout`-bounded transaction, re-reads an organization key without a lock or write, and reads a pinned Site once per evaluation however many tools it pins. Authority that cannot be read within 2.5 seconds is answered as 503 `upstream_unavailable` with `details.code: "tool_authority_unavailable"` instead of a silently missing tool (404). `Server-Timing` adds `gw-fence`.
- f039388: Offer the 1Password setup card from agent discovery when no account is connected.
  Keep 1Password visible among built-in connections and route its catalog and chat
  actions to the protected Secrets service-account and vault-selection flow.
- 0b5bf2c: Tell agents that the artifactId returned by `sandbox_file_publish` is also the file's workspace File ID, so a published sandbox file can be passed straight to a browser upload action.
- e8a5b0a: A shared workspace's administrators can now connect subscription accounts (Codex, Claude, SuperGrok and API keys) for their own workspace without being organization administrators, and remove them again. The account belongs to the organization, serves only that workspace, never reaches Personal workspaces, and stays visible to organization owners and admins, who alone widen its scope. Once an account serves another workspace, only an organization administrator can remove it. Rolling migration 0777 adds the matching insert and read policies and lets the disconnect routine accept the managing workspace's administrator for the workspace's own account. The Models page now offers Codex to workspace administrators and says who the account is for.
- c245c16: Workspace deletion no longer deadlocks with ordinary writers in the same organization (previously a retryable 503 `DATABASE_CONTENTION`): it locks the organization row `FOR NO KEY UPDATE`, takes the target's workspace-control prefix before its workspace row, and locks sibling workspace rows only `FOR KEY SHARE`. A deletion blocked by retained editable documents, spreadsheets, or presentations now names them in its 409 message.
- Updated dependencies [fc57bd2]
- Updated dependencies [04ebc42]
- Updated dependencies [ab03f44]
- Updated dependencies [dbb2cb6]
- Updated dependencies [e03f1ff]
- Updated dependencies [12bcb8e]
- Updated dependencies [14a9340]
- Updated dependencies [608e907]
- Updated dependencies [c2f4153]
- Updated dependencies [d4c17b3]
- Updated dependencies [de2d721]
- Updated dependencies [35fb6fd]
- Updated dependencies [0380bc5]
- Updated dependencies [9eccfe5]
- Updated dependencies [7ae7683]
- Updated dependencies [931ac51]
- Updated dependencies [055015d]
- Updated dependencies [b969da0]
- Updated dependencies [8df9e66]
- Updated dependencies [4b2d2c5]
- Updated dependencies [1ee99c1]
- Updated dependencies [4cccd33]
- Updated dependencies [1756cfe]
- Updated dependencies [262e6b5]
- Updated dependencies [40e2542]
- Updated dependencies [90f297f]
- Updated dependencies [b194e31]
- Updated dependencies [6861501]
- Updated dependencies [cd6bf1d]
- Updated dependencies [91c7c0e]
- Updated dependencies [e8a3d83]
- Updated dependencies [63140a3]
- Updated dependencies [69a3f42]
- Updated dependencies [f86c658]
- Updated dependencies [ab1ea00]
- Updated dependencies [35fb6fd]
- Updated dependencies [f5ad69f]
- Updated dependencies [32528f8]
- Updated dependencies [bfed4f1]
- Updated dependencies [6372501]
- Updated dependencies [4532435]
- Updated dependencies [92b6aef]
- Updated dependencies [851cbdc]
- Updated dependencies [efb4c0c]
- Updated dependencies [590e42a]
- Updated dependencies [d393b9b]
- Updated dependencies [7e59f42]
- Updated dependencies [e112198]
- Updated dependencies [6d5f287]
- Updated dependencies [0eae048]
- Updated dependencies [17b262f]
- Updated dependencies [124bf22]
- Updated dependencies [c9f2c11]
- Updated dependencies [1d3019e]
- Updated dependencies [f96605f]
- Updated dependencies [715e812]
- Updated dependencies [496ce55]
- Updated dependencies [21d64c1]
- Updated dependencies [4943abb]
- Updated dependencies [6a237fc]
- Updated dependencies [aab88de]
- Updated dependencies [5b31ec7]
- Updated dependencies [3822e5f]
- Updated dependencies [c47d199]
- Updated dependencies [3962da3]
- Updated dependencies [a90e943]
- Updated dependencies [e656292]
- Updated dependencies [c4dd318]
- Updated dependencies [4192cb9]
- Updated dependencies [225fcfc]
- Updated dependencies [4c42f16]
- Updated dependencies [2be7683]
- Updated dependencies [adf96dc]
- Updated dependencies [bc599cc]
- Updated dependencies [aeabfec]
- Updated dependencies [129ead3]
- Updated dependencies [ce7b403]
- Updated dependencies [f0244af]
- Updated dependencies [445baf4]
- Updated dependencies [7ae7683]
- Updated dependencies [2becf01]
- Updated dependencies [5b4a738]
- Updated dependencies [9712020]
- Updated dependencies [5baab79]
- Updated dependencies [3e00c37]
- Updated dependencies [b061e43]
- Updated dependencies [17374c1]
- Updated dependencies [334c470]
- Updated dependencies [296e862]
- Updated dependencies [96d7167]
- Updated dependencies [f7d53b2]
- Updated dependencies [0c6f5c4]
- Updated dependencies [9a84080]
- Updated dependencies [e29b641]
- Updated dependencies [c13d080]
- Updated dependencies [0a743b9]
- Updated dependencies [c878320]
- Updated dependencies [061ae01]
- Updated dependencies [b55185c]
- Updated dependencies [810d1d9]
- Updated dependencies [8e7cb8d]
- Updated dependencies [6313dd8]
- Updated dependencies [c7165c2]
- Updated dependencies [945490f]
- Updated dependencies [4d8eb5e]
- Updated dependencies [f718376]
- Updated dependencies [8e878ac]
- Updated dependencies [a876a1d]
- Updated dependencies [757c3d5]
- Updated dependencies [c502add]
- Updated dependencies [0001298]
- Updated dependencies [d842107]
- Updated dependencies [72b0312]
- Updated dependencies [c43f174]
- Updated dependencies [9701372]
- Updated dependencies [bc40348]
- Updated dependencies [4e4507c]
- Updated dependencies [6819496]
- Updated dependencies [d15e8e9]
- Updated dependencies [5eb1c32]
- Updated dependencies [da01634]
- Updated dependencies [ab3306a]
- Updated dependencies [0152516]
- Updated dependencies [4cb80a9]
- Updated dependencies [9ffe528]
- Updated dependencies [c7f468c]
- Updated dependencies [4435af0]
- Updated dependencies [560acdd]
- Updated dependencies [259d77e]
- Updated dependencies [eb68b58]
- Updated dependencies [86797dd]
- Updated dependencies [6b506e5]
- Updated dependencies [6a510ec]
- Updated dependencies [945c247]
- Updated dependencies [906d3c2]
- Updated dependencies [38b1ba1]
- Updated dependencies [42c87e4]
- Updated dependencies [1da17d9]
- Updated dependencies [6960770]
- Updated dependencies [4c73e2e]
- Updated dependencies [9a252af]
- Updated dependencies [7b825ec]
- Updated dependencies [a4f19c2]
- Updated dependencies [3426850]
- Updated dependencies [412671a]
- Updated dependencies [55eb9b0]
- Updated dependencies [32851ac]
- Updated dependencies [a15f487]
- Updated dependencies [63bf721]
- Updated dependencies [bd61cb7]
- Updated dependencies [d060b10]
- Updated dependencies [3a4a435]
- Updated dependencies [83af41e]
- Updated dependencies [ae01a91]
- Updated dependencies [14343e4]
- Updated dependencies [2b8ee21]
- Updated dependencies [1489689]
- Updated dependencies [78c28ca]
- Updated dependencies [71c42bf]
- Updated dependencies [9a7c8fe]
- Updated dependencies [5d42a57]
- Updated dependencies [6d5b2ba]
- Updated dependencies [a9f5b24]
- Updated dependencies [a390b9e]
- Updated dependencies [7b51a1a]
- Updated dependencies [db51750]
- Updated dependencies [10624f7]
- Updated dependencies [2fb5ec6]
- Updated dependencies [7f257db]
- Updated dependencies [70332a4]
- Updated dependencies [feb1737]
- Updated dependencies [6861501]
- Updated dependencies [6861501]
- Updated dependencies [a81a567]
- Updated dependencies [6861501]
- Updated dependencies [6861501]
- Updated dependencies [b90e5fa]
- Updated dependencies [d2abf63]
- Updated dependencies [fe9bbb4]
- Updated dependencies [322f26c]
- Updated dependencies [945c247]
- Updated dependencies [d1796f9]
- Updated dependencies [e8c3557]
- Updated dependencies [5cdfbaa]
- Updated dependencies [7926f10]
- Updated dependencies [1041a61]
- Updated dependencies [5cb6d71]
- Updated dependencies [732a788]
- Updated dependencies [8cf9e0a]
- Updated dependencies [132684f]
- Updated dependencies [726bdc1]
- Updated dependencies [11779ba]
- Updated dependencies [09928dc]
- Updated dependencies [dde17a8]
- Updated dependencies [66b3026]
- Updated dependencies [844c089]
- Updated dependencies [6d97d6a]
- Updated dependencies [bc1f47f]
- Updated dependencies [f4b1061]
- Updated dependencies [3179009]
- Updated dependencies [11946c9]
- Updated dependencies [a9a0395]
- Updated dependencies [7ce535f]
- Updated dependencies [d7be9e8]
- Updated dependencies [2be8529]
- Updated dependencies [340472b]
- Updated dependencies [90561db]
- Updated dependencies [35fb6fd]
- Updated dependencies [df83216]
- Updated dependencies [35fb6fd]
- Updated dependencies [ab4378c]
- Updated dependencies [733f01d]
- Updated dependencies [0613dca]
- Updated dependencies [f7c7eec]
- Updated dependencies [ce61681]
- Updated dependencies [d94b666]
- Updated dependencies [43f9b03]
- Updated dependencies [347b581]
- Updated dependencies [35fb6fd]
- Updated dependencies [35fb6fd]
- Updated dependencies [35fb6fd]
- Updated dependencies [b6ce509]
- Updated dependencies [35fb6fd]
- Updated dependencies [1727b17]
- Updated dependencies [a34d8f5]
- Updated dependencies [35fb6fd]
- Updated dependencies [35fb6fd]
- Updated dependencies [fe01a43]
- Updated dependencies [35fb6fd]
- Updated dependencies [9975001]
- Updated dependencies [35fb6fd]
- Updated dependencies [5a4a742]
- Updated dependencies [e712954]
- Updated dependencies [8906166]
- Updated dependencies [1382728]
- Updated dependencies [2889108]
- Updated dependencies [7bf1a02]
- Updated dependencies [a13bf1a]
- Updated dependencies [fa73fc0]
- Updated dependencies [443ac28]
- Updated dependencies [dd82a5c]
- Updated dependencies [0bc3889]
- Updated dependencies [003cd3d]
- Updated dependencies [0b5bf2c]
- Updated dependencies [4750ce7]
- Updated dependencies [51c2be9]
- Updated dependencies [4e19def]
- Updated dependencies [4b568b4]
- Updated dependencies [d7b947e]
- Updated dependencies [aa0f483]
- Updated dependencies [e8a5b0a]
- Updated dependencies [a91718c]
- Updated dependencies [c245c16]
  - @opengeni/contracts@2.0.0
  - @opengeni/core@2.0.0
  - @opengeni/interaction@2.0.0
  - @opengeni/config@2.0.0
  - @opengeni/runtime@2.0.0
  - @opengeni/agent-proto@2.0.0
  - @opengeni/db@2.0.0
  - @opengeni/observability@2.0.0
  - @opengeni/codex@2.0.0
  - @opengeni/events@2.0.0
  - @opengeni/storage@2.0.0
  - @opengeni/artifact-tool@2.0.0
  - @opengeni/documents@2.0.0
  - @opengeni/tool-gateway@2.0.0
  - @opengeni/codemode@2.0.0
  - @opengeni/vaults-onepassword@2.0.0
  - @opengeni/vaults@2.0.0
  - @opengeni/xai-subscription@2.0.0
  - @opengeni/capabilities@2.0.0
  - @opengeni/github@2.0.0
  - @opengeni/network@2.0.0

## 1.4.4

### Patch Changes

- Updated dependencies [db21f93]
- Updated dependencies [62e718d]
- Updated dependencies [6384dbd]
- Updated dependencies [2edfa4c]
  - @opengeni/db@1.4.4
  - @opengeni/runtime@1.4.4
  - @opengeni/contracts@1.4.4
  - @opengeni/interaction@1.4.4
  - @opengeni/observability@1.4.4
  - @opengeni/core@1.4.4
  - @opengeni/documents@1.4.4
  - @opengeni/events@1.4.4
  - @opengeni/artifact-tool@1.4.4
  - @opengeni/capabilities@1.4.4
  - @opengeni/codemode@1.4.4
  - @opengeni/codex@1.4.4
  - @opengeni/config@1.4.4
  - @opengeni/github@1.4.4
  - @opengeni/storage@1.4.4
  - @opengeni/tool-gateway@1.4.4
  - @opengeni/agent-proto@1.4.4
  - @opengeni/network@1.4.4
  - @opengeni/xai-subscription@1.4.4

## 1.4.3

### Patch Changes

- Updated dependencies [19a16ef]
- Updated dependencies [63c7473]
- Updated dependencies [1a05862]
  - @opengeni/runtime@1.4.3
  - @opengeni/config@1.4.3
  - @opengeni/core@1.4.3
  - @opengeni/db@1.4.3
  - @opengeni/documents@1.4.3
  - @opengeni/github@1.4.3
  - @opengeni/storage@1.4.3
  - @opengeni/codemode@1.4.3
  - @opengeni/events@1.4.3
  - @opengeni/agent-proto@1.4.3
  - @opengeni/artifact-tool@1.4.3
  - @opengeni/capabilities@1.4.3
  - @opengeni/codex@1.4.3
  - @opengeni/contracts@1.4.3
  - @opengeni/interaction@1.4.3
  - @opengeni/network@1.4.3
  - @opengeni/observability@1.4.3
  - @opengeni/tool-gateway@1.4.3
  - @opengeni/xai-subscription@1.4.3

## 1.4.2

### Patch Changes

- @opengeni/agent-proto@1.4.2
- @opengeni/artifact-tool@1.4.2
- @opengeni/capabilities@1.4.2
- @opengeni/codemode@1.4.2
- @opengeni/codex@1.4.2
- @opengeni/config@1.4.2
- @opengeni/contracts@1.4.2
- @opengeni/core@1.4.2
- @opengeni/db@1.4.2
- @opengeni/documents@1.4.2
- @opengeni/events@1.4.2
- @opengeni/github@1.4.2
- @opengeni/interaction@1.4.2
- @opengeni/network@1.4.2
- @opengeni/observability@1.4.2
- @opengeni/runtime@1.4.2
- @opengeni/storage@1.4.2
- @opengeni/tool-gateway@1.4.2
- @opengeni/xai-subscription@1.4.2

## 1.4.1

### Patch Changes

- f290348: Signup credits now pay for dictation and live voice like general credits. Admission counts their remainder, each voice charge is allocated to them first, and balances report `coversVoice` on those grants. Other model-scoped promotional credits still do not cover voice.
- Updated dependencies [eeb73ee]
- Updated dependencies [fe1f64d]
- Updated dependencies [9145bad]
- Updated dependencies [82cd591]
- Updated dependencies [e6d35b9]
- Updated dependencies [0674635]
- Updated dependencies [0674635]
- Updated dependencies [d14de0c]
- Updated dependencies [55bddfe]
- Updated dependencies [c06d45a]
- Updated dependencies [f290348]
- Updated dependencies [aedc3b9]
  - @opengeni/core@1.4.1
  - @opengeni/db@1.4.1
  - @opengeni/codemode@1.4.1
  - @opengeni/contracts@1.4.1
  - @opengeni/config@1.4.1
  - @opengeni/runtime@1.4.1
  - @opengeni/documents@1.4.1
  - @opengeni/events@1.4.1
  - @opengeni/artifact-tool@1.4.1
  - @opengeni/capabilities@1.4.1
  - @opengeni/codex@1.4.1
  - @opengeni/github@1.4.1
  - @opengeni/interaction@1.4.1
  - @opengeni/observability@1.4.1
  - @opengeni/storage@1.4.1
  - @opengeni/tool-gateway@1.4.1
  - @opengeni/agent-proto@1.4.1
  - @opengeni/network@1.4.1
  - @opengeni/xai-subscription@1.4.1

## 1.4.0

### Patch Changes

- 5451b38: Distinguish an exact committed sandbox mutation receipt from rejection of its output after authority changes. Preserve the non-retryable typed failure through SDK tools and stop later dispatches in the same invocation without hiding uncertain batch items. Missing, mismatched, rolled-back, and caller-owned transaction receipts remain unknown; existing history and recovery authority are unchanged.
- Updated dependencies [bd9521c]
- Updated dependencies [664eabf]
- Updated dependencies [48c5eec]
- Updated dependencies [08ce841]
- Updated dependencies [ee1c07e]
- Updated dependencies [92a5024]
- Updated dependencies [ee1c07e]
- Updated dependencies [673bb53]
- Updated dependencies [5451b38]
- Updated dependencies [36ff885]
- Updated dependencies [2a65d6e]
  - @opengeni/contracts@1.4.0
  - @opengeni/db@1.4.0
  - @opengeni/config@1.4.0
  - @opengeni/core@1.4.0
  - @opengeni/runtime@1.4.0
  - @opengeni/artifact-tool@1.4.0
  - @opengeni/capabilities@1.4.0
  - @opengeni/codemode@1.4.0
  - @opengeni/codex@1.4.0
  - @opengeni/documents@1.4.0
  - @opengeni/events@1.4.0
  - @opengeni/github@1.4.0
  - @opengeni/interaction@1.4.0
  - @opengeni/observability@1.4.0
  - @opengeni/storage@1.4.0
  - @opengeni/tool-gateway@1.4.0
  - @opengeni/agent-proto@1.4.0
  - @opengeni/network@1.4.0
  - @opengeni/xai-subscription@1.4.0

## 1.3.0

### Patch Changes

- 1670f64: Keep the API process alive and answer a retryable 503 (`upstream_unavailable`, `details.code: DATABASE_UNAVAILABLE`) when the database terminates its connections during a deploy drain, failover, or restart, instead of crashing on an unhandled Slack interaction claim rejection or answering an opaque 500.
- 178b5ae: Unify connector Allow, Ask first and Block decisions across tool transports and settings. Add durable programmatic approval handles, exact stored-operation continuation, and shared review facts with portable React presentation and paginated protected details.

  Add lightweight Gmail message selection and bounded pagination/chunk helpers. Preserve exact access checks, uncertain outcomes and existing client compatibility. Deploy matching API, worker and native runtime artifacts through the documented maintenance migration.

- Updated dependencies [1670f64]
- Updated dependencies [62006f1]
- Updated dependencies [fd4346c]
- Updated dependencies [178b5ae]
- Updated dependencies [757a7e4]
- Updated dependencies [414d416]
  - @opengeni/core@1.3.0
  - @opengeni/db@1.3.0
  - @opengeni/runtime@1.3.0
  - @opengeni/contracts@1.3.0
  - @opengeni/capabilities@1.3.0
  - @opengeni/codemode@1.3.0
  - @opengeni/observability@1.3.0
  - @opengeni/tool-gateway@1.3.0
  - @opengeni/documents@1.3.0
  - @opengeni/events@1.3.0
  - @opengeni/artifact-tool@1.3.0
  - @opengeni/codex@1.3.0
  - @opengeni/config@1.3.0
  - @opengeni/github@1.3.0
  - @opengeni/interaction@1.3.0
  - @opengeni/storage@1.3.0
  - @opengeni/agent-proto@1.3.0
  - @opengeni/network@1.3.0
  - @opengeni/xai-subscription@1.3.0

## 1.2.0

### Minor Changes

- d870f32: Support model-scoped signup and coupon credits with a shared operator default and
  per-offer overrides. Update coverage at runtime, spend eligible promotions before
  general credits, and preserve allocation and retry accounting. Keep scoped coupon
  redemption separate from paid top-ups. Show credit funding in model selection and
  current coverage on demand in billing. Legacy unrestricted grants stay unrestricted.

### Patch Changes

- e70ddfe: Restore disputed credits correctly when Stripe delivers the resolution before
  the hold. Record the matching hold and release atomically and idempotently so
  late or repeated webhooks cannot withhold restored credits.
- Updated dependencies [7424e7c]
- Updated dependencies [1033595]
- Updated dependencies [21c8904]
- Updated dependencies [d870f32]
  - @opengeni/db@1.2.0
  - @opengeni/config@1.2.0
  - @opengeni/contracts@1.2.0
  - @opengeni/runtime@1.2.0
  - @opengeni/core@1.2.0
  - @opengeni/documents@1.2.0
  - @opengeni/events@1.2.0
  - @opengeni/codemode@1.2.0
  - @opengeni/github@1.2.0
  - @opengeni/storage@1.2.0
  - @opengeni/artifact-tool@1.2.0
  - @opengeni/codex@1.2.0
  - @opengeni/interaction@1.2.0
  - @opengeni/observability@1.2.0
  - @opengeni/tool-gateway@1.2.0
  - @opengeni/agent-proto@1.2.0
  - @opengeni/capabilities@1.2.0
  - @opengeni/network@1.2.0
  - @opengeni/xai-subscription@1.2.0

## 1.1.0

### Patch Changes

- c600e3a: Use the full scoped model catalog for goal continuation and validate goal Resume before changing state. Preserve specific admission pause reasons and show the actionable rationale in the existing goal controls.
- Updated dependencies [5fd6c55]
- Updated dependencies [c600e3a]
- Updated dependencies [f895d19]
- Updated dependencies [411b3b5]
- Updated dependencies [208dec1]
- Updated dependencies [4cd01cd]
  - @opengeni/contracts@1.1.0
  - @opengeni/core@1.1.0
  - @opengeni/runtime@1.1.0
  - @opengeni/db@1.1.0
  - @opengeni/config@1.1.0
  - @opengeni/artifact-tool@1.1.0
  - @opengeni/codemode@1.1.0
  - @opengeni/codex@1.1.0
  - @opengeni/documents@1.1.0
  - @opengeni/events@1.1.0
  - @opengeni/github@1.1.0
  - @opengeni/interaction@1.1.0
  - @opengeni/observability@1.1.0
  - @opengeni/storage@1.1.0
  - @opengeni/tool-gateway@1.1.0
  - @opengeni/agent-proto@1.1.0
  - @opengeni/capabilities@1.1.0
  - @opengeni/network@1.1.0
  - @opengeni/xai-subscription@1.1.0

## 1.0.2

### Patch Changes

- e64a5a9: Allow signed machine credential renewal without a browser API contract header.
- 4476ca7: Share connected-account identity labels across the web UI and agent MCP bindings. Save Slack username and workspace name from the existing verified authentication response without requesting additional scopes.

  Allow settings to include inactive accounts in the owning user's organization-wide account inventory, while keeping execution account lists active-only by default.

- Updated dependencies [ee6b145]
- Updated dependencies [6fccfa0]
- Updated dependencies [4476ca7]
- Updated dependencies [f9e33b5]
- Updated dependencies [e16aa17]
- Updated dependencies [cbe4357]
- Updated dependencies [9925fe2]
  - @opengeni/db@1.0.1
  - @opengeni/runtime@1.0.1
  - @opengeni/contracts@1.0.1
  - @opengeni/core@1.0.1
  - @opengeni/observability@1.0.1
  - @opengeni/codemode@1.0.1
  - @opengeni/documents@1.0.1
  - @opengeni/events@1.0.1
  - @opengeni/artifact-tool@1.0.1
  - @opengeni/codex@1.0.1
  - @opengeni/config@1.0.1
  - @opengeni/github@1.0.1
  - @opengeni/interaction@1.0.1
  - @opengeni/storage@1.0.1
  - @opengeni/tool-gateway@1.0.1
  - @opengeni/agent-proto@1.0.1
  - @opengeni/capabilities@1.0.1
  - @opengeni/network@1.0.1
  - @opengeni/xai-subscription@1.0.1

## 1.0.0

### Major Changes

- Reset package versioning: every published `@opengeni/*` package now releases together at one shared version, starting at 1.0.0. Install all `@opengeni` packages at the same version. Earlier versions are retired.

## 5.6.2

### Patch Changes

- Updated dependencies [6fee02a]
  - @opengeni/db@6.7.2
  - @opengeni/core@5.3.2
  - @opengeni/documents@0.8.44
  - @opengeni/events@0.4.42

## 5.6.1

### Patch Changes

- Updated dependencies [627ff68]
  - @opengeni/core@5.3.1
  - @opengeni/codemode@0.7.2
  - @opengeni/runtime@4.8.1
  - @opengeni/db@6.7.1
  - @opengeni/documents@0.8.43
  - @opengeni/events@0.4.41

## 5.6.0

### Minor Changes

- 2f09c54: Add unified workspace/organization usage and visible-call readers over recorded
  facts without changing debit or access semantics.
  Distinguish deleted retained usage from private amounts and expose the prior
  cache denominator and historical telemetry coverage.
  Bound successful responses to a 60-second, authorization/visibility-fenced server
  cache and return an actionable friendly error for statement timeouts.
- 746464c: Add a launch-load safety switch that pauses new managed account sign-ups without affecting existing users. Rolling migration 0585 adds an append-only, operator-only runtime switch (`set_managed_auth_new_signups_enabled`, read by the API on every sign-up decision, so a flip applies to the next request with no restart), and `OPENGENI_MANAGED_AUTH_NEW_SIGNUPS_ENABLED=false` remains the deployment ceiling. While paused, email sign-up returns `403` with code `NEW_SIGNUPS_PAUSED` and Google/GitHub refuse unknown provider accounts with `error=signup_disabled`; sign-in, sessions, password reset, email verification, and invitation-bound account setup keep working. The managed-session client config gains an additive `newSignupsEnabled` field (absent means `true`), `@opengeni/contracts` exports `MANAGED_AUTH_NEW_SIGNUPS_PAUSED_CODE`, `@opengeni/db` exports `readManagedAuthNewSignupsSwitch`, and the control worker publishes `opengeni_managed_auth_new_signups_runtime_enabled`.

### Patch Changes

- e6036b3: Publish native structured first-party tool input contracts without changing omission-sensitive arguments. Reject opaque input definitions during registration, and report applicable union validation requirements across tool adapters.
- f779d43: Load Gmail tool definitions through the pure REST MCP module during OAuth setup.
- b710f5e: Recover an active managed Chromium working directory through the existing authorized controller lifecycle after restart. Preserve profile data and accepted operation receipts; retain uncertain launch and cleanup state instead of repeating input or removing unsettled state.

  Attest headless managed Chromium through its exact profile, CDP PID and direct pinned-daemon lineage. Retire both proven processes after recovery and retain cleanup state when predecessor identity is uncertain.

- 1b482bf: Cut per-request CPU of the first-party MCP route. Within one request, the agent-attempt context, the route's session check, and a tool's entry check share identical caller-session and attempt reads (keyed by database handle and session RLS actor; re-checks after a handler's first await read fresh). Static tool inputs are built once per process, and each tool's described-input check runs once per process instead of converting every schema to JSON Schema on every request.
- a651f55: Complete the reviewed Gmail tool surface under the existing OAuth scopes: exact attachment and original message downloads, individual message search, draft updates/deletion, label lifecycle, atomic and batch organization, trash/restore, imports, history, optional operator-configured watches and settings reads. Bind draft sends and workspace-file attachment inputs to reviewed hashes, preserve MIME metadata and report bounded body projections explicitly.
- aa41b15: Connect personal Gmail accounts through Google's regular OAuth and Gmail API without depending on the hosted MCP preview. Require the configured Google Web client, the reviewed Gmail scopes, a fresh offline grant and successful mailbox verification before saving a connection. Failed reconnects preserve the previous account, and historical workspace-owned Gmail grants remain available for cleanup.
- 3cc26b5: Identify the default pinned HTTP client with a User-Agent, preserve caller overrides, and show retryable MCP sign-in discovery failures in connection setup.
- 81a5d9d: Retain bounded, redacted diagnostic evidence for unexpected first-party session creation, messaging and steering failures. Correlate the failed-tool receipt and optional protected export using one diagnostic ID and the signed caller attempt; preserve original error classifications and mutation uncertainty even when diagnostics are disabled or unavailable.
- 0b6636f: Verify Linux/macOS installer signatures when the system crypto tool lacks Ed25519, using an authenticated temporary minisign verifier while preserving the pinned release key and checksum gate.
- 2a5ab6f: Defer SSE frame encoding until queue capacity is available, avoiding an extra byte buffer for blocked or stopped writes.
- Updated dependencies [a0f5728]
- Updated dependencies [aa41b15]
- Updated dependencies [981ba72]
- Updated dependencies [3be5798]
- Updated dependencies [af57cf9]
- Updated dependencies [6ca71f6]
- Updated dependencies [8ce490f]
- Updated dependencies [692a1f5]
- Updated dependencies [fe2aa8c]
- Updated dependencies [e6036b3]
- Updated dependencies [b710f5e]
- Updated dependencies [1b482bf]
- Updated dependencies [a651f55]
- Updated dependencies [e103581]
- Updated dependencies [aa41b15]
- Updated dependencies [e0d4bd4]
- Updated dependencies [c7c09fd]
- Updated dependencies [2f09c54]
- Updated dependencies [303ed6c]
- Updated dependencies [9ca494c]
- Updated dependencies [3cc26b5]
- Updated dependencies [3395acc]
- Updated dependencies [f38dac6]
- Updated dependencies [18216d2]
- Updated dependencies [18216d2]
- Updated dependencies [5b809eb]
- Updated dependencies [81a5d9d]
- Updated dependencies [aa41b15]
- Updated dependencies [7705d65]
- Updated dependencies [746464c]
- Updated dependencies [2a47520]
- Updated dependencies [ac20181]
- Updated dependencies [fa0a9ef]
- Updated dependencies [53b2c83]
- Updated dependencies [6fc73e3]
- Updated dependencies [6cdc0aa]
- Updated dependencies [b32b5f6]
- Updated dependencies [0fba21e]
- Updated dependencies [97d4f07]
- Updated dependencies [14e95e9]
- Updated dependencies [8323e90]
- Updated dependencies [8f8629d]
- Updated dependencies [f23caa9]
- Updated dependencies [44d5ee5]
  - @opengeni/db@6.7.0
  - @opengeni/contracts@5.8.0
  - @opengeni/core@5.3.0
  - @opengeni/config@3.4.0
  - @opengeni/runtime@4.8.0
  - @opengeni/tool-gateway@0.1.20
  - @opengeni/network@0.3.2
  - @opengeni/observability@0.8.39
  - @opengeni/capabilities@0.3.7
  - @opengeni/documents@0.8.42
  - @opengeni/events@0.4.40
  - @opengeni/artifact-tool@0.3.39
  - @opengeni/codemode@0.7.1
  - @opengeni/codex@0.2.33
  - @opengeni/github@0.8.4
  - @opengeni/interaction@0.4.47
  - @opengeni/storage@0.2.140
  - @opengeni/xai-subscription@0.1.6

## 5.5.0

### Minor Changes

- 697263e: The web client beacon (`POST /v1/client-errors`) now also admits closed, content-free operational signals discriminated by `signal`: key requests that failed before any HTTP response (`opengeni_client_request_failures_total{action,reason}`), live-stream health (`opengeni_client_stream_events_total{stream,event}`), and web vitals (`opengeni_client_web_vital{metric,page}` histogram). Error reports are unchanged.

### Patch Changes

- c13389d: Return an actionable 409 rather than an internal error when retained or linked
  records prevent workspace deletion. Preserve the failed transaction's rollback,
  audit history, existing authorization and quiescence fences, and do not dispatch
  external schedule cleanup. Document that no workspace retirement endpoint exists.
- 521ae01: Bound session stream replay pages by bytes before transferring event payloads. Stop interactive page sizing at the byte target and preserve complete oversized events, durable cursors, reconnect replay and tenant isolation.
- da4ba6f: Expose exact managed browser download discovery and workspace save through attempt-scoped tools and the typed Code Mode facade, retaining existing authority, integrity checks and operation identity.
- c60d38a: Include normalized effective OpenAPI operation destinations and the primary manifest URL in immutable revision identity. URL rotation no longer reuses a document-only revision, while equivalent destinations still deduplicate and existing immutable versions and installation fences remain intact.

  Classify known credential Connection rejection at install-time revalidation separately from internal failures. Missing or inaccessible references return 404, and inactive or incompatible references return 422 without weakening ownership, scope, or optimistic-concurrency checks.

- d1bb05c: Default omitted latency mode to standard for fresh agent-created sessions while preserving model and reasoning inheritance. Explicit faster modes retain model validation, and creation replay and later messages preserve accepted settings.
- 351cd79: Batch workspace model catalog provider reads within each request. Reuse authorized connection metadata and combine custom-model queries while preserving tenant isolation, provider limits, credential readiness and model selection.
- cbb3e36: A send that names a model no longer in the live catalog now returns its 422 with `details: { code: "model_unavailable", modelId }` (the status, code and message are unchanged). `@opengeni/react` maps it to plain composer copy, offers Edit message instead of a Retry that cannot succeed, and exports `COMPOSER_MODEL_UNAVAILABLE_MESSAGE` and `isModelUnavailableSubmissionError`.
- fcaf518: Settle browser and computer creation failures that occur before controller dispatch, while preserving dispatched operations and accepted controller bindings for reconciliation.
- Updated dependencies [12ef019]
- Updated dependencies [45e1b4f]
- Updated dependencies [09289aa]
- Updated dependencies [521ae01]
- Updated dependencies [1ac93e3]
- Updated dependencies [da4ba6f]
- Updated dependencies [697263e]
- Updated dependencies [b052ad3]
- Updated dependencies [56584f9]
- Updated dependencies [31e3771]
- Updated dependencies [76ff363]
- Updated dependencies [d2fe11d]
- Updated dependencies [c60d38a]
- Updated dependencies [d1bb05c]
- Updated dependencies [4a63d4f]
- Updated dependencies [946f6c3]
- Updated dependencies [7f70820]
- Updated dependencies [fb55322]
- Updated dependencies [7dc8eaf]
- Updated dependencies [82b6358]
- Updated dependencies [9b70b4a]
- Updated dependencies [f146f78]
- Updated dependencies [1f3e11a]
- Updated dependencies [91cc03e]
- Updated dependencies [3b7496e]
- Updated dependencies [c755ff4]
- Updated dependencies [e9b9730]
- Updated dependencies [1133a8e]
- Updated dependencies [351cd79]
- Updated dependencies [131eda2]
- Updated dependencies [cbb3e36]
- Updated dependencies [328eaaa]
- Updated dependencies [479ec20]
- Updated dependencies [351cd79]
- Updated dependencies [351cd79]
- Updated dependencies [fcaf518]
- Updated dependencies [404854d]
- Updated dependencies [70af8bb]
- Updated dependencies [103faae]
- Updated dependencies [3a921bf]
  - @opengeni/contracts@5.7.0
  - @opengeni/db@6.6.0
  - @opengeni/runtime@4.7.0
  - @opengeni/codemode@0.7.0
  - @opengeni/core@5.2.0
  - @opengeni/config@3.3.0
  - @opengeni/capabilities@0.3.6
  - @opengeni/observability@0.8.38
  - @opengeni/artifact-tool@0.3.38
  - @opengeni/codex@0.2.32
  - @opengeni/documents@0.8.41
  - @opengeni/events@0.4.39
  - @opengeni/github@0.8.3
  - @opengeni/interaction@0.4.46
  - @opengeni/storage@0.2.139
  - @opengeni/tool-gateway@0.1.19

## 5.4.1

### Patch Changes

- Updated dependencies [3a688de]
- Updated dependencies [5e1175d]
  - @opengeni/runtime@4.6.0
  - @opengeni/db@6.5.0
  - @opengeni/codemode@0.6.8
  - @opengeni/core@5.1.1
  - @opengeni/documents@0.8.40
  - @opengeni/events@0.4.38

## 5.4.0

### Minor Changes

- e5b0123: Release the developer-setup API-key preset and SDK mirror with its credential ceiling preserved across sessions, delegated tools, automations and scheduled runs. Include the scheduled setup-policy identity migration and the bundled skills-only developer setup guide.

### Patch Changes

- 4762e1a: Collect product usage analytics server-side, independent of browser analytics consent.

  Record throttled, batched presence for managed browser sessions and publish `opengeni_active_users{window}` from control workers. Add the `user.active`, `credits.granted` (grant class) and `connection.revoked` (provider class) lifecycle facts, live `opengeni_sessions_created_total{surface,created_by_kind,root}` and `opengeni_user_messages_total{surface}` counters, and database-derived `opengeni_credit_grants_total{grant_class}` / `opengeni_credit_granted_micros_total{grant_class}` that include trigger-written trial grants.

  Add an idempotent operator backfill (`bun run db:backfill-lifecycle-facts`) for lifecycle facts captured before the first lifecycle consumer registered.

  Give the logical workspace capture its own `opengeni_workspace_capture_revision_duration_seconds` histogram so it no longer collides with the physical capture histogram's label set in one worker registry.

- Updated dependencies [e5b0123]
- Updated dependencies [e5b0123]
- Updated dependencies [4762e1a]
  - @opengeni/contracts@5.6.0
  - @opengeni/core@5.1.0
  - @opengeni/db@6.4.0
  - @opengeni/runtime@4.5.0
  - @opengeni/artifact-tool@0.3.37
  - @opengeni/codemode@0.6.7
  - @opengeni/codex@0.2.31
  - @opengeni/config@3.2.1
  - @opengeni/documents@0.8.39
  - @opengeni/events@0.4.37
  - @opengeni/github@0.8.2
  - @opengeni/interaction@0.4.45
  - @opengeni/observability@0.8.37
  - @opengeni/storage@0.2.138
  - @opengeni/tool-gateway@0.1.18

## 5.3.0

### Minor Changes

- f874217: Make browser sign-in the default Claude subscription connection flow, with profile access for current usage/reset times and encrypted automatic token renewal. Reuse native workspace/organization connection ownership and access policy, bind one-use PKCE attempts to the human/browser/current generation, and preserve original model-request bindings across token renewal. Keep inference-only setup tokens as a clearly labelled fallback, and send JSON for browser usage-refresh mutations.
- b45621d: Fix embedded artifact viewing for external users by resolving fresh effective workspace grants, checking exact session associations on every request, and binding live editor tickets to their source session. Keep editor authority and reconnect reads current when clients or sessions change, and allow retrying temporary viewer configuration failures.

  Source-bound editor sockets renew a 15-second lease through the host proxy, rechecking product authorization; existing unbound console sockets are unchanged. Compact authenticated source tickets remain within the existing wire limit.

  Add server-only `@opengeni/sdk/session-proxy` helpers. Stream embedded Site HTML with backpressure and cancellation and enforce a 25 MiB actual-byte ceiling; oversized streams fail with `site_html_too_large`. Preserve the console's existing shared artifact components and list behavior.

  Allow PostgreSQL test fixtures to use an explicitly configured native server while preserving restricted-role and FORCE-RLS verification.

### Patch Changes

- 0bbe2e7: `installApiIntegration` accepts `autoApprovedTools`: selected write or destructive tools of a custom or curated API Integration (a curated definition may forbid specific operations) that run without per-call human approval, so scheduled and other unattended runs no longer wait forever on an approval. It needs `capabilities:manage`, passes organization integration policy again, and is declarative (omit it and every write tool asks again). Connector tool-permission and session approval-policy errors for API Integration ids now point to this setting.
- 55f1cdd: Checkpoint managed browsers before provider expiry through existing encrypted
  suspension receipts. Exact lease and controller claims fence capture, publication
  and cleanup; retries retain one operation and never recapture a committed artifact.
  Share browser authority derivation through leaf exports used by API and worker.
- 45d1301: Share the complete default model and reasoning-effort fallback between client config and omitted-model session creation when the deployment default is stably blocked.

  Preserve older nonempty allowedModels parsers when no model is admitted by returning one explicit unavailable legacyModelFallback hint, while keeping models as the exact admitted set and leaving creation gates unchanged.

  Keep cookie-only managed browser bootstrap unscoped so account reconciliation can load before actor-fenced workspace reads.

- 45d1301: Resolve caller-scoped client model lists and fresh session creation through the same workspace selection rules, including credential readiness, policy, and connection model permissions. Hide unavailable subscription models from public bootstrap, support an explicit workspace selector in client config, and allow an empty selectable model list.
- 04640d1: Use live Codex account catalogs for browser and agent model choices and automatic new-session defaults. Require exact model support on every permitted serving account, refresh expired credentials, and preserve provider unsupported-model explanations through the OpenAI SDK error envelope.
- b45621d: Revalidate live editor source-session authority in the mutation commit transaction, and enforce source-bound socket lease expiry independently of stalled authorization. Publish the session-proxy JavaScript entry and negotiate artifact support without breaking conversation bootstrap against older APIs.
- c7bb6f1: Stop deterministic goal retries for terminal or unavailable-model sessions,
  preserve frozen connector authority through voice delegation and handoff, and
  request advertised OAuth offline access for generic native MCP connections.
  Distinguish MCP teardown warnings from connection failures in safe telemetry.

  Freeze initial-turn connector accounts against executable workspace defaults,
  matching follow-up admission while preserving explicit selections and exclusions.

  Validate scheduled generated sessions against the full accepted agent
  configuration and instruction alias during queued recovery.

- 0bbe2e7: `previewApiIntegration` and `installApiIntegration` accept an inline OpenAPI document: `source: { kind: "openapi_document", sourceKey, document, baseUrl? }` (JSON or YAML, at most 8 MiB). `sourceKey` is the stable installation identity, server URLs must be absolute (or `baseUrl` given), and the preview echoes only the document's SHA-256. Calls still follow the deployment network policy, so a product on a private or loopback address still needs a public tunnel unless the operator enables private targets.
- 4566d7a: Filter browser and desktop inventories by the original chat's read permissions for every caller. Related-chat associations no longer make otherwise inaccessible resources discoverable.
- dd6795c: Explain known session-creation refusals for unavailable accepted workspace connections as non-retryable errors. Preserve authorization checks and original driver evidence without returning query text, credentials, or account details.
- 45d1301: Use the same stable model admission predicate for client config and direct session creation. Preserve creation during transient provider health or deployment credential-resolver uncertainty, while exposing optional per-model availability hints for degraded UI display.
- 0bbe2e7: `api_key` Connections now must store `{ headers: {...} }` or `{ placements: [...] }`; create and update reject any other shape (such as a bare `{ apiKey }`) with 422 instead of accepting it and failing every tool call later. The SDK types this as `ApiKeyConnectionCredential`. `previewApiIntegration` warns when the selected Connection does not place its credential where the API description declares.
- Updated dependencies [e01fc8e]
- Updated dependencies [a6ff780]
- Updated dependencies [6a97313]
- Updated dependencies [0bbe2e7]
- Updated dependencies [55f1cdd]
- Updated dependencies [6a97313]
- Updated dependencies [45d1301]
- Updated dependencies [45d1301]
- Updated dependencies [c8830e0]
- Updated dependencies [04640d1]
- Updated dependencies [fd5fb34]
- Updated dependencies [0bbe2e7]
- Updated dependencies [b45621d]
- Updated dependencies [b45621d]
- Updated dependencies [45d1301]
- Updated dependencies [f874217]
- Updated dependencies [b45621d]
- Updated dependencies [45d1301]
- Updated dependencies [c7bb6f1]
- Updated dependencies [0bbe2e7]
- Updated dependencies [79f4635]
- Updated dependencies [46e3a8e]
- Updated dependencies [f26c4f5]
- Updated dependencies [3545ca3]
- Updated dependencies [665e849]
- Updated dependencies [665e849]
- Updated dependencies [45d1301]
- Updated dependencies [45d1301]
- Updated dependencies [45d1301]
- Updated dependencies [45d1301]
- Updated dependencies [0bbe2e7]
- Updated dependencies [dd6795c]
- Updated dependencies [0bbe2e7]
- Updated dependencies [45d1301]
- Updated dependencies [5b48f00]
- Updated dependencies [5b48f00]
- Updated dependencies [5b48f00]
- Updated dependencies [0bbe2e7]
- Updated dependencies [6a97313]
  - @opengeni/db@6.3.0
  - @opengeni/contracts@5.5.0
  - @opengeni/agent-proto@0.6.1
  - @opengeni/core@5.0.1
  - @opengeni/interaction@0.4.44
  - @opengeni/capabilities@0.3.5
  - @opengeni/runtime@4.4.0
  - @opengeni/codex@0.2.30
  - @opengeni/config@3.2.0
  - @opengeni/xai-subscription@0.1.5
  - @opengeni/documents@0.8.38
  - @opengeni/events@0.4.36
  - @opengeni/codemode@0.6.6
  - @opengeni/artifact-tool@0.3.36
  - @opengeni/github@0.8.1
  - @opengeni/observability@0.8.36
  - @opengeni/storage@0.2.137
  - @opengeni/tool-gateway@0.1.17

## 5.2.0

### Minor Changes

- 3f9c757: An organization service key can change an existing external member's
  permissions in one shared workspace without removing and re-adding them:
  `PATCH /v1/organizations/:organizationId/workspaces/:workspaceId/external-members/:membershipId`
  (`updateExternalWorkspaceMember` in the SDK) with `{ operationId, permissions }`.
  It is keyed and idempotent like a grant, capped by the key's permissions, and
  never cancels or tears down work. Narrowing also advances the member's
  organization authorization revision so frozen authority re-checks on next use.
  Rolling migration 0540 adds the `update` action to the external membership
  operation ledger.
- f986809: Scheduled tasks can post to one Slack channel as the OpenGeni workspace bot. A person chooses the channel in the schedule editor ("Post to Slack" under Advanced), stored as `agentConfig.slackBotChannelId` next to `slackBotConnectionId`. Choosing or changing it needs a signed-in person with `connections:write`, and the bot must be a member of an active channel that is not shared with another organization. Agents, services and API keys cannot set or change it. `listScheduledTaskSlackChannels` in the SDK lists the eligible channels.

  Runs of such a task get two tools, `slack_bot_prepare_message` and `slack_bot_send_prepared_message`, which take no channel. Prepare saves the exact text; send posts it to the task's channel with the saved server-owned id as the Slack post operation id, so a retried send never posts twice. Both re-read the task at every call, so clearing or changing the channel takes effect immediately and never redirects an already prepared message. Rolling migration 0530 adds the private prepared-message table and its two capabilities.

- 1ea4c69: Show when a scheduled task's frozen access is out of date, let its owner refresh it, and tell the owner when a run could not use a connector.

  For the task owner (or, for a task without an owner, people who manage schedules), scheduled task reads include a read-only `policyDrift`: workspace default connectors the task lacks, connectors the workspace no longer sets up, default OpenGeni tools missing from an agent-created task's frozen creator policy, connectors whose chosen account can no longer be used, and connectors with no account although one is now available. `POST /v1/workspaces/:workspaceId/scheduled-tasks/:taskId/refresh-access` (SDK `refreshScheduledTaskAccess`) re-freezes exactly that with the calling person's current authority through the ordinary owner update path. Only a signed-in person may call it; API keys, services, delegated bearers and agents cannot, a changed task returns 409, and a refreshed creator policy keeps a frozen permission only while that person holds it, adds only the permissions its newly added tools need (within the default worker set and that person's grant), and never changes the creator session policy.

  Scheduled runs whose own turn recorded `tool.auth_needed` carry `accessFailures`, and `GET .../scheduled-tasks/attention` (SDK `listScheduledTaskAccessAttention`) lists schedules whose latest run failed that way until a later run succeeds. It also lists schedules the scheduler refuses before creating a run because a chosen connector account can no longer be used (`unavailableAccounts`, with a null `runId` and `firedAt`), checked at read time with the same account plan as the drift; each item carries the task's `executionDigest`. The web console shows a dot on the Schedules navigation item, a badge on the schedule's row, a notice on the schedule's page with a one-click refresh, and the failure on each run row.

  The refresh accepts an optional `leaveOut` naming default connectors and OpenGeni tools to keep off the schedule; it only narrows what the refresh adds. The schedule page's "Keep without these" hides those defaults in that browser for the reviewed task head and passes them as `leaveOut` when the owner refreshes.

  `@opengeni/contracts` exports `ScheduledTaskPolicyDrift`, `ScheduledTaskAccessConnector`, `ScheduledTaskRunAccessFailure`, `ScheduledTaskAccessAttention`, `ListScheduledTaskAccessAttentionResponse`, and `RefreshScheduledTaskAccessRequest`; `ToolAuthNeededReason` is unchanged but now declared earlier in the module. `@opengeni/db` adds `listScheduledTaskCreatorPolicies`, `listScheduledTaskRunAuthNeededEvents`, `listScheduledTaskAccessAttentionEvents`, `listActiveScheduledTasksWithConnectionAccounts`, and `ScheduledTaskHeadChangedError`, and `updateScheduledTask` accepts `expectedExecutionDigest` and `creatorFirstPartyPolicy`.

- 30414a0: Add the first-party `session_set_model` MCP tool for changing an existing session's future model and reasoning defaults without waking it or rewriting accepted work. Preserve ordinary target authorization and exact-attempt fencing, provide stable idempotent receipts across reconnects, and report canonical model, reasoning and latency settings in full session readback. Share effective defaults across prompt admission, goal continuation, compaction and scheduled snapshots so older queued or resumed turns cannot undo an explicit choice. Deploy API and workers from a matched source cohort before using the new operation.
- b37af05: New Slack tasks post a shorter first message. It is one sentence that links to the session ("OpenGeni started this task", with the routed workspace named inline when routing made a choice) and carries a single Stop button while the task runs. It no longer lists the connectors, repositories and Sandbox Environment the task started with. Stop (or replying `stop`) now swaps the button to Resume on the same message instead of posting a task controls card, and the button leaves the message when the task settles. New tasks have no Status button, no task controls card and no Make recurring link, and later messages in the thread no longer repeat the workspace. The one-time first-task hint is shorter, and `<command> info` suggests asking OpenGeni in the thread to repeat a task on a schedule when the person may and the Slack task tools include scheduling.

  The opening sentence is frozen on the interaction when its session binds (rolling migration 0537 adds `slack_interactions.start_message_line`), so repairs and button updates re-render identical bytes for the digest-bound post and update ledgers. Interactions bound before this change keep their previous messages byte for byte, including their Status, Stop and Resume buttons and task controls cards; their control buttons now render from their reserved handles whatever the handles' status, so an acknowledgement repair after a press no longer conflicts. `@opengeni/db` adds `listPendingSlackInteractionMessageActionHandles`, a `supersedeSiblings` option on `settleSlackInteractionActionHandles`, and `startMessageLine` on `SlackInteraction` and `bindSlackInteractionSession`.

  Breaking: `@opengeni/db` `bindSlackInteractionSession` no longer accepts `sessionDefaultsLine` (nothing writes that column any more; existing values are still read), and `getSessionFirstTurnConnectionAuthority`, which only rendered that line, is removed.

- 14990d0: A task started from Slack now starts from what the workspace offers every new session instead of the person's last website composer selection. Connectors follow the workspace default connector policy (including the person's own personal connections when that policy includes connected servers, still executable only through the frozen delegation snapshot), OpenGeni tools follow the workspace default selection, and the Sandbox Environment and its Variable Sets follow the workspace default. Only an explicitly chosen model carries over. Mentions, commands, DMs and shortcuts now always add the read-only Slack context tools, including when the workspace has its own default OpenGeni tool selection; reactions still do not.

  Repositories are the person's own recently used repositories in that workspace: those on the top-level sessions they started there in the last 30 days, most recent first, at most five, and only through their current entry in the workspace GitHub App catalog (same catalog and `github:use` permission as the website picker), on the default branch. Archived and empty repositories are skipped. A person with no recent repositories gets none; GitHub is asked only when there is something to look up, and an outage starts the task without repositories. These repositories are attached best effort.

  Repository resources gain an optional `optional: true` flag (contracts and SDK). A failed clone of such a repository logs a warning, is reported as `skippedOptionalRepositories` on the `repository-clone` operation event, and no longer fails sandbox setup; a repository without the flag keeps the strict behavior. `GitHubRepository` gains optional `archived` and `sizeKb`, filled from GitHub when reported.

  The Slack acknowledgement adds one line naming what the task started with, for example `Using connectors: Gmail, Linear; repos: opengeni.` It names only connectors the first accepted turn can reach, so a personal-only connector the person never connected is not claimed. The line is frozen on the interaction when its session binds (rolling migration 0529 adds the nullable `slack_interactions.session_defaults_line`), so a repaired acknowledgement re-renders identical bytes. A Slack message or a reacted-to message that links a workspace or session on a different deployment under the same parent domain (for example staging versus production) now carries a model-context note, so the agent says the link is for the other deployment instead of reporting the session as not found.

  Breaking: `@opengeni/core` removes `getActorNewSessionDefaults`. Use `getActorNewSessionModelChoice`, which returns only an explicitly chosen model policy. `@opengeni/db` adds `SlackInteraction.sessionDefaultsLine`, an optional `sessionDefaultsLine` input to `bindSlackInteractionSession` (written only by the bind that wins), `listRecentSessionRepositoryResources`, and `getSessionFirstTurnConnectionAuthority`.

### Patch Changes

- 01f50bf: Add a public, content-free `POST /v1/analytics-consent` beacon that counts
  answers to the web console's optional-analytics banner in
  `opengeni_analytics_consent_total{decision}` (refusals in
  `opengeni_analytics_consent_reports_rejected_total{reason}`), with a streamed
  128-byte body limit, a same-deployment `Origin` check and per-decision
  admission bounds, so product reports can state how much of the audience
  consent-gated analytics never sees. The wire grammar (path, closed `granted` /
  `denied` decision list, and body size limit) is exported from
  `@opengeni/contracts/analytics-consent-report`.
- 3f9c757: Bad client input no longer answers `500`. A request body that fails its schema
  is `400 validation_failed` naming each offending field (malformed JSON too); a
  server-side projection failure stays `500`. An unknown `/v1` method or path
  answers `405` (with `Allow`) or `404` before authentication, instead of the
  retryable `503` the session authorization layer used to return (for example
  `GET .../sessions/:id/tool-policy`). `PATCH /v1/workspaces/:id` with `settings`
  points at `PATCH /v1/workspaces/:id/settings`, and an Integration install whose
  `allowedTools` names a preview `operationKey` (or any unknown value) is a `422`
  listing the valid tool ids and the id each operationKey maps to.
  `PUT /v1/workspaces/external` (`ensureWorkspace`) accepts an omitted
  `accountId` from an organization API key, which creates the workspace in the
  key's own organization; every other caller must still send it.
- 304ddc5: Make the public API compatibility policy explicit and enforced
  (`docs/design/api-compatibility-policy.md`). Deprecated public routes now answer
  with standard `Deprecation`, `Sunset`, and `Link: rel="deprecation"` headers
  (exposed through CORS), and `OpenGeniClient` reports each deprecated route once
  through the new `onDeprecation` option (default: one `console.warn` per route;
  `false` silences it; `parseDeprecationNotice` is exported). The API no longer
  advertises its `x-opengeni-api-contract` revision to a bearer-authenticated
  caller that announced a different one, so published SDKs, which reject any
  other revision on every response, keep working across additive contract bumps.
- 3f9c757: The `x-opengeni-api-contract` fence is now a stale-browser-tab guard only.
  Cookie-authenticated (and unauthenticated local) mutations still need the exact
  revision and receive `409 API_CONTRACT_CHANGED` otherwise, but
  bearer-authenticated callers (API keys, delegated tokens) are admitted with an
  older revision or none, so a backend pinned to an older `@opengeni/sdk` keeps
  working across deployments. A truly breaking revision can still be refused for
  every caller through `REFUSED_API_CONTRACT_REVISIONS`. The SDK gains an
  `apiContract: "strict" | "compatible"` option: it defaults to `"strict"` only for
  a browser client without an `apiKey`, and otherwise no longer throws
  `OpenGeniApiContractMismatchError` from `getClientConfig()` or responses when
  the API advertises a newer revision.
- 378327b: Emit one `agent.message.completed` per assistant message with its `phase` and, when the provider sent one, its `messageId`. Runtime normalization read a text field that Agents SDK message items do not have, so no per-message completion or phase ever reached events. Deltas now carry the phase a Responses provider declares, also through compact delta coalescing. An undeclared message gets the SDK's own rule: `commentary` when the same response asks for client tool work (including a client tool search) or ends with a later message, `final_answer` for the message the SDK returns. A Responses message completes as soon as it finishes, before the next message streams, instead of after the whole response. The worker skips the phase-less settlement copy once the stream completed the final text.

  Commentary is activity: it no longer marks a session unread (rolling migration 0527 indexes the new attention predicate), wakes `session_wait` change mode, becomes a Slack post, or enters the SDK chat reply. A turn that settles with only commentary still replies with its latest note. When a human or API message's turn ends waiting for input (`wait_for_input`), settlement records its latest assistant message on `turn.completed` as `reply` (the output stays empty; a child an agent spawned and a scheduled, automation or maintenance session's first turn record none), so a status answer given before waiting again marks the session unread and becomes a Slack post with the requester mention while delivery stays open for the result; stored history keeps the provider's phase. The SDK chat fold completes each segment by `messageId`, so a note completed after its answer streamed never repeats the answer. The MCP conversation view labels commentary, `latest: "terminal"` skips it, and the React timeline knows a streaming note is commentary from its first delta. `phase` stays optional.

  Older SDK clients see the new completions too: their live reply now separates a note from the answer that follows it in the same response with a blank line (it was run together before), and `history()` lists each completed note as its own assistant message. Roll the API before the workers: an older API process next to a newer worker can briefly post notes to Slack, wake `session_wait` change mode on them, and mark sessions unread for them.

- 3f9c757: A non-UUID resource id in the URL path (for example a newer SDK calling
  `GET .../scheduled-tasks/attention` against a server without that route, which
  falls through to `.../scheduled-tasks/:taskId`) now answers 404
  `invalid_path_identifier` instead of an unhandled 500. Malformed UUIDs that do
  not come from the request path stay server errors.
- 6f28afd: A definitively lost managed Modal sandbox no longer dead-ends its sessions. Shared sandbox groups (a parent with its children) now get the automatic checkpoint fallback, and every member receives the durable filesystem-discontinuity warning. When no checkpoint can be restored automatically (no archive, an unverified or legacy archive, an invalid artifact, or a definitive, non-retryable content-integrity failure of the selected checkpoint), the whole quiescent group continues on a new empty workspace after a separate audited decision that warns every member the previous files are not available. Loss must be proven by a loss transition (a failed replacement box never counts), the empty workspace waits until the lost box is past its hard provider lifetime, other restore failures (including a missing archive object, now `archive_object_missing`, or unconfigured archive storage, now `archive_storage_unavailable`) retry the checkpoint with backoff and then wait for an operator, and a complete archive is never bypassed. Ambiguous provider states and live writers in any member still block, unknown command outcomes are never replayed, and the lost archive evidence is kept. Sessions stuck before this release recover on their next turn or Retry. The recovery projection adds `automaticLane` (`checkpoint` or `fresh_workspace`) and, for a timed wait, `availableAt` (when a Retry or a new message can decide again), and the failed-session banner says what Retry will do and when. Rolling migration 0548 requires warning protocol v3 to claim a session with an empty-workspace receipt.
- 32598eb: Expose content-free MCP phase timings and host-owned outbound trace correlation across gateway, credential, transport and persistence boundaries. Preserve W3C sampling flags, credential header semantics, exact execution authority and existing retry behavior.
- b591ea1: Support native Claude Messages with separate encrypted Anthropic API-key and Claude subscription setup-token connections, workspace access policies, streaming tools and thinking, prompt caching and usage accounting. Add connection UI and payment-source labels. Migration 0544 expands organization connection kinds and lifecycle validation.

  Pin the Claude subscription client identity headers, persist account/device metadata with encrypted credentials, and add request-scoped attribution. Existing token-only connections require replacement with identity metadata. The captured billing checksum remains unverified and is not replayed.

  Preserve Claude session identity across worker turns and recovery while keeping prompt lineage scoped to each run.

  Admit organization Claude models through session creation and lock their correct connection kind. Preserve Claude provider labels in the client catalog. Project initial system/developer instructions into Anthropic’s top-level system field so full agent sessions with skill instructions execute successfully.

  Polish Claude setup with local settings import, full-page token renewal, named model choices, provider marks, accurate subscription payment labels, and workspace discovery of organization-owned connections.

  Support workspace-owned Claude credentials, model generations, access controls and setup/account screens alongside organization connections. Migration 0545 expands workspace custom-model provider kinds. Gate Claude subscriptions behind OPENGENI_CLAUDE_SUBSCRIPTION_ENABLED (default off), leaving Anthropic API keys and other providers unchanged.

- 3f9c757: `deleteOrganizationWorkspace` (`DELETE /v1/organizations/:organizationId/workspaces/:workspaceId`)
  now accepts an organization API key with `workspace:admin`, so an integrating
  backend can delete the organization workspaces it provisions with
  `ensureWorkspace`. It previously answered 401 "managed human session required"
  to every key. Personal workspaces stay undeletable by keys, a read key gets 403,
  and the existing quiescence rules still apply.
- 3f9c757: Another member's private session is now indistinguishable from a missing one
  on every session route. Request-facing session authorization refuses a target
  the caller cannot see (including one that does not exist) as `404` before the
  route runs, instead of letting routes such as `GET .../queue`,
  `GET|PUT .../composer-draft`, `POST .../events` and `POST .../control` fail
  with a retryable `500` on the absent row. A missing session is now refused
  before request-body validation.
- 126a395: Make agent effort proportional to the request. The operational contract now asks for a direct answer with minimal tool use on simple asks, reuse of the earlier approach on repeat asks, one-sentence progress updates without a forced opening update, answer-first final responses, answers from web or published sources that are short but not partial (the best-supported finding, figures in the user's terms, and a source link beside each study or figure), and reading each Skill once without announcing it. A question asked mid-run gets an answer instead of restarting work; while work is still in flight the agent answers in one or two sentences in the user's terms, naming a blocker only when the user must act on it, and registers the wait again with the earlier reason and remaining time, even with an active goal, so its result still resumes the agent without pushing back a timed recheck, and a question alone no longer resumes a paused goal. Answers stay in chat by default; a document Artifact is created only when the user asks for one or the deliverable is large or meant to be kept or shared, and a session no longer creates a goal only to declare a document. The default persona is a general assistant; it works on a branch with a pull request only when the repository has a remote and git provider credentials, and otherwise leaves changes in the working tree without branch or pull request talk unless the user asks, saying only that the changes are not pushed when the repository has a remote, and the Sites and visualize Skill descriptors apply when the user asks or clearly benefits.
- 7a08660: Make a finished child's result carry its answer. An idle `child_terminal_result` now includes optional `payload.finalAnswer`: the child's newest result-bearing answer, frozen by the idle settlement, bounded to 8 KiB UTF-8 with a head/tail truncation marker and a `session_events` pointer to the full text (`childTerminalResultFinalAnswer`, `CHILD_TERMINAL_RESULT_FINAL_ANSWER_MAX_BYTES`). No answer is copied when the child's newest turn failed, was cancelled or superseded, or stopped at a segment limit. A turn claimed only to continue the child's goal (for example one that confirms and completes the goal after the answer) no longer replaces the answer: the answer is reported with that turn's output after it as `finalAnswer.goalContinuations`, whole when the parts fit the bound (`childTerminalResultFinalAnswerWithGoalContinuations`). Parts that do not fit are reported as the newest part, marked truncated, with `omittedSequences` and a `nextAction` that reads every part, so a child working across goal continuations still reports its final report. The walk stops at a non-answer outcome and at the child's newest goal activation, and a window holding only continuations reports the newest answer alone. The worker's enrichment upsert now keeps the committed answer and evidence instead of replacing them, and an untruncated answer serves as the parent claim's consumption evidence. When a parent's exact live attempt reads a direct child's complete answer through `session_wait` or `session_events` in its own model call (the worker now marks first-party calls with `_meta.opengeniCaller`, `FIRST_PARTY_MCP_CALLER_META_KEY`; Codemode calls do not count), the answer is recorded on the reading turn (`metadata.consumedChildAnswers`, `recordConsumedChildAnswers`) and `session_wait` stops counting that child's result as own pending input (`listOutstandingSessionSystemUpdatesForAttempt`). The attempt's successful completion settlement supersedes each still-pending idle result whose every part it received (`consumed_by_parent_read`), and a result the child commits after that completion is inserted already consumed, without a wake. A read by an attempt that fails or is interrupted suppresses nothing. The operational contract and the `session_create`, `session_wait`, `session_get`, `session_send_message`, and `wait_for_input` descriptions now price a child, prefer a direct answer or reusing an existing child, and steer multi-minute waits to `wait_for_input` instead of alternating `session_wait` and `session_get`. No tool is capped or removed.
- 11151c6: Support a lossless scheduled-task model and reasoning patch through MCP, HTTP and the SDK. Preserve unrelated stored configuration and existing-session settings, keep normal authority validation, and reject concurrent execution-config changes instead of overwriting them.
- 1ffeb7c: The session terminal, Files, Git and desktop viewer open again for sessions whose Sandbox Environment has default Variable Sets the session did not select itself. A Variable Set the session can no longer use now answers 403 with its id instead of a bare 500, and the API logs the cause.
- 769300e: Slack task delivery now converts model-authored Markdown to Slack mrkdwn at the Slack sink. Progress posts, the recorded `reply`, final results, the terminal update of a coalesced progress post, and approved shared-result publications turn headings into bold lines, `**bold**` into `*bold*`, `[label](https://...)` into `<https://...|label>`, and bullets into `•`, while fenced code blocks and inline code stay byte for byte. Provider citation handles (U+E200 `cite` tokens) are removed before posting. Stored session events and history keep the exact text. An operation that an earlier release already bound to the unformatted bytes keeps them: the post and update ledgers report the digest conflict before any Slack write, and delivery retries once with the unformatted bytes under the same operation id.
- bcd9988: Give the model the current time without a tool call, and ask supported models for shorter answers. Each claimed user message now carries a separate `[Message sent <weekday> <date> <HH:MM> UTC]` part taken from the turn's durable acceptance time, and each delivered machine-input batch states its `deliveredAt` and every member's `createdAt` (scheduled occurrences add `Delivered:` and `Created:` lines). The times are persisted with the history row, never computed at inference time, and never enter `Agent.instructions`. Agent turns on the Codex subscription, direct OpenAI Responses and Azure OpenAI Responses routes send `text.verbosity: "low"` for GPT-5-family and later models; the new optional `textVerbosity` agent option is omitted everywhere else, so Gateway, OpenRouter, SuperGrok, chat and other compatible routes are unchanged. `reasoning.summary` is unchanged. Realtime voice-call history now keeps a user message's separate parts on separate lines.
- b5a77df: Make rejected tool arguments actionable. When a call does not match the tool's advertised input schema, the gateway error now names each missing, mistyped, or unexpected property (for example `missing required property "context"`), reports up to eight problems plus a count of the rest, and never quotes argument values. `ToolGatewayInputValidationError` gains `issues`, `omittedIssueCount`, and `summary`. The accept/reject decision still stops at the first error; the all-errors pass runs only after a rejection, only for arguments up to 64 KiB serialized, and never runs a `pattern` on a string longer than that subschema's `maxLength`.

  A model MCP call rejected this way now reads "The tool was not called because its arguments do not match the tool's input schema: ... Correct the named properties and call the tool again." instead of "Please try again", so the model fixes the arguments rather than resending the same call. Other thrown MCP failures keep the existing wording. The workspace tool HTTP call and approval routes return the same summary on their `422` (`code: "validation_failed"`, `details.code: "invalid_tool_arguments"` with `issues` and `omittedIssueCount`); the previous body carried only the bare code as its message.

- d1f4724: Every accepted turn now records the product surface its request entered through: `web`, `slack`, `api_key`, `embedded`, `scheduled`, `agent`, `voice`, `site`, `automation`, `mcp`, or `system`. Slack, realtime voice, automations and maintenance name their surface; other requests derive it once from the verified access path (a managed or local browser session is `web`, an API or configured key is `api_key`, signed delegation or an external actor is `embedded`, workspace MCP OAuth is `mcp`, an agent attempt is `agent`, and a validated Site origin is `site`, including follow-up Send and Steer from the Site bridge). A scheduled occurrence records `scheduled` and another agent's message records `agent`, so scheduled runs no longer look like generic system work; other machine turns inherit the session's latest surface. `origin` is unchanged. Embedding hosts that call core directly can pass `surface` to `createSessionForRequest` and `acceptSessionUserMessage`.

  The durable host export carries `surface` and `modelProvider` (the provider family from the turn's execution policy, with operator-configured providers reported as `registry`) on session events and usage facts, and `toolFamily` on `agent.toolCall.created` (a first-party tool name, `integration:<reviewed domain>`, or `custom`). The worker stamps `toolFamily` on the tool-call event payload. All values come from fixed lists and carry no content. Rolling migration 0533 adds the immutable, checked `session_turns.surface` column, the three export columns, and the `host_export_claim_analytics_sidecars` companion, which inherits the claim function's exporter grants. Published export function signatures are unchanged.

- c823664: New scheduled tasks and new web sessions now pick up the workspace default Sandbox Environment and the default Variable Sets it carries. A scheduled task that omits `rigId` stores the workspace default at creation, the way session create resolves it (an existing-session task keeps its target session's environment, a Connected Machine task stores none, and `null` still opts out); a later change to the workspace default does not move an existing task. Binding an environment to a task's generated sessions, whether by default, by an explicit `rigId` on create or edit, or by switching an existing-session task to generated sessions, now requires permission to attach that environment's default Variable Sets, as session create already did. In a workspace with a default, a Sandbox Environment picked in the composer applies to that session only and is no longer carried into the next new-session form, so later sessions return to the workspace default.
- Updated dependencies [3dc46a8]
- Updated dependencies [01f50bf]
- Updated dependencies [3f9c757]
- Updated dependencies [378327b]
- Updated dependencies [872391f]
- Updated dependencies [aad6598]
- Updated dependencies [6146167]
- Updated dependencies [8d2bcdf]
- Updated dependencies [8019cac]
- Updated dependencies [e14db2a]
- Updated dependencies [e917ce3]
- Updated dependencies [a5e93ba]
- Updated dependencies [cb25b14]
- Updated dependencies [d480872]
- Updated dependencies [3f9c757]
- Updated dependencies [056997b]
- Updated dependencies [c4d0d1a]
- Updated dependencies [3b58ff8]
- Updated dependencies [a6644b6]
- Updated dependencies [a6644b6]
- Updated dependencies [9732749]
- Updated dependencies [6f28afd]
- Updated dependencies [32598eb]
- Updated dependencies [a6854a7]
- Updated dependencies [b591ea1]
- Updated dependencies [5ab0b13]
- Updated dependencies [a1b6b8e]
- Updated dependencies [a82657f]
- Updated dependencies [cabfc5e]
- Updated dependencies [f68b176]
- Updated dependencies [3f9c757]
- Updated dependencies [8669490]
- Updated dependencies [126a395]
- Updated dependencies [359382e]
- Updated dependencies [2088678]
- Updated dependencies [8d19289]
- Updated dependencies [7a08660]
- Updated dependencies [57f030c]
- Updated dependencies [3f9c757]
- Updated dependencies [3f9c757]
- Updated dependencies [3f9c757]
- Updated dependencies [f986809]
- Updated dependencies [1ea4c69]
- Updated dependencies [11151c6]
- Updated dependencies [1ffeb7c]
- Updated dependencies [30414a0]
- Updated dependencies [740bebd]
- Updated dependencies [514f8ea]
- Updated dependencies [b28d5fa]
- Updated dependencies [b37af05]
- Updated dependencies [e193b13]
- Updated dependencies [14990d0]
- Updated dependencies [95c700a]
- Updated dependencies [22e8ebf]
- Updated dependencies [b99fd06]
- Updated dependencies [bcd9988]
- Updated dependencies [b5a77df]
- Updated dependencies [d1f4724]
- Updated dependencies [6f4be14]
- Updated dependencies [c823664]
  - @opengeni/runtime@4.3.0
  - @opengeni/contracts@5.4.0
  - @opengeni/events@0.4.35
  - @opengeni/db@6.2.0
  - @opengeni/config@3.1.1
  - @opengeni/codex@0.2.29
  - @opengeni/core@5.0.0
  - @opengeni/storage@0.2.136
  - @opengeni/observability@0.8.35
  - @opengeni/tool-gateway@0.1.16
  - @opengeni/github@0.8.0
  - @opengeni/codemode@0.6.5
  - @opengeni/artifact-tool@0.3.35
  - @opengeni/documents@0.8.37

## 5.1.0

### Minor Changes

- 585f2c1: Add an operator-disabled ephemeral Chromium BrowserSession mode for disposable sandbox verification. Explicit requests use isolated browser contexts within a trusted actor and placement partition, preserve existing private-profile defaults, and become terminal after shared process loss instead of silently recreating or replaying work.

### Patch Changes

- e18f72b: Allow explicitly selected headless Lightpanda BrowserSessions on Connected Machines with a provisioned, digest-verified native executable. Preserve Chromium as the default and reject engine substitution on attached or external placements.
- Updated dependencies [74e0dfb]
- Updated dependencies [1fa1216]
- Updated dependencies [1842911]
- Updated dependencies [d83d5d0]
- Updated dependencies [9d0c1bb]
- Updated dependencies [585f2c1]
- Updated dependencies [ec707de]
- Updated dependencies [a63a029]
- Updated dependencies [b9482ea]
- Updated dependencies [4124c7c]
- Updated dependencies [82fa577]
- Updated dependencies [3aab8f9]
- Updated dependencies [2563950]
  - @opengeni/config@3.1.0
  - @opengeni/runtime@4.2.0
  - @opengeni/contracts@5.3.0
  - @opengeni/db@6.1.1
  - @opengeni/observability@0.8.34
  - @opengeni/core@4.0.5
  - @opengeni/documents@0.8.36
  - @opengeni/github@0.7.18
  - @opengeni/storage@0.2.135
  - @opengeni/artifact-tool@0.3.34
  - @opengeni/codemode@0.6.4
  - @opengeni/codex@0.2.28
  - @opengeni/events@0.4.34
  - @opengeni/tool-gateway@0.1.15

## 5.0.0

### Major Changes

- f48191e: Key managed sign-in, sign-up, verification, and password-reset rate limits, the address recorded on auth sessions, and every other API abuse quota on one trusted request source address, with IPv6 clients keyed on their /64. Managed auth adds explicit per-client-address limits and two-tier per-email throttles (per email and address, then per email), the browser session-set sign-in returns `Retry-After` on a per-email refusal, and the managed-auth database pool keeps serving when the server closes its connections instead of crashing the API.

  Breaking: `OPENGENI_API_TRUSTED_PROXY_HOPS` (optionally narrowed by `OPENGENI_API_TRUSTED_PROXY_CIDRS`) replaces `OPENGENI_MCP_OAUTH_TRUSTED_PROXY_HOPS` and `Settings.mcpOauthTrustedProxyHops` is now `Settings.apiTrustedProxyHops`. API startup and runtime-artifact generation fail while the old variable is set to anything but `0`; rename it. Managed deployments behind a proxy must now set `OPENGENI_API_TRUSTED_PROXY_HOPS`: Better Auth previously read a single-value `X-Forwarded-For` by default and now ignores forwarding headers unless the hop count is declared, so without it every user shares the proxy's address and its sign-in and sign-up limits.

### Minor Changes

- b6d65a1: Add `OPENGENI_API_METRICS_PORT`. When it is set, the API serves `GET /metrics` only on that dedicated internal listener and never on the public API port, so an ingress that forwards every path to the API cannot publish Prometheus metrics. The listener applies the same deployment-key rules as before. Leaving it unset keeps the existing single-port behavior. The Helm chart now sets it by default (`api.metricsPort: 9464`). Upgrade note: on a cluster that enforces NetworkPolicy, only the bundled collector and `networkPolicy.monitoring` reach that port, so set `networkPolicy.monitoring` for any other Prometheus that scrapes the API. Managed-auth email verification now signs the user in on the first successful link click in the default `legacy` session-set mode, and every verification email tells a recipient who did not sign up to ignore it.
- 1a427e0: Add the optional Jev-backed `code_search` agent tool. It finds where something is implemented, configured or decided in the workspace in one call and returns verbatim, line-numbered passages with a coverage status. It is controlled by `OPENGENI_CODE_SEARCH_MODE` (`off` by default, `opt_in`, `default_on`, or `experiment` for a fixed per-session half), the `OPENGENI_JEV_*` settings, and a per-workspace `codeSearchEnabled` setting (`null` follows the deployment). Each session freezes its decision when it is created (`sessions.code_search_enabled`, rolling migration 0520, exposed as `codeSearchEnabled` on the session), and children keep their parent's, so later setting changes never add the tool to a running session's cached prompt; only the deployment switch-off and a workspace Off, and undoing them, reach running sessions. Each call records Jev usage per workspace. The Jev key stays on the server (API and worker processes) and never reaches a sandbox or Connected Machine, which only run allowlisted read-only ripgrep and file reads. Windows Connected Machines do not get the tool. `tool_search` now lists every tool the query names exactly before BM25 results.
- d582db0: Guard the unauthenticated local development API against browser attacks. In `local` access mode with `OPENGENI_ENVIRONMENT=local`, the API now answers only requests whose `Host` names this computer, which blocks DNS rebinding: loopback and the hosts of `OPENGENI_WEB_BASE_URL`, `OPENGENI_PUBLIC_BASE_URL`, `OPENGENI_GITHUB_APP_MANIFEST_BASE_URL`, and the new `OPENGENI_LOCAL_ALLOWED_ORIGINS` for browsers, plus sandbox-only names (`host.docker.internal` with the Docker sandbox, and the hosts of `OPENGENI_MCP_URL` and `OPENGENI_MCP_INTERNAL_URL`) that serve only the Codemode, first-party MCP, and Git broker routes and refuse browser requests. Refused requests are logged once per distinct `Host` or `Origin`. Browser requests are accepted only from the configured web origin, the API's own address, or an exact origin listed in `OPENGENI_LOCAL_ALLOWED_ORIGINS`; any other `Origin` gets 403, and local mode no longer answers with wildcard CORS. Requests without an `Origin` (the SDK, servers, sandbox callbacks) are unaffected. Managed and configured access modes, and local access mode under any other `OPENGENI_ENVIRONMENT`, are unchanged.

### Patch Changes

- 9cd1d23: Integration OAuth callbacks now land on a real page when they fail. A callback whose correctly signed state is only too old returns to that workspace's Plugins page with `reason=state_expired`; a tampered or foreign state returns to `/integrations` with `reason=state_invalid`, which the web app forwards to the current workspace. Atlassian, Google Drive, and Fiken now report those reasons (and `state_replayed` for a reused link) instead of `http_400`, `invalid_state`, `state_reused`, or `callback_failed`. Clicking Cancel at the provider reports `reason=access_denied` instead of an expired attempt. MCP, Integration Definition, social, Fiken, and personal GitHub OAuth starts default their return path to `/workspaces/:id/plugins`; Atlassian, Google Drive, and the Slack bot install keep their validated `/workspaces/:id/capabilities` path, which the web app's legacy redirect now forwards with the callback outcome. GitHub App browser routes (connect, setup, install and OAuth callbacks, installation select and configure, manifest callback) render a readable page with a way back instead of a JSON error body, including an organization policy denial and unexpected failures, keeping the status the API error handler gives. `@opengeni/github` adds `inspectSignedState`, which verifies a signed state without its age limit for explaining failures only.
- 6fd328b: Restore a browser session when ending fails before controller dispatch.
- 9b9c6df: Mark a BrowserSession lost when its controller definitively reports that the browser no longer exists during suspension.
- fa12bd4: Keep detached NATS subscription loops from rejecting the process: a poison message or throwing consumer is dropped and logged, and a subscription error such as a permissions violation ends only that subscription instead of reaching the API's fatal unhandled-rejection boundary. A session or workspace-control SSE stream whose live subscription ends fails retryably so the client replays from Postgres, and the auth-callout, Codemode request, and agent-event responders resubscribe with bounded backoff; every unexpected end is counted in `opengeni_nats_subscription_terminations_total` and alerts. Long-lived NATS connections keep reconnecting through repeated auth errors. A freshly created sandbox that misses its command-readiness budget is terminated and replaced at most once per turn attempt after a jittered pause, with outcomes in `opengeni_sandbox_readiness_replacements_total`, and Codex/xAI capacity-wait wakes are spread by a bounded replay-safe jitter so a capacity reset no longer resumes every waiting turn at once.
- bd365b7: Add a public, content-free `POST /v1/client-errors` beacon that counts web
  client failures in `opengeni_client_errors_total{kind}` with per-kind admission
  bounds, a streamed 512-byte body limit and a same-deployment `Origin` check, and
  admit its grammar-validated route pattern and bundle revision in public
  structured logs. The shared wire grammar is exported from
  `@opengeni/contracts/client-error-report`.
- Updated dependencies [f3d178b]
- Updated dependencies [084616e]
- Updated dependencies [9cdeef1]
- Updated dependencies [b6d65a1]
- Updated dependencies [1a427e0]
- Updated dependencies [d582db0]
- Updated dependencies [cbb7aa4]
- Updated dependencies [9cd1d23]
- Updated dependencies [6fd328b]
- Updated dependencies [9b9c6df]
- Updated dependencies [6eb431b]
- Updated dependencies [f11a3e3]
- Updated dependencies [48a8774]
- Updated dependencies [a307c83]
- Updated dependencies [51aa35e]
- Updated dependencies [e422b62]
- Updated dependencies [fa12bd4]
- Updated dependencies [36e1764]
- Updated dependencies [f2ee81e]
- Updated dependencies [f48191e]
- Updated dependencies [c1756ef]
- Updated dependencies [bd365b7]
  - @opengeni/runtime@4.1.0
  - @opengeni/contracts@5.2.0
  - @opengeni/config@3.0.0
  - @opengeni/db@6.1.0
  - @opengeni/github@0.7.17
  - @opengeni/core@4.0.4
  - @opengeni/storage@0.2.134
  - @opengeni/events@0.4.33
  - @opengeni/observability@0.8.33
  - @opengeni/artifact-tool@0.3.33
  - @opengeni/codemode@0.6.3
  - @opengeni/codex@0.2.27
  - @opengeni/documents@0.8.35
  - @opengeni/tool-gateway@0.1.14

## 4.1.2

### Patch Changes

- f4192b2: Restore an active browser session when a suspension fails before controller dispatch.
- Updated dependencies [6de2d5d]
- Updated dependencies [f4192b2]
  - @opengeni/runtime@4.0.3
  - @opengeni/db@6.0.3
  - @opengeni/core@4.0.3
  - @opengeni/documents@0.8.34
  - @opengeni/events@0.4.32

## 4.1.1

### Patch Changes

- 8ae84ec: Preserve Fiken's connection-derived catalog status so session OAuth completion
  can attach its tools. Distinguish connected integrations awaiting human tool
  selection from connections needing reconnection, and report readiness only for
  Fiken tools available in the current attempt.
- Updated dependencies [31cf6ac]
- Updated dependencies [c41aecd]
- Updated dependencies [23f4717]
- Updated dependencies [8ae84ec]
- Updated dependencies [d0b5efd]
- Updated dependencies [c41aecd]
- Updated dependencies [e65a4ac]
- Updated dependencies [7217a79]
- Updated dependencies [22b2dd5]
  - @opengeni/config@2.1.1
  - @opengeni/contracts@5.1.1
  - @opengeni/core@4.0.2
  - @opengeni/codex@0.2.26
  - @opengeni/runtime@4.0.2
  - @opengeni/db@6.0.2
  - @opengeni/documents@0.8.33
  - @opengeni/github@0.7.16
  - @opengeni/storage@0.2.133
  - @opengeni/codemode@0.6.2
  - @opengeni/artifact-tool@0.3.32
  - @opengeni/events@0.4.31
  - @opengeni/observability@0.8.32
  - @opengeni/tool-gateway@0.1.13

## 4.1.0

### Minor Changes

- 86c710a: Expose a first-party Connected Machine enrollment-token tool with existing enrollment-management authority, short-lived tokens and deployment-bound installer commands. Include agent guidance without introducing an additional approval flow.

### Patch Changes

- f60ca2b: Raise Skill folder limits eightfold to 1,024 files, 2 MiB per file, and 8 MiB total, while retaining bounded reads and existing validation.
- 38b9857: Track child unread attention from meaningful content rather than housekeeping, and acknowledge complete parent-consumed results for the exact initiating human. Preserve newer unseen work and manual attention intent, decode retained evidence losslessly, and reconcile proven historical consumption conservatively. Requires maintenance migration 0503 before starting the matching attention-aware writers.
- 90e089a: Add a rollout-gated short MCP OAuth state that stores encrypted, time-limited callback context in Postgres. Preserve legacy in-flight callbacks and one-use replay protection.
- 58eb331: Trust successful immutable Site upload writes instead of requiring immediate read-after-write visibility. Observe conditional-write winners and editable source with the existing bounded missing-object retry policy, preserve provider errors, and never replay writes during read recovery.
- 59682ac: Fix Slack workspace picker cards rejected with invalid_blocks by separating repeated action IDs into distinct provider blocks. Preserve existing operation receipts and click handles for safe retries and apply the same serialization to message updates.
- b1ad0c6: Start Slack tasks with the initiating user's saved website repositories, variable sets, compute and tool selections in the destination workspace. Preserve draft content, explicit empty tools, and ordinary resource authorization.
- Updated dependencies [701ea95]
- Updated dependencies [e9c4379]
- Updated dependencies [a642885]
- Updated dependencies [793a6c9]
- Updated dependencies [d92af11]
- Updated dependencies [f60ca2b]
- Updated dependencies [56ddcfb]
- Updated dependencies [a11d810]
- Updated dependencies [86c710a]
- Updated dependencies [38b9857]
- Updated dependencies [ab3adb3]
- Updated dependencies [2f8bc58]
- Updated dependencies [a11d810]
- Updated dependencies [90e089a]
- Updated dependencies [a184108]
- Updated dependencies [b1ad0c6]
- Updated dependencies [a463199]
- Updated dependencies [5fbb333]
  - @opengeni/runtime@4.0.1
  - @opengeni/codex@0.2.25
  - @opengeni/config@2.1.0
  - @opengeni/db@6.0.1
  - @opengeni/contracts@5.1.0
  - @opengeni/core@4.0.1
  - @opengeni/documents@0.8.32
  - @opengeni/github@0.7.15
  - @opengeni/storage@0.2.132
  - @opengeni/events@0.4.30
  - @opengeni/artifact-tool@0.3.31
  - @opengeni/codemode@0.6.1
  - @opengeni/observability@0.8.31
  - @opengeni/tool-gateway@0.1.12

## 4.0.0

### Major Changes

- 1bfb6a4: Remove Packs and their Workflow templates from the application, public clients,
  runtime, and active database schema. Plugins, Skills, Connections, sandbox
  environments, Knowledge, scheduled tasks, and event automations remain independent.

  PR Review now has its own setup authority and fixed automation template. Generic
  automation routes cannot mutate review-owned sources or triggers. The API contract
  revision changes; deploy matching server and client versions together.

  Migration 0482 is a destructive maintenance cutover: drain all API and worker
  database clients, settle Pack-related operations and queued Pack automation work,
  then apply migrations and provision roles before starting only matching binaries.
  It removes Pack data without a compatibility layer or data-preservation migration.
  Historical events mixing Pack and independent automation work block the cutover
  for explicit operator resolution; independent execution history is never silently deleted.
  Customized, shared, and re-scoped Skills, Connections, and session history are
  preserved; source-only Skills lose their active distribution owner.

### Minor Changes

- 1c924ed: Add authorized, resumable literal search of saved user and completed assistant
  messages, including unloaded history. Workspace search can return one
  representative match per session; in-session Find returns every occurrence with
  stable event identity and original-text UTF-16 offsets. Requests and browser
  result batches remain bounded, with explicit continuation and provisional counts.

  Expose bounded exact-sequence history navigation and message highlighting for
  React hosts. The web console connects a contextual session-search dialog to
  full-history Find, preserves search state across navigation, and keeps ended
  conversations readable. Tool output, reasoning and unfinished delta-only
  assistant messages are outside the initial searchable scope. Exact Markdown
  matches use a labeled source excerpt that stays in place when Find closes;
  readers can explicitly restore the formatted message.

- 132b945: Add organization-owned integration acquisition policy with a discoverable catalog,
  revisioned administration API and SDK, and organization settings. Enforce selected
  provider and custom-protocol permissions on supported setup and installation paths
  at preparation and persistence boundaries.

  Preserve ordinary ownership and authorization, exact completed-request replay,
  unchanged reconciliation, cancellation and other reducing operations. Existing
  connection execution and credential refresh are not revoked by this policy.
  Deployment-configured tools and embedding-host session-local MCP configuration
  retain their existing admission rules; this is not a network or execution allowlist.

  Apply the organization integration policy migration and matching role provisioning
  with the matching runtime before enabling the setting. Older runtimes do not enforce
  the new acquisition policy. See `docs/organization-integration-policy.md` for the
  administration, identity, persistence and recovery contract.

### Patch Changes

- a6d3e4a: Route persistent behavior to scoped workspace instructions or applicable Skills
  instead of retrieval-only Knowledge. Make the routing and safe instruction-edit
  guidance unconditional, reinforce it in save tools and Skill guidance, and retain
  the existing scope and Agent learning controls.
- c64a94f: Support simultaneous authorized personal and workspace MCP account attachments with immutable account-qualified routing, sender isolation, and scheduled execution binding. Move attachment controls inside Connectors with readable ownership labels; keep account setup on the Capabilities page.
- 348e54d: Use Sandbox Environment terminology in user-facing controls, errors, tool descriptions, and runtime guidance. Existing rig routes, tool names, IDs, permissions, and stored definitions remain unchanged.
- 9de8e51: Route missing integration setup through provider-neutral catalog discovery and the shared human authorization card, with an explicit next action for every eligible catalog integration. Continue account selection and installation through owner authorization without an extra launch click, and open repository configuration in a separate tab.
- c702159: Stop retrying permanent runtime database posture and configuration failures as
  connection errors. Validate local startup prerequisites, prevent overlapping
  launchers from rotating live database credentials, and check database posture
  before building the development sandbox.
- c45ce34: Return MCP OAuth clients through 200 HTML after consent, and keep the clicked Authorize or Deny decision when the form disables its buttons.
- 3977932: Polish MCP OAuth consent for every client: shared OpenGeni chrome, organization and workspace pickers at authorize time, tokens that follow the chosen workspace, and token exchange that accepts any registered redirect URI.
- 855f1dd: Use webview-safe OAuth consent CSS and return clients to the app automatically after approve, without a second Continue click.
- c8bb974: Accept native MCP OAuth clients during dynamic registration: ignore extra RFC 7591 metadata, allow custom-scheme redirect URIs, and return a continue page after consent instead of a raw redirect that embedded browsers drop.
- 9d9b94b: Keep the published dependency closure aligned with the updated plugin removal
  contracts. The SDK exposes named removal outcomes and optional preview-token
  confirmation alongside the existing installation-version check.
- a6251eb: Add isolated async trace context, parent/link export, bounded trace batching and
  retry health, and opt-in protected failure diagnostics independent of the
  application database. Preserve the public telemetry privacy projection.
- d3672c0: Measure workspace capture gate waits on every routed sandbox operation, including
  mid-turn and API-direct operations, without changing provider-call accounting or
  admission guarantees. Record physical warm capture and publication duration at
  actual settlement, including captures that outlive the initiating caller.
- 6ed7dfb: Give session-message search a dedicated bounded HTTP metric label so its request latency and failures can be distinguished from unknown routes without recording search text or workspace IDs.

  The stock web app debounces committed search queries, keeps partial results on transient failures, and resumes failed scans from their last successful continuation instead of discarding progress. Authorization failures still clear retained content.

  Reduce long-message search database work by reusing the already-authorized event identity and scoped transaction, and coalescing adjacent scalar windows within the existing per-request budget. Literal Unicode matching, lossless offsets, live visibility checks, and ordinary conversation slice bounds are preserved.

- f7c9169: Support verified-email Google and GitHub sign-in linking and personal sign-in
  method management. Preserve canonical user ownership and email-verification
  checks, require recent authentication for sensitive changes, prevent removal of
  the last usable method, and respect explicit provider disconnection until a
  verified reconnect. Surface actionable callback feedback and security
  notification outcomes without granting integration access.
- 0ea365c: Route user-facing reports, including secondary audit outputs, to native document
  Artifacts before authoring. Persist explicit report requirements and require
  server-verified current-head inspection evidence at goal completion, preserving
  ordinary chat, internal worker findings, code navigation and explicitly requested
  local-file workflows. Keep unavailable or failed report delivery incomplete
  instead of silently substituting sandbox links.
- Updated dependencies [b1adc9f]
- Updated dependencies [a6d3e4a]
- Updated dependencies [4ddab4a]
- Updated dependencies [6d0a4de]
- Updated dependencies [59bad3f]
- Updated dependencies [c64a94f]
- Updated dependencies [c387603]
- Updated dependencies [1c924ed]
- Updated dependencies [c31a951]
- Updated dependencies [f90d628]
- Updated dependencies [348e54d]
- Updated dependencies [c6f98cc]
- Updated dependencies [aa09567]
- Updated dependencies [d1ab270]
- Updated dependencies [f90d628]
- Updated dependencies [c3f1705]
- Updated dependencies [9de8e51]
- Updated dependencies [0bf014d]
- Updated dependencies [c702159]
- Updated dependencies [a74ea02]
- Updated dependencies [3977932]
- Updated dependencies [f90d628]
- Updated dependencies [9a7931c]
- Updated dependencies [c8bb974]
- Updated dependencies [406a62e]
- Updated dependencies [3fa175e]
- Updated dependencies [332a02d]
- Updated dependencies [132b945]
- Updated dependencies [779b16b]
- Updated dependencies [9d5bb1c]
- Updated dependencies [1cb688d]
- Updated dependencies [9d9b94b]
- Updated dependencies [0a41330]
- Updated dependencies [621201d]
- Updated dependencies [e261b39]
- Updated dependencies [d9190f7]
- Updated dependencies [f90d628]
- Updated dependencies [a6251eb]
- Updated dependencies [ac006ef]
- Updated dependencies [1bfb6a4]
- Updated dependencies [6f82814]
- Updated dependencies [f90d628]
- Updated dependencies [d3672c0]
- Updated dependencies [d84b1a3]
- Updated dependencies [7e2436a]
- Updated dependencies [0bf014d]
- Updated dependencies [6ed7dfb]
- Updated dependencies [b0a5a54]
- Updated dependencies [e261718]
- Updated dependencies [bfc92c2]
- Updated dependencies [1d6e49a]
- Updated dependencies [bd6319b]
- Updated dependencies [23d4542]
- Updated dependencies [f90d628]
- Updated dependencies [c2b66d5]
- Updated dependencies [9d9b94b]
- Updated dependencies [c66ba31]
- Updated dependencies [f7c9169]
- Updated dependencies [0ea365c]
- Updated dependencies [a74ea02]
- Updated dependencies [b384b43]
  - @opengeni/core@4.0.0
  - @opengeni/runtime@4.0.0
  - @opengeni/db@6.0.0
  - @opengeni/contracts@5.0.0
  - @opengeni/codex@0.2.24
  - @opengeni/observability@0.8.30
  - @opengeni/config@2.0.0
  - @opengeni/artifact-tool@0.3.30
  - @opengeni/codemode@0.6.0
  - @opengeni/documents@0.8.31
  - @opengeni/events@0.4.29
  - @opengeni/github@0.7.14
  - @opengeni/storage@0.2.131
  - @opengeni/tool-gateway@0.1.11

## 3.0.1

### Patch Changes

- 084e56b: Apply the curated source size limit consistently when parsing Microsoft's Graph definition while preserving the smaller limit for custom sources. Keep OneDrive file and sharing operations within the tool limit by excluding the nested Excel workbook API.
- de5569f: Allow native full organization API keys to administer host MCP resolver registrations. Align request authorization, live-key revalidation, and the database write trigger with the public key contract without granting human organization-admin permissions. Read-only, workspace-scoped, delegated, external-user, expired, and revoked credentials remain denied.
- 7746251: Prevent agent-authored workspace instruction changes from replacing the complete active policy, fence unsafe older pending revisions at approval, and show reviewers the current and proposed instruction text before approval.
- 37f16c2: Keep curated Microsoft Graph integrations within storage and MCP schema limits by explicitly exposing provider-validated JSON bodies instead of expanding the recursive entity graph. Preserve request parameters, body requirements, media types, authorization and write approvals. Reject oversized compiled revisions during preview before installation begins.

  Request People.Read for the signed-in user's people suggestions. Keep OneDrive to file scopes and omit the organization-only followed-sites surface, allowing personal Microsoft accounts to complete consent.

- Updated dependencies [084e56b]
- Updated dependencies [de5569f]
- Updated dependencies [7746251]
- Updated dependencies [37f16c2]
- Updated dependencies [85cafd0]
  - @opengeni/capabilities@0.3.4
  - @opengeni/core@3.0.1
  - @opengeni/db@5.0.1
  - @opengeni/contracts@4.1.0
  - @opengeni/runtime@3.0.1
  - @opengeni/documents@0.8.30
  - @opengeni/events@0.4.28
  - @opengeni/artifact-tool@0.3.29
  - @opengeni/codemode@0.5.9
  - @opengeni/config@1.2.2
  - @opengeni/github@0.7.13
  - @opengeni/observability@0.8.29
  - @opengeni/storage@0.2.130
  - @opengeni/tool-gateway@0.1.10

## 3.0.0

### Major Changes

- efeaa9c: Replace autonomous Memory and reviewed Knowledge authoring with structured Knowledge entries, exact revisions, evidence, groups and nonblocking review. Add centralized Agent learning defaults with chat and scheduled-task overrides, private original-file ownership, canonical source preparation and rebuildable retrieval. Retire legacy Memory/learning mutation APIs and SDK methods; migration 0461 requires a drained maintenance cutover and the matching runtime. See docs/knowledge.md and docs/deployment.md.

### Patch Changes

- 50ac837: Add explicit accepted-turn host binding selection for shared conversations. Capture each participant's exact owner delegation without changing the configured destination or borrowing creator credentials, preserve fixed bindings and scheduled/child live authority checks, and apply session-local server configuration to follow-up selection. Document the supported empty-session then first-text admission flow.
- 71fd840: Accept Microsoft's token responses that omit offline_access from access-token scopes. Require a refresh token as proof of offline access, preserve that capability after refresh, and continue rejecting missing resource permissions.
- 123cf57: Make agent-authored workspace instruction changes non-destructive: append new rules by default, require one exact anchor for edits or removals, and reserve complete replacement for an explicit mode while preserving baseline conflict checks and instruction budgets.
- Updated dependencies [50ac837]
- Updated dependencies [ad9dc2f]
- Updated dependencies [750060c]
- Updated dependencies [71fd840]
- Updated dependencies [da4a85f]
- Updated dependencies [123cf57]
- Updated dependencies [efeaa9c]
  - @opengeni/contracts@4.0.0
  - @opengeni/config@1.2.1
  - @opengeni/core@3.0.0
  - @opengeni/db@5.0.0
  - @opengeni/runtime@3.0.0
  - @opengeni/codemode@0.5.8
  - @opengeni/codex@0.2.23
  - @opengeni/artifact-tool@0.3.28
  - @opengeni/documents@0.8.29
  - @opengeni/events@0.4.27
  - @opengeni/github@0.7.12
  - @opengeni/observability@0.8.28
  - @opengeni/storage@0.2.129
  - @opengeni/tool-gateway@0.1.9

## 2.13.0

### Minor Changes

- 935af4e: Add an authorized standalone session inline MCP credential rotation operation with durable idempotent receipts, exact destination and credential-version fencing, and atomic quiescence checks. Expose the operation through HTTP and the SDK without sending messages, scheduling work, retrying external mutations, or widening connection or attempt authority. Keep existing message-bound credential updates unchanged.

### Patch Changes

- 8a60104: Record Gmail startup authorization failures in diagnostics and let agents request in-conversation consent for enabled personal integrations whose tools are unavailable. Personal access continues to require the owner's explicit session grant.
- d08dbb6: Support capability-gated transactional large-file edits on Connected Machines,
  with bounded transfers, verified outcomes, and live authorization checks. Keep
  legacy agent writes compatible and report oversized outbound requests accurately
  instead of marking a healthy agent offline. Native agent support is required;
  unsupported filesystem semantics fail closed.
- Updated dependencies [4e2b59d]
- Updated dependencies [4661bbd]
- Updated dependencies [8a60104]
- Updated dependencies [a1bb8db]
- Updated dependencies [4e2b59d]
- Updated dependencies [e41027c]
- Updated dependencies [1598498]
- Updated dependencies [488a69b]
- Updated dependencies [935af4e]
- Updated dependencies [22a9e4d]
- Updated dependencies [d08dbb6]
  - @opengeni/db@4.4.0
  - @opengeni/runtime@2.6.0
  - @opengeni/contracts@3.1.0
  - @opengeni/config@1.2.0
  - @opengeni/tool-gateway@0.1.8
  - @opengeni/codemode@0.5.7
  - @opengeni/core@2.10.0
  - @opengeni/agent-proto@0.6.0
  - @opengeni/documents@0.8.28
  - @opengeni/events@0.4.26
  - @opengeni/artifact-tool@0.3.27
  - @opengeni/github@0.7.11
  - @opengeni/observability@0.8.27
  - @opengeni/storage@0.2.128

## 2.12.4

### Patch Changes

- e1a50ba: Spool Linux host-backed workspace archives through capture, object storage, and cold restore instead of materializing whole JSON/base64 payloads. Isolate each upload at a fresh physical locator and verify stored bytes without assuming conditional-PUT support. Preserve legacy locators, archive format, configured restore limits, and lease capture/publication authority; retain candidates after ambiguous publication outcomes.
- Updated dependencies [e1a50ba]
  - @opengeni/runtime@2.5.3
  - @opengeni/storage@0.2.127
  - @opengeni/contracts@3.0.2
  - @opengeni/db@4.3.3
  - @opengeni/core@2.9.4
  - @opengeni/documents@0.8.27
  - @opengeni/artifact-tool@0.3.26
  - @opengeni/codemode@0.5.6
  - @opengeni/config@1.1.2
  - @opengeni/events@0.4.25
  - @opengeni/github@0.7.10
  - @opengeni/observability@0.8.26
  - @opengeni/tool-gateway@0.1.7

## 2.12.3

### Patch Changes

- a9cc903: Allow workspace artifact mutations from service turns that retain an immutable causal human only while the exact live attempt, selected artifact tool, publish permission, and interruption fences all hold. Document that the causal-human field is never standalone authorization, and continue to reject pure service work and stale attempts.
- Updated dependencies [a9cc903]
  - @opengeni/db@4.3.2
  - @opengeni/core@2.9.3
  - @opengeni/documents@0.8.26
  - @opengeni/events@0.4.24

## 2.12.2

### Patch Changes

- Updated dependencies [6a60a58]
  - @opengeni/db@4.3.1
  - @opengeni/runtime@2.5.2
  - @opengeni/contracts@3.0.1
  - @opengeni/core@2.9.2
  - @opengeni/documents@0.8.25
  - @opengeni/events@0.4.23
  - @opengeni/artifact-tool@0.3.25
  - @opengeni/codemode@0.5.5
  - @opengeni/config@1.1.1
  - @opengeni/github@0.7.9
  - @opengeni/observability@0.8.25
  - @opengeni/storage@0.2.126
  - @opengeni/tool-gateway@0.1.6

## 2.12.1

### Patch Changes

- Updated dependencies [be17b8e]
  - @opengeni/runtime@2.5.1
  - @opengeni/core@2.9.1

## 2.12.0

### Minor Changes

- cffd21b: Use authenticated canonical users instead of session end-user labels. Session
  creation rejects caller-supplied identity scope; list filters use scopeSubjectId.
  Chat user mode uses asUser and explicit workspace membership, while collaborators
  address the same session ID. Reopen legacy user-namespaced chats by session ID.

  Retire active session Memory in favor of task notes. Historical session Memory
  remains stored and old selectors hydrate as off, never workspace. User Memory
  uses the verified active-turn user. Preserve frozen scheduled agent-reach policy.
  Migration 0457 requires the documented maintenance cutover and matching writers.

- cffd21b: Add organization-scoped external users, explicit native identity linking, shared
  white-label Connect flows and Site lifecycle/bridge surfaces. Add opt-in durable
  host-MCP delegation and renewal while preserving simple short-lived credentials,
  existing schedule authority and approval behavior. Share native/embedded device
  polling and setup components, and synchronize developer integration Skills with
  the installable Product Integration Pack.

  Database migrations 0437–0457 require the documented maintenance/cutover procedure;
  older API and worker writers must not be restarted after activation. Provider
  OAuth applications and host resolvers remain deployment configuration, not
  automatic external provisioning. No package is published by this changeset.

### Patch Changes

- Updated dependencies [cffd21b]
- Updated dependencies [f8be7df]
- Updated dependencies [cffd21b]
  - @opengeni/contracts@3.0.0
  - @opengeni/core@2.9.0
  - @opengeni/db@4.3.0
  - @opengeni/config@1.1.0
  - @opengeni/runtime@2.5.0
  - @opengeni/artifact-tool@0.3.24
  - @opengeni/codemode@0.5.4
  - @opengeni/documents@0.8.24
  - @opengeni/events@0.4.22
  - @opengeni/github@0.7.8
  - @opengeni/observability@0.8.24
  - @opengeni/storage@0.2.125
  - @opengeni/tool-gateway@0.1.5

## 2.11.5

### Patch Changes

- Updated dependencies [5b17932]
  - @opengeni/runtime@2.4.5
  - @opengeni/core@2.8.5

## 2.11.4

### Patch Changes

- Updated dependencies [5249b0d]
  - @opengeni/runtime@2.4.4
  - @opengeni/core@2.8.4

## 2.11.3

### Patch Changes

- 87fbd92: Preserve full session messages and tool output through database paging, compact
  event delivery, SSE, browser rendering, and copying. Remove browser per-event
  preview truncation while retaining history pagination and backpressure. Events
  larger than a page or loaded-window byte target are delivered intact on their own.
- Updated dependencies [1b0f4f2]
- Updated dependencies [87fbd92]
- Updated dependencies [8a55774]
- Updated dependencies [5835c27]
- Updated dependencies [eb21b93]
  - @opengeni/contracts@2.15.2
  - @opengeni/db@4.2.2
  - @opengeni/events@0.4.21
  - @opengeni/runtime@2.4.3
  - @opengeni/artifact-tool@0.3.23
  - @opengeni/codemode@0.5.3
  - @opengeni/config@1.0.4
  - @opengeni/core@2.8.3
  - @opengeni/documents@0.8.23
  - @opengeni/github@0.7.7
  - @opengeni/observability@0.8.23
  - @opengeni/storage@0.2.124
  - @opengeni/tool-gateway@0.1.4

## 2.11.2

### Patch Changes

- 2fa33e4: Unify installed and authored workspace Skills behind one versioned text-folder
  store and shared editor. Derive names and descriptions from mandatory SKILL.md
  frontmatter, provide eager sandbox-free reading with exact requested paths, and
  expose lazy search, install, save, checkout, and publish tools under workspace
  Learning policy. Preserve workspace customizations on source updates and let
  embedding hosts narrow bundled guidance independently of lazy tool discovery.

  Migration 0433 is a maintenance cutover: drain old runtimes and use the
  parser-backed migration runner. Preserve historical snapshots and archive legacy
  configuration before conversion; invalid or pinned headerless configuration
  requires explicit repair before migration. See docs/skills-lifecycle.md for the
  deployment procedure and compatibility boundaries.

- Updated dependencies [068be26]
- Updated dependencies [69924e8]
- Updated dependencies [d1cb266]
- Updated dependencies [9233c88]
- Updated dependencies [2fa33e4]
  - @opengeni/contracts@2.15.1
  - @opengeni/db@4.2.1
  - @opengeni/runtime@2.4.2
  - @opengeni/events@0.4.20
  - @opengeni/config@1.0.3
  - @opengeni/core@2.8.2
  - @opengeni/artifact-tool@0.3.22
  - @opengeni/codemode@0.5.2
  - @opengeni/documents@0.8.22
  - @opengeni/github@0.7.6
  - @opengeni/observability@0.8.22
  - @opengeni/storage@0.2.123
  - @opengeni/tool-gateway@0.1.3

## 2.11.1

### Patch Changes

- 29551cb: Clarify that ancestor Pause interrupts the calling agent and that accepted coordination messages require identity-correlated delivery and result verification. Preserve existing recursive controls and discourage duplicate unconsumed messages.
- 14dd6fe: Add workspace transcription provider preferences and optional fallback after explicit rejection, preserving recording pins after uncertain or successful attempts. Refresh expired SuperGrok credentials and recover the provider's invalid-credential 403 response.
- f04243d: Preserve durable wake acknowledgment receipts through API and worker signalers. Report pending admission and unconfirmed legacy signal delivery separately from acknowledged revisions, so transport acceptance cannot be mistaken for agent execution progress. Existing wake retries and admission fences remain authoritative.
- Updated dependencies [231b103]
- Updated dependencies [392c575]
- Updated dependencies [befd389]
- Updated dependencies [9827c25]
- Updated dependencies [f3bd0d0]
- Updated dependencies [c915b0f]
- Updated dependencies [7e73418]
- Updated dependencies [5904fd1]
- Updated dependencies [29551cb]
- Updated dependencies [14dd6fe]
- Updated dependencies [f04243d]
  - @opengeni/db@4.2.0
  - @opengeni/contracts@2.15.0
  - @opengeni/runtime@2.4.1
  - @opengeni/core@2.8.1
  - @opengeni/codemode@0.5.1
  - @opengeni/documents@0.8.21
  - @opengeni/events@0.4.19
  - @opengeni/artifact-tool@0.3.21
  - @opengeni/config@1.0.2
  - @opengeni/github@0.7.5
  - @opengeni/observability@0.8.21
  - @opengeni/storage@0.2.122
  - @opengeni/tool-gateway@0.1.2

## 2.11.0

### Minor Changes

- 4536385: Expose independently configurable GitHub action approval policies for routine writes, review submission, and pull-request merges, while preserving capability-first defaults, explicit policies, and attempt-frozen execution authority.
- fa12951: Separate command interaction from session history. Add bounded retained-output command reads and use the same operation for command waits. Terminal reads observe completion and suppress only still-pending completion notifications; running reads, claimed notifications, and historical tool results remain unchanged.

  Make session history conversation-first with complete-message pagination and explicit results, tools, and debug views. Preserve cursor detail selection, provide oversized-message continuation, and keep queued prompts distinct from processed conversation. Update concise model guidance for the new surfaces.

  `command_wait` now uses `waitSeconds`, an output cursor, and the same flat result as `command_read`; clients using the previous command wrapper must update. Apply the additive command-observation migration before starting the new readers.

- d9dbd5d: Add authenticated general feedback and session/turn ratings with exact comments,
  author attribution, idempotent submission, and private-session isolation.
- 0c39126: Add per-connection turn-model permissions and organization workspace assignment
  for subscriptions and model gateways. Migration 0424 requires draining APIs and
  workers; do not restart older workers after policies are enabled.

  Fix organization Codex sign-in in local mode without granting managed-human reset-credit ownership to the local administrator.

- 575af5b: Expose workspace project management through MCP, including shared pins/order, session filing, project-filtered discovery and project selection at session creation. Bundle concise, on-demand project organization guidance for every agent, independent of compute backend and retain existing session authorization checks.
- b1d3673: Add the `@opengeni/sdk/chat` facade (`OpenGeni`, `Chat`, `createChatHandler`, Vercel AI SDK and OpenAI adapters) and the `@opengeni/react/chat` drop-in component. Sessions gain `agentAccess`, an opaque `endUser` label, and `memoryScope`, enforced in the session-authorization seam so one workspace per customer can hold isolated, per-user, or shared chats. Organization API keys gain `access: "read"` and `GET /v1/organizations/:id/sessions`. Close the tool-widening paths: child tool selection, agent tool-policy updates, scheduled-task sessions, and the Codemode SDK proxy can no longer exceed the creating session.

  Private-memory identities use bounded hashes of exact source/user tuples. Correction, archival, and replacement enforce the private writable scope. Chat reload restores unresolved approvals and questions, and the chat component uses the complete human-input form with multiple selections and Other answers.

  Session-scoped discovery preserves the embedding host's allowlist. Responses streams emit the complete message/content lifecycle with stable per-response IDs, including incomplete settlement for human waits and cancellation. Streaming text preserves the same paragraph separators as the final reply.

- 0a81cc8: Add durable workspace pause/resume timers with duration controls, countdowns,
  manual cancellation, and idempotent worker execution. Migration 0420 requires a
  maintenance deployment: drain old writers and deploy matching API/workers.

### Patch Changes

- a7f101f: Restore API-direct sandboxes from workspace archives stored behind durable object-storage references. Reject malformed archive locators before creating a replacement workspace.
- 22a6704: Correct oversized session-message continuation with bounded source slicing, preserve typed runner terminal failures during command observation, and keep retained command output readable when live refresh encounters a recognized temporary transport failure. Refresh fallback rechecks API authorization and explicitly marks unavailable freshness; it does not mask integrity or authorization errors.
- 7dac7e3: Decode bounded session-monitoring progress scalars with their persisted lossless codec version. Preserve canonical prefixes and explicit truncation without reporting encoded storage lengths as original character counts. Clarify that completion joins use the last consumed event cursor, not a session snapshot watermark that may already include an unread child result.

  Validate the complete stored progress scalar before decoding its bounded prefix, preserving literal malformed codec markers even when an invalid suffix lies beyond the read boundary.

- 582dc62: Inherit only repository resources when spawning child sessions. File attachments now require explicit selection; document this in the session creation tool.
- 694c1ff: Add GPT-6 Astra to the static Codex subscription catalog using the current Codex client version and the existing 272k context policy.
- c1dc59b: Default sessions_list and session_get MCP results to compact actionable discovery and child-management state. Retain the legacy bounded projections through detail: full, including effectiveToolPolicy for configuration inspection. Make related-work evidence opt-in for plain compact browse while automatically retaining search evidence and its advisory-only authority facts. Preserve exact cursors, goal completion evidence, pause reasons, and REST/UI defaults; keep target-only ancestor control redacted in both detail modes.
- cc1bfe0: Keep filtered session rows consistent with their selection, track concurrent folder detachment in activity revisions, bound sparse creator lookups, and reject timestamp precision that cannot be preserved.
- d8a70ec: Enforce the first-party MCP tool ceiling on current-human gateway and OAuth consent surfaces, propagate MCP OAuth deployment settings, and hide the undeliverable Sites Skill on Connected Machines.
- 1c4b707: Expose goal_resume so agents can resume any paused goal without a pause-reason restriction; include it for existing sessions with goal_pause.
- cc1bfe0: Add cursor-bound project, creator, and date filters to session pages so grouped sidebars can load older sessions independently within the group being viewed.
- 7772511: Let verified Personal workspace owners manage preferences, model configuration,
  runtime controls, and instruction/Skill autonomy without granting membership or
  API-key delegation powers.
- 64c7c5c: Allow Personal workspaces to inherit their organization's Codex subscription pool and select an explicit source while retaining organization-only credential management. Keep Personal session creation available when optional Only-me session tenancy is unavailable.

  Activate inheritance through maintenance migration 0422 after draining old API and worker processes. Include Personal workspaces in organization Codex source-change protection and capacity wakeups.

- 1f33e54: Report upstream OAuth metadata HTTP denials with a safe stage and status instead of a generic discovery validation error.
- cda46e8: Resolve session schedule indicators from current indexed schedule targets, including paused schedules. Add a session-filtered schedules list so existing chats link to all schedules targeting them without reading workspace schedules in the browser.
- a37a4e6: Allow session_get to omit sessionId only for the authenticated current agent session, preserving live-attempt and target authorization. Sessionless callers still require an explicit ID; compact and full results remain bounded.
- e80f52c: Keep Slack delivery open across empty-result waits and pacing yields instead of announcing premature task completion and losing the later result.

  Notify Slack requesters when billing or usage limits stop execution instead of silently waiting for a result that requires an owner to resolve the limit.

- deb9578: Search every descendant depth when agent topology is scoped to an explicit root session. Explicit parent filters still narrow the query to that parent, and cursor validation preserves the original scope.
- d8a70ec: Unify first-party and integration tools behind one workspace gateway for MCP, model execution, Codemode, SDK, and browser clients; require host-confirmed SDK approval for human-gated model calls, keep Codemode claims live through gateway preparation, and deduplicate reclaimed tool-created events; add opt-in resource-bound MCP OAuth; ship governed self-contained HTML Sites with retained source, version rollback, an exact-version direct-call tool allowlist, and a native Site-authoring Skill; and default Modal self-hosts to OpenGeni's public digest-pinned desktop runtime image.
- Updated dependencies [7dac7e3]
- Updated dependencies [22a6704]
- Updated dependencies [4536385]
- Updated dependencies [7dac7e3]
- Updated dependencies [8db607e]
- Updated dependencies [582dc62]
- Updated dependencies [d8b0012]
- Updated dependencies [fa2b99a]
- Updated dependencies [694c1ff]
- Updated dependencies [5cc0aac]
- Updated dependencies [341a7f6]
- Updated dependencies [fa12951]
- Updated dependencies [c1dc59b]
- Updated dependencies [c1dc59b]
- Updated dependencies [ac7e07c]
- Updated dependencies [09de906]
- Updated dependencies [cc1bfe0]
- Updated dependencies [52cf486]
- Updated dependencies [d8a70ec]
- Updated dependencies [1fc0889]
- Updated dependencies [ba9e5a4]
- Updated dependencies [d06450c]
- Updated dependencies [d9dbd5d]
- Updated dependencies [c69ad5f]
- Updated dependencies [123a72a]
- Updated dependencies [1c4b707]
- Updated dependencies [cc1bfe0]
- Updated dependencies [c90f3fc]
- Updated dependencies [414946c]
- Updated dependencies [712967e]
- Updated dependencies [0c39126]
- Updated dependencies [ba890d1]
- Updated dependencies [0c39126]
- Updated dependencies [b1d479b]
- Updated dependencies [7772511]
- Updated dependencies [64c7c5c]
- Updated dependencies [ccbf227]
- Updated dependencies [6e167eb]
- Updated dependencies [575af5b]
- Updated dependencies [66326b3]
- Updated dependencies [b43a821]
- Updated dependencies [b272df2]
- Updated dependencies [eac6a61]
- Updated dependencies [6de9fe3]
- Updated dependencies [732bece]
- Updated dependencies [19c51e2]
- Updated dependencies [baa1c36]
- Updated dependencies [380bba5]
- Updated dependencies [cda46e8]
- Updated dependencies [c1dc59b]
- Updated dependencies [b1d3673]
- Updated dependencies [2fb17fd]
- Updated dependencies [3a29372]
- Updated dependencies [107aa14]
- Updated dependencies [92cdc31]
- Updated dependencies [9e412ef]
- Updated dependencies [d8a70ec]
- Updated dependencies [0a81cc8]
  - @opengeni/runtime@2.4.0
  - @opengeni/contracts@2.14.0
  - @opengeni/db@4.1.0
  - @opengeni/core@2.8.0
  - @opengeni/codex@0.2.22
  - @opengeni/config@1.0.1
  - @opengeni/network@0.3.1
  - @opengeni/codemode@0.5.0
  - @opengeni/storage@0.2.121
  - @opengeni/xai-subscription@0.1.4
  - @opengeni/tool-gateway@0.1.1
  - @opengeni/artifact-tool@0.3.20
  - @opengeni/documents@0.8.20
  - @opengeni/events@0.4.18
  - @opengeni/github@0.7.4
  - @opengeni/observability@0.8.20
  - @opengeni/capabilities@0.3.3

## 2.10.0

### Minor Changes

- 6b65383: Replace goal-scoped long waits with self-only session-level `wait_for_input`, add provider-neutral `command_wait`, and deliver terminal background-command proof as exactly-once durable agent input with workflow wakes for nonterminal sessions while preserving event-only audit for terminal sessions.

### Patch Changes

- 876396d: Support safe same-origin legacy MCP OAuth discovery when RFC 9728 Protected Resource Metadata is absent, and expose shared runtime/catalog discovery classifications.
- Updated dependencies [876396d]
- Updated dependencies [6b65383]
- Updated dependencies [6f84c02]
  - @opengeni/network@0.3.0
  - @opengeni/contracts@2.13.0
  - @opengeni/db@4.0.0
  - @opengeni/runtime@2.3.0
  - @opengeni/core@2.7.5
  - @opengeni/config@1.0.0
  - @opengeni/capabilities@0.3.2
  - @opengeni/codex@0.2.21
  - @opengeni/github@0.7.3
  - @opengeni/xai-subscription@0.1.3
  - @opengeni/artifact-tool@0.3.19
  - @opengeni/codemode@0.4.27
  - @opengeni/documents@0.8.19
  - @opengeni/events@0.4.17
  - @opengeni/observability@0.8.19
  - @opengeni/storage@0.2.120

## 2.9.1

### Patch Changes

- Updated dependencies [599a64e]
  - @opengeni/runtime@2.2.1
  - @opengeni/core@2.7.4

## 2.9.0

### Minor Changes

- b420912: Show the exact model-visible system instructions, tools, skills, and token counts in the session Debug inspector.

### Patch Changes

- Updated dependencies [d63ee0f]
- Updated dependencies [b420912]
- Updated dependencies [fab39d2]
- Updated dependencies [d8f84ac]
  - @opengeni/contracts@2.12.0
  - @opengeni/core@2.7.3
  - @opengeni/runtime@2.2.0
  - @opengeni/db@3.9.0
  - @opengeni/artifact-tool@0.3.18
  - @opengeni/codemode@0.4.26
  - @opengeni/config@0.23.3
  - @opengeni/documents@0.8.18
  - @opengeni/events@0.4.16
  - @opengeni/github@0.7.2
  - @opengeni/observability@0.8.18
  - @opengeni/storage@0.2.119

## 2.8.1

### Patch Changes

- 38de50d: Enable Workspace Memory by default, require approval by default for agent-derived Workspace instructions and Skills, and use the clearer Require approval label for workspace and organization governance settings.
- 9c45eae: Keep pending sessions distinguishable with a sensitive-safe opening-prompt preview or short session reference, and let bounded parallel semantic title generation finish after quick responses instead of cancelling it at turn settlement.
- Updated dependencies [38de50d]
- Updated dependencies [8b42f58]
- Updated dependencies [0214875]
- Updated dependencies [7c5897f]
- Updated dependencies [e2a668b]
- Updated dependencies [9c45eae]
- Updated dependencies [ae19409]
  - @opengeni/contracts@2.11.1
  - @opengeni/db@3.8.2
  - @opengeni/config@0.23.2
  - @opengeni/core@2.7.2
  - @opengeni/runtime@2.1.2
  - @opengeni/artifact-tool@0.3.17
  - @opengeni/codemode@0.4.25
  - @opengeni/documents@0.8.17
  - @opengeni/events@0.4.15
  - @opengeni/github@0.7.1
  - @opengeni/observability@0.8.17
  - @opengeni/storage@0.2.118

## 2.8.0

### Minor Changes

- 8f81b57: Add authenticated, bounded GitHub branch suggestions for exact workspace App
  repositories and exact selected personal OAuth repositories, including focused
  contract and SDK subpaths. Recheck repository authority around provider
  requests, keep provider credentials server-side, and preserve arbitrary refs at
  the session resource boundary. Add lazy branch pickers, verified public GitHub
  URL attachment with immutable commit fencing, explicit anonymous-clone warnings
  for other HTTPS hosts, render-safe manual drafts, idempotent unlink
  reconciliation, and debounced live repository refreshes across new and existing
  sessions.

### Patch Changes

- Updated dependencies [a5ca001]
- Updated dependencies [8f81b57]
  - @opengeni/db@3.8.1
  - @opengeni/contracts@2.11.0
  - @opengeni/github@0.7.0
  - @opengeni/runtime@2.1.1
  - @opengeni/core@2.7.1
  - @opengeni/documents@0.8.16
  - @opengeni/events@0.4.14
  - @opengeni/artifact-tool@0.3.16
  - @opengeni/codemode@0.4.24
  - @opengeni/config@0.23.1
  - @opengeni/observability@0.8.16
  - @opengeni/storage@0.2.117

## 2.7.0

### Minor Changes

- 2d0fad4: Add deployment-defined model catalogs and cost policy, workspace-managed Gateway and OpenRouter credentials plus custom models, a separate deployment-managed OpenRouter rail, live catalog refresh, the `list_models` agent tool, and model-picker/API/SDK support for the new catalog surfaces.

### Patch Changes

- e0ecc8a: Keep account-scoped external workspace provisioning out of workspace UUID actor middleware so organization API keys can idempotently provision tenant workspaces.
- 7266b42: Return existing OpenGeni users directly to the exact pending organization invitation after an invited-email-bound sign-in, explain wrong-account states with an account-switch action, and preserve the global invitation list as an email-independent fallback.
- c0e06c3: Keep the GitHub installation account chooser available when a workspace owner
  has exactly one existing installation, so they can install the App on another
  personal account or organization instead of being forced into the existing one.
- 9af1666: Keep backward session-history pagination advancing across oversized legacy events by applying the canonical bounded read projection instead of failing the page, and report when a forensic response is no longer byte-for-byte exact.
- Updated dependencies [f5e2dfc]
- Updated dependencies [8e2f71d]
- Updated dependencies [6934f99]
- Updated dependencies [aa19556]
- Updated dependencies [2d0fad4]
- Updated dependencies [9fe5c5b]
- Updated dependencies [9e21a09]
- Updated dependencies [bcacd54]
- Updated dependencies [c356468]
- Updated dependencies [5ef0757]
- Updated dependencies [9af1666]
  - @opengeni/db@3.8.0
  - @opengeni/runtime@2.1.0
  - @opengeni/config@0.23.0
  - @opengeni/contracts@2.10.0
  - @opengeni/core@2.7.0
  - @opengeni/events@0.4.13
  - @opengeni/documents@0.8.15
  - @opengeni/github@0.6.8
  - @opengeni/storage@0.2.116
  - @opengeni/artifact-tool@0.3.15
  - @opengeni/codemode@0.4.23
  - @opengeni/observability@0.8.15

## 2.6.4

### Patch Changes

- Updated dependencies [3589136]
  - @opengeni/db@3.7.4
  - @opengeni/core@2.6.4
  - @opengeni/documents@0.8.14
  - @opengeni/events@0.4.12

## 2.6.3

### Patch Changes

- Updated dependencies [463c709]
  - @opengeni/db@3.7.3
  - @opengeni/core@2.6.3
  - @opengeni/documents@0.8.13
  - @opengeni/events@0.4.11

## 2.6.2

### Patch Changes

- 26006f3: Bound Connected Machine event backlogs per exact runner. Separate connections now ingest with bounded concurrency, while consecutive queued heartbeats collapse to the newest sample without reordering lifecycle events.
- 7e67729: Prevent parent agents from duplicating delegated work. Child creation now requires an independent integration plan, and `session_wait` can ignore messages, goal/progress events, maintenance turns, and continuation segments until a child produces a result-bearing final turn or blocks.
- 478f572: Harden organization API keys with explicit credential provenance, fail-closed revocation of ambiguous legacy account keys, bounded delegation, atomic organization-key and workspace limits, and safer rotation and one-time-secret UI behavior.
- Updated dependencies [59b286a]
- Updated dependencies [3a7fe2f]
- Updated dependencies [7e67729]
- Updated dependencies [9b844c8]
- Updated dependencies [4fb337b]
- Updated dependencies [478f572]
- Updated dependencies [5b9acd1]
  - @opengeni/config@0.22.5
  - @opengeni/runtime@2.0.1
  - @opengeni/db@3.7.2
  - @opengeni/core@2.6.2
  - @opengeni/codex@0.2.20
  - @opengeni/contracts@2.9.2
  - @opengeni/documents@0.8.12
  - @opengeni/github@0.6.7
  - @opengeni/storage@0.2.115
  - @opengeni/events@0.4.10
  - @opengeni/artifact-tool@0.3.14
  - @opengeni/codemode@0.4.22
  - @opengeni/observability@0.8.14

## 2.6.1

### Patch Changes

- b471a90: Add an organization-owner Off, Review first, or Autonomous policy for agent-managed organization identity, including owner-only API and SDK controls, exact-attempt automatic activation, immutable receipts, and the organization settings control.
- 96624a7: Move agent computer interaction to managed ComputerSession tools. The legacy runtime desktop API remains exported only as a deprecated, fail-closed migration shell; because direct sandbox desktop control and model-bound tools are no longer functional, release `@opengeni/runtime` as the next major. Managed observations now carry bounded native image content for visual model input while preserving viewer control, explicit manual/on-verify recording, and historical contract parsing.
- 4bacdd3: Add fixed-scope organization API keys, idempotent external tenant workspace provisioning, Personal-workspace exclusion, and the matching SDK and integration guidance.
- 72de39c: Retain low-cardinality workspace deletion phase, inventory, and total transaction metrics with exact workspace identifiers confined to structured logs.
- Updated dependencies [c3b43a5]
- Updated dependencies [fab355b]
- Updated dependencies [b471a90]
- Updated dependencies [973b1dd]
- Updated dependencies [e41285f]
- Updated dependencies [1f289a0]
- Updated dependencies [c9ac869]
- Updated dependencies [96624a7]
- Updated dependencies [fab355b]
- Updated dependencies [fab355b]
- Updated dependencies [4bacdd3]
- Updated dependencies [72de39c]
  - @opengeni/db@3.7.1
  - @opengeni/contracts@2.9.1
  - @opengeni/runtime@2.0.0
  - @opengeni/events@0.4.9
  - @opengeni/config@0.22.4
  - @opengeni/core@2.6.1
  - @opengeni/documents@0.8.11
  - @opengeni/artifact-tool@0.3.13
  - @opengeni/codemode@0.4.21
  - @opengeni/github@0.6.6
  - @opengeni/observability@0.8.13
  - @opengeni/storage@0.2.114

## 2.6.0

### Minor Changes

- 699477a: Restore autonomous agent Workspace Memory writes whenever workspace Memory is enabled. Agents can save and correct active facts, decisions, incidents, fixes, and outcomes independently of Learning mode while all existing Memory kinds remain retrieval-only through search. Autonomous learning may activate eligible concise Workspace instructions and focused Skills through their governed, auditable, undoable lifecycles; Review first keeps proposals inactive and Off creates no derived change.
- ddce5cc: Allow scheduled generated sessions and nested workers to target an exact Connected Machine, and fail closed without leaving an unstarted generated session behind when that route cannot be established.
- 132c8d3: Require self-hosted-only session defaults to resolve to a reachable Connected Machine. Keep the composer blocked when no eligible machine exists instead of submitting an unroutable session.

### Patch Changes

- Updated dependencies [699477a]
- Updated dependencies [ec1aebc]
- Updated dependencies [3ef2488]
- Updated dependencies [ddce5cc]
- Updated dependencies [132c8d3]
- Updated dependencies [88b6b48]
  - @opengeni/contracts@2.9.0
  - @opengeni/core@2.6.0
  - @opengeni/db@3.7.0
  - @opengeni/runtime@1.5.0
  - @opengeni/artifact-tool@0.3.12
  - @opengeni/codemode@0.4.20
  - @opengeni/config@0.22.3
  - @opengeni/documents@0.8.10
  - @opengeni/events@0.4.8
  - @opengeni/github@0.6.5
  - @opengeni/observability@0.8.12
  - @opengeni/storage@0.2.113

## 2.5.4

### Patch Changes

- 06fda28: Return bounded stable-key conflict outcomes for governed preference proposals instead of exposing persistence query details.
- Updated dependencies [3c75347]
- Updated dependencies [551cead]
- Updated dependencies [06460ae]
- Updated dependencies [227c54c]
- Updated dependencies [06fda28]
- Updated dependencies [499cc48]
- Updated dependencies [37faec3]
  - @opengeni/runtime@1.4.6
  - @opengeni/db@3.6.3
  - @opengeni/core@2.5.7
  - @opengeni/github@0.6.4
  - @opengeni/documents@0.8.9
  - @opengeni/events@0.4.7

## 2.5.3

### Patch Changes

- becd349: Return browser HTTP/1 event streams as capped, known-length batches so multiple tabs cannot retain ambiguous streaming requests and starve ordinary API reads.
- 9787ca2: Close authorization-revoked SSE responses cleanly and cycle browser streams with server- and browser-owned HTTP/1 lifetimes so stale or orphaned native requests cannot exhaust the shared connection pool or starve ordinary API reads.
- 34a05ca: Deliver browser HTTP/1 events as immediate, vendor-typed snapshots read from the durable event store, without opening a timed live subscription or closing the reusable socket. Preserve cursor-based replay while preventing replaced documents from starving ordinary API reads across tabs and account changes.
  - @opengeni/runtime@1.4.5
  - @opengeni/core@2.5.6

## 2.5.2

### Patch Changes

- 595939e: Add managed Google and GitHub sign-in through fenced browser session-set transactions, server-side OAuth state, provider-aware canonical login bindings, and isolated popup UI flows.
- e4655a7: Make common Documents uploads reliable by replacing ImageMagick-dependent image conversion, shipping Office conversion and local OCR prerequisites in the stock workloads, recognizing ordinary text files with generic MIME types, and surfacing indexing failures during upload.
- Updated dependencies [595939e]
- Updated dependencies [8dc432d]
- Updated dependencies [c705de3]
- Updated dependencies [e4655a7]
- Updated dependencies [246b71f]
- Updated dependencies [95d3971]
- Updated dependencies [80d7594]
  - @opengeni/config@0.22.2
  - @opengeni/contracts@2.8.0
  - @opengeni/core@2.5.5
  - @opengeni/db@3.6.2
  - @opengeni/runtime@1.4.4
  - @opengeni/documents@0.8.8
  - @opengeni/github@0.6.3
  - @opengeni/storage@0.2.112
  - @opengeni/artifact-tool@0.3.11
  - @opengeni/codemode@0.4.19
  - @opengeni/events@0.4.6
  - @opengeni/observability@0.8.11

## 2.5.1

### Patch Changes

- c116379: Improve organization and workspace administration with compact people management, workspace-admin member controls, personal integration and Codex subscription setup, clearer permission presets, consistent connector presentation, and organization-scoped resource navigation.
- Updated dependencies [17d253b]
- Updated dependencies [ff4af61]
- Updated dependencies [c116379]
- Updated dependencies [c116379]
  - @opengeni/config@0.22.1
  - @opengeni/core@2.5.4
  - @opengeni/db@3.6.1
  - @opengeni/runtime@1.4.3
  - @opengeni/contracts@2.7.1
  - @opengeni/documents@0.8.7
  - @opengeni/github@0.6.2
  - @opengeni/storage@0.2.111
  - @opengeni/events@0.4.5
  - @opengeni/artifact-tool@0.3.10
  - @opengeni/codemode@0.4.18
  - @opengeni/observability@0.8.10

## 2.5.0

### Minor Changes

- 7238fa4: Add permission-scoped advisory work discovery, durable non-exclusive typed work claims, bounded related-work projections, independent rollout controls, observability, and SDK topology filters.

### Patch Changes

- Updated dependencies [7238fa4]
  - @opengeni/config@0.22.0
  - @opengeni/contracts@2.7.0
  - @opengeni/db@3.6.0
  - @opengeni/core@2.5.3
  - @opengeni/documents@0.8.6
  - @opengeni/github@0.6.1
  - @opengeni/runtime@1.4.2
  - @opengeni/storage@0.2.110
  - @opengeni/artifact-tool@0.3.9
  - @opengeni/codemode@0.4.17
  - @opengeni/events@0.4.4
  - @opengeni/observability@0.8.9

## 2.4.2

### Patch Changes

- 3a004ff: Preserve optional structured human-input answers, replay terminal settlements idempotently, and retain Slack replies when expiry or cancellation wins a response race.
- Updated dependencies [18afc44]
- Updated dependencies [bc88a28]
- Updated dependencies [3a004ff]
  - @opengeni/db@3.5.2
  - @opengeni/core@2.5.2
  - @opengeni/documents@0.8.5
  - @opengeni/events@0.4.3

## 2.4.1

### Patch Changes

- 09beefa: Attribute fatal API startup and runtime failures with secret-safe structural diagnostics, drain pending OTLP exports for a bounded interval, and preserve the required nonzero process exit.
- 92f227f: Make session and workspace Pause/Resume desired-state mutations report authoritative changed, unchanged, and replayed outcomes. Represented no-ops no longer allocate control revisions, events, interruptions, or wakes, while newer descendant overrides and missing lifecycle repairs still produce real mutations. First-party MCP session control now returns the same versioned mutation receipt for agent-bound and sessionless callers.
- Updated dependencies [da0c2d2]
- Updated dependencies [09beefa]
- Updated dependencies [92f227f]
  - @opengeni/db@3.5.1
  - @opengeni/observability@0.8.8
  - @opengeni/core@2.5.1
  - @opengeni/documents@0.8.4
  - @opengeni/events@0.4.2

## 2.4.0

### Minor Changes

- 986f5fe: Add provider-neutral browser login session sets with bounded independently revocable slots, explicit actor switching, isolated add and re-authentication, scoped logout, non-enumerating cross-slot deep-link recovery, and rolling legacy/dual/broker compatibility.
- 6e12f3a: Add canonical-human organization recovery custody with exactly three accepted custodians, two-person approval, a fixed seven-day cooldown, promotion-only co-owner execution, durable notification evidence, and immutable workspace organization ownership.

### Patch Changes

- a7912ea: Add a one-click, owner-authorized OpenGeni Lens GitHub App installation flow for the PR Review Pack, backed by durable single-use OAuth authority, shared signed-webhook routing, and exact-repository least-privilege installation tokens. Keep bring-your-own GitHub App, GitLab, and Azure DevOps registration as the provider-neutral advanced path.
- d7ab403: Bundle Workspace Insights usage and model projections into bounded analytical reads while preserving filter, visibility, and UTC boundary semantics.
- 9ef491b: Add the Agent Knowledge product surface, Personal workspace knowledge views and defaults, workspace learning-autonomy administration, explicit routing guidance between Memory, Skills, and Workspace instructions, authority-first organization Document search, exact replay-safe confirmed Memory materialization, and the narrower organization identity/mission boundary with richer facts retrieved from organization knowledge.
- 5d4edd4: Add a public atomic composer application command shared by HTTP and in-process hosts, including atomic host-authorized resource augmentation without a trusted draft rewrite; add a receiver-safe narrow React session client constructor with host submit overrides and draft projection; and add presentation-only file-node filtering across the packaged workbench surfaces.
- Updated dependencies [a7912ea]
- Updated dependencies [d7ab403]
- Updated dependencies [9ef491b]
- Updated dependencies [5d4edd4]
- Updated dependencies [986f5fe]
- Updated dependencies [03d1c6e]
- Updated dependencies [f6375f2]
- Updated dependencies [6e12f3a]
- Updated dependencies [a521e65]
  - @opengeni/config@0.21.0
  - @opengeni/contracts@2.6.0
  - @opengeni/core@2.5.0
  - @opengeni/db@3.5.0
  - @opengeni/github@0.6.0
  - @opengeni/documents@0.8.3
  - @opengeni/runtime@1.4.1
  - @opengeni/storage@0.2.109
  - @opengeni/artifact-tool@0.3.8
  - @opengeni/codemode@0.4.16
  - @opengeni/events@0.4.1
  - @opengeni/observability@0.8.7

## 2.3.2

### Patch Changes

- 76d6396: Generate concise topic-oriented session titles with a prompt-free fallback, automatic-title safety normalization, custom-role and old-image rolling-compatible least-privilege database posture, and UI projections that never use raw initial prompts as display names. Durable title fanout now requires a versioned subscriber-recovery capability: managed NATS and supported embedded brokers coalesce one Postgres catch-up after reconnect, while legacy buses without that contract fail readiness/worker startup before durable rows can be acknowledged.
- b5071cf: Require every Rig to layer setup and checks on the deployment-managed platform sandbox, reject new explicit Rig image overrides, keep provider-native image ids out of durable lease identity, and verify Browser, Terminal, and Computer services before publishing a Rig provider image.
- Updated dependencies [76d6396]
- Updated dependencies [b5071cf]
  - @opengeni/contracts@2.5.0
  - @opengeni/db@3.4.0
  - @opengeni/events@0.4.0
  - @opengeni/runtime@1.4.0
  - @opengeni/core@2.4.0
  - @opengeni/artifact-tool@0.3.7
  - @opengeni/codemode@0.4.15
  - @opengeni/config@0.20.1
  - @opengeni/documents@0.8.2
  - @opengeni/github@0.5.5
  - @opengeni/observability@0.8.6
  - @opengeni/storage@0.2.108

## 2.3.1

### Patch Changes

- 8fabf12: Document the one-way deployment boundary for named signup and invited-user
  setup. Migration 0348 requires every API, control worker, and turn worker to be
  stopped and drained before it runs, with the exact old/new application database
  roles supplied to the migration runner. Start only binaries built for schema
  ordinal 0348 or newer after it commits; never restart a pre-0348 image, and
  remain in maintenance to fix forward if the new runtime cannot start.
- 8fabf12: Repair realtime human-authority routing and metrics, personal Document reads
  under FORCE RLS, private-session visibility transition checks, and
  tenant-scoped session-tenancy fencing through migrations 0343-0345.

  Migration 0345 is a one-way maintenance cutover. Stop and drain every API,
  control worker, and turn worker before applying it, then start only binaries
  built for schema ordinal 0345 or newer. Never restart a pre-0345 image after
  the migration commits: its session-tenancy writes do not enter the required
  workspace fence and will fail closed.

- Updated dependencies [8fabf12]
- Updated dependencies [8fabf12]
  - @opengeni/db@3.3.1
  - @opengeni/core@2.3.1
  - @opengeni/documents@0.8.1
  - @opengeni/events@0.3.126

## 2.3.0

### Minor Changes

- 47b88d3: Add explicit managed onboarding: ordinary verified signup completes an organization-name-only setup that creates only the owner membership and canonical Personal workspace, while unregistered invitees can use a digest-only one-time account setup link before signing in normally.
- c5e4684: Expose bounded organization-admin audit APIs and SDK methods for Default-collection backfill runs, operations, workspace receipts, and organization-wide Document authority reclassifications.
- dc10a36: Let an administrator see and set which OpenGeni workspace each Slack channel starts work in, from the Slack capability sheet. A channel with no choice is not broken: it asks the first person who uses it and remembers the answer, and the sheet says so.
- dc6cfff: Turn per-channel and per-DM Slack workspace routing on by default, and stop counting a personal workspace as a routing choice in a channel.

  A personal workspace is now a candidate only in that person's own bot DM. It is the wrong destination for a channel - a shared thread routed into one member's private space is invisible to everyone else in the channel - and because managed tenancy provisions a personal workspace for every member, counting it meant nobody ever had exactly one candidate. That defeated the sole-candidate rule, so an organization with a single shared workspace would have been asked to choose in every channel despite having no choice to make.

  With that fixed, an organization with one shared workspace sees no change. For an organization with several, an unrouted channel asks the first person who uses it and remembers the answer, and a bot DM goes to that person's own personal workspace. Two things are worth knowing before upgrading: someone who has lost live organization authority in the routed workspace now receives a refusal in their bot DM where the previous code failed silently, and someone whose only workspace is their own personal one is now refused in a channel rather than having channel work land somewhere nobody else can see. Apply migrations through 0342 before running the new image. Set `OPENGENI_SLACK_WORKSPACE_ROUTING_ENABLED=false` to restore the short-circuit to the installation's own workspace.

### Patch Changes

- 977fa0f: Add durable provider-neutral invited-user email delivery with scope-bound retention fences, ambiguity-preserving retries, digest-only setup preview, and explicit delivery state across the API, SDK, and organization administration experience.
- Updated dependencies [47b88d3]
- Updated dependencies [d47da57]
- Updated dependencies [c5e4684]
- Updated dependencies [977fa0f]
- Updated dependencies [ba29352]
- Updated dependencies [9d251cb]
- Updated dependencies [dc10a36]
- Updated dependencies [dc6cfff]
- Updated dependencies [c10f396]
  - @opengeni/contracts@2.4.0
  - @opengeni/core@2.3.0
  - @opengeni/db@3.3.0
  - @opengeni/documents@0.8.0
  - @opengeni/config@0.20.0
  - @opengeni/runtime@1.3.2
  - @opengeni/artifact-tool@0.3.6
  - @opengeni/codemode@0.4.14
  - @opengeni/events@0.3.125
  - @opengeni/github@0.5.4
  - @opengeni/observability@0.8.5
  - @opengeni/storage@0.2.107

## 2.2.0

### Minor Changes

- f30555c: Add atomic same-workspace session forks with an explicit private or workspace destination. Private-to-workspace copies require a durable acknowledgement, workspace members may fork a shared source into fresh authority of their own, and private sources remain owner-only. Exact applied receipts remain recoverable by the same live workspace actor after mutable source authority changes, while changed requests conflict and fresh keys still require current source authority. Every fork receives fresh authority, provenance, root, and sandbox-group identity without inheriting live grants, credentials, Connections, turns, goals, MCP, resource attachments, processes, or pins. The managed web control now exposes the generic Fork dialog to authorized shared-session members and verifies the returned owned destination before navigation.
- b74e557: Add an explicit, replay-safe Document authority-reclassification lifecycle and
  a resumable organization Default-collection backfill. Reclassification requires
  the exact expected authority tuple, updates the Document and every chunk in one
  transaction, and retains immutable before/after receipts. The SDK and API expose
  the account-admin and actor-fenced operations, bounded cursor-paginated receipt
  history, and same-organization portable-personal behavior without making
  collections an authority boundary.
- 6fd5aee: Codex reset-credit overview responses now explain whether redemption belongs to the current managed human, an unowned legacy connection, another human, or an unavailable managed identity. Eligible admins can follow an explicit same-account reconnect path that claims only a null owner; existing ownership remains non-transferable without disconnect.
- b2cd0f0: Slack can notify the human when work they started stops making progress, **off by default and switched on per workspace**. The new `slackOrchestrationNotices` workspace setting carries one boolean per notice (`childRequiresAction`, `goalPaused`), two checkboxes sit beside the reaction shortcut in the Slack integration settings, and `resolveWorkspaceSlackOrchestrationNoticeSettings` fails closed: absent, malformed, or partially invalid settings resolve to both disabled, so only an explicit opt-in ever posts. An unsolicited Slack post is worse than a missed one, and the in-app rail and priority feed already surface this work.

  When a workspace opts in, a Slack-originated session's `child_requires_action` notice becomes one bounded pointer card ("A worker you started needs input", a single-line first-question or waiting-approval preview, and an **Open in OpenGeni** link to the child session), and a goal that pauses for `limits` or `max_auto_continuations` becomes one bounded line. Deferred child lifecycle notices, `user_pause` / `api` / `agent` / `no_progress` pauses, and `goal.resumed` stay silent, and so does a blocked-worker notice whose exact `(child, turn, generation)` boundary already carries a resolution or whose own row is `superseded` or `cancelled` - Slack delivery runs behind the session, and a card announcing a worker that is no longer blocked is worse than no card. Both notices draw on the same durable per-interaction slot budget as assistant progress, so an orchestration that fans out to many blocked children cannot turn one thread into a feed; a slot is claimed only when a card is actually going to be posted.

  A disabled notice takes the same "nothing to post for this event" path as an undeliverable one - no post, no ledger row, and the delivery cursor advances identically - and every pre-existing Slack card type is unaffected. Both reuse the durable per-event post-operation ledger, so reaper retries and replica claims cannot double-post. Rolling migration `0329_slack_orchestration_delivery_events.sql` adds `system.update.pending` and `goal.paused` to the Slack delivery claim's event types, and `@opengeni/db` exports the read-only `getSessionSystemUpdateById` and `childRequiresActionResolutionExists` used to resolve the exact typed notice and prove it is still current.

- 1789977: Ask once where an unconfigured Slack conversation should work, remember the answer, and re-queue the request that was interrupted by the question. One live card per person per conversation is enforced by a partial unique index, an aged-out card is settled by the writer rather than holding the slot, and the answer commits the choice, the remembered route and the re-queued request together.

### Patch Changes

- ff56d96: Let a Slack access-request link name the workspace a routed conversation actually works in, instead of only the installation's own. Both intent routes now assert that the installation binding resolves for the token's team, that it is the same connection the token was minted against, and that the named workspace belongs to that installation's organization.
- e720d3e: Add a quiet "-> Workspace" line to Slack acknowledgements and deliveries when routing actually chose a workspace, and bump all five Slack post operation-id seeds to v2 in the same change so no interaction with a claimed-but-unposted delivery row can wedge on a digest that will never match again.
- 92324b5: Preserve lazy tool preparation while fencing every actual local tool call on the shared attempt preparation promise. Codemode now distinguishes a catalog that is still preparing from invalid or stale attempt authority, and repeated same-turn provider or MCP recovery stops after five automatic replacements with explicit terminal exhaustion evidence.
- Updated dependencies [1b21135]
- Updated dependencies [f30555c]
- Updated dependencies [a78124f]
- Updated dependencies [4d83368]
- Updated dependencies [47ccfab]
- Updated dependencies [cb116e0]
- Updated dependencies [b74e557]
- Updated dependencies [16387c3]
- Updated dependencies [b2cd0f0]
- Updated dependencies [fc80fdf]
- Updated dependencies [1789977]
- Updated dependencies [4e48785]
- Updated dependencies [e720d3e]
- Updated dependencies [3e3b09a]
- Updated dependencies [64d8d2c]
- Updated dependencies [ad6acbe]
- Updated dependencies [92324b5]
  - @opengeni/contracts@2.3.0
  - @opengeni/db@3.2.0
  - @opengeni/core@2.2.0
  - @opengeni/runtime@1.3.1
  - @opengeni/observability@0.8.4
  - @opengeni/documents@0.7.0
  - @opengeni/network@0.2.3
  - @opengeni/artifact-tool@0.3.5
  - @opengeni/codemode@0.4.13
  - @opengeni/config@0.19.1
  - @opengeni/events@0.3.124
  - @opengeni/github@0.5.3
  - @opengeni/storage@0.2.106
  - @opengeni/capabilities@0.3.1
  - @opengeni/codex@0.2.19
  - @opengeni/xai-subscription@0.1.2

## 2.1.0

### Minor Changes

- 4be2055: The first-party `opengeni` MCP server gains `session_human_input_respond` (`sessions:control`, `session.human_input.write`): a live attempt answers or skips another session's structured human-input request, recorded as `agent_attempt:<attemptId>`, and signals that session's workflow exactly like the REST route. `session_wait` reports `ownPendingImmediateUpdates` and `ownPendingDeferredUpdateKinds`; only immediate-class own input ends the wait. The API and both workers install `OPENGENI_CHILD_LIFECYCLE_NOTICES_ENABLED` into `@opengeni/db` at boot. The worker delivers a child's `child_requires_action` outbox row to the parent right after the `requires_action` settlement (generalized `deliverChildLifecycleOutboxToParent`; the reaper covers crashes) and the goal-continuation prompt explains every child notice kind, offering `opengeni__session_human_input_respond` only when it is in the session's effective first-party selection.
- de3f376: Bound and shape the durable text an agent authors on a user's behalf. The budget
  follows the destination, on every agent surface that reaches it. A mandatory
  workspace rule is composed verbatim into the prompt of every session it applies
  to, so `remember`, `instruction_policy_propose`, and `task_note_promote_instruction_policy`
  are all capped at 600 characters; the preference destination is capped at 1,200
  across its three surfaces, because only its short descriptor is composed and the
  content is retrieved on demand. Task-note promotion is checked in the database
  layer, where the content is the note rather than a request field, and is rejected
  rather than truncated before any evidence, claim, or proposal row is written.
  `company_profile_propose`, the largest always-on surface, is capped for agents at
  400 characters per scalar, 200 per list entry, and 4,096 UTF-8 bytes total. The
  Knowledge lane keeps its 4,000-character retrieval-evidence ceiling, and every
  human editor limit is unchanged so nothing a person already typed becomes
  invalid. Tool descriptions now state the prompt cost and the authoring shape, and
  the `remember` confirmation card names the character count and destination so a
  human can judge the cost before saving. Existing stored revisions are never
  rewritten.
- e6ffdc7: The agent-facing `goal_set` MCP tool no longer accepts `maxAutoContinuations` (the ceiling stays on `CreateSessionRequest.goal` and scheduled tasks), and the operator PATCH resume emits `goal.resumed{reason:"api"}`. The worker passes the configured idle-backoff policy to the goal materializer and treats a `deferred` result like `held`: the workflow closes and the delayed wake-outbox row (or any new input) restarts it, with no Temporal timer.
- 0b3b8df: Add an explicit organization-owner-confirmed agent path for company-profile and
  strategic-goal administration. The two-step MCP flow stages an immutable inactive
  full-profile proposal, binds activation to the initiating human's exact
  structured confirmation, revalidates current organization authority and profile
  CAS in PostgreSQL under the canonical workspace/session lock order, and remains
  independent of workspace learning mode. The manual `account:admin` route keeps
  its admission contract, and the earlier proposal-only `company_profile_propose`
  tool (`durable_learning` provenance) is retired in favor of this path.
- bbd19e0: Add an owner/admin organization setting that enables Only-me chats in shared
  workspaces for organizations holding the session-tenancy readiness receipt
  (`GET`/`PATCH /v1/organizations/:organizationId/private-session-settings`,
  `@opengeni/sdk/organization-private-session-settings`, and the organization
  settings page). Already activated organizations are backfilled enabled.
- 8e2361b: Slack bot message ergonomics. The acknowledgement now carries exactly one **Open in OpenGeni** link plus the **Status**/**Stop** buttons and drops the how-to prose the buttons already say; the private-handoff and human-DM variants keep their distinct privacy sentence, and the reaction-summon acknowledgement is unchanged. That prose appears once per Slack identity per installation, inside the same acknowledgement message. The decision is resolved and frozen through `resolveSlackInteractionFirstTaskHint` before the provider post, so an acknowledgement repaired after a crash, a lost response, or a replica race re-renders byte-identically for the digest-bound post ledger; a resolution failure raises into the retryable inbox path instead of binding that ledger to a hint-less message. A control click on the acknowledgement carries the hint forward, so pressing **Status** cannot destroy the only copy an identity is ever shown, while later control cards carry none.

  Completed results no longer append "Reply in this thread to continue." or **Make recurring**, which moves to the **Status** card for the requester who still holds `sessions:read` plus `scheduled_tasks:manage` (same schedules deep-link contract, now omitted rather than thrown when no absolute web base URL is configured). The configured slash command gains the single argument `info`: an ephemeral, workspace-aware Block Kit card that creates no session, never touches the durable inbox, and re-proves the exact Slack identity link plus the live workspace grant before echoing any workspace-identifying text (unlinked identities get the ordinary connect view, granted-but-revoked identities get request-access). Each of its lines is gated on the grant that authorizes it: `sessions:control` for continue/stop, `sessions:create` for starting, `scheduled_tasks:manage` for recurrence. Reply `stop`, the three-progress cap, human-input/approval cards, blocker/failure posts, requester mention rules, disabled unfurling, the post-operation ledger, and outcome-unknown reconciliation are unchanged.

### Patch Changes

- 1fc235b: Omit a human/API prompt whose turn was never claimed (still queued, or deleted/edited/cancelled before any claim) from `sessions_list` `includeLastMessage` previews and the MCP `session_events` monitoring read, so orchestrators do not mistake work the model never received for processed conversation. `queuedPromptCount` still reports waiting work, the exact stored row appears at its original sequence once the turn is claimed, and REST event pages, SSE, and forensic reads are unchanged. Rolling migration 0322 adds the partial index `session_turns_unclaimed_prompt_trigger_idx` (`workspace_id, session_id, trigger_event_id` where `started_at IS NULL`) that serves the unclaimed-turn probe.
- 26042f9: Prefer OAuth Dynamic Client Registration whenever an MCP authorization server advertises both DCR and Client ID Metadata Documents. This avoids provider authorization failures caused by treating the metadata-document URL as a universally accepted client ID while retaining explicit provider-profile overrides for either registration mechanism.
- 72f8fc6: The first-party `github_repositories_list` MCP tool now attaches `githubInstallationId`/`githubRepositoryId` to every allowlisted repository resource, public or private, so sessions and scheduled tasks built from it receive a scoped installation token instead of an anonymous read-only clone.
- acd38d1: Retire Browser and Desktop resources when their source task leaves the Connected Machine that owns their controller, stop retrying the terminal placement conflict, and let Desktop create one replacement on the task's current placement.
- Updated dependencies [4be2055]
- Updated dependencies [4be2055]
- Updated dependencies [4be2055]
- Updated dependencies [4be2055]
- Updated dependencies [1fc235b]
- Updated dependencies [de3f376]
- Updated dependencies [c5c7e5a]
- Updated dependencies [a9cd9e7]
- Updated dependencies [72f8fc6]
- Updated dependencies [72f8fc6]
- Updated dependencies [e6ffdc7]
- Updated dependencies [e6ffdc7]
- Updated dependencies [e6ffdc7]
- Updated dependencies [0b3b8df]
- Updated dependencies [5e9795c]
- Updated dependencies [bbd19e0]
- Updated dependencies [3398c2f]
- Updated dependencies [acd38d1]
- Updated dependencies [e91d89e]
- Updated dependencies [8e2361b]
- Updated dependencies [5d664d8]
- Updated dependencies [45bffc3]
  - @opengeni/config@0.19.0
  - @opengeni/contracts@2.2.0
  - @opengeni/core@2.1.0
  - @opengeni/db@3.1.0
  - @opengeni/runtime@1.3.0
  - @opengeni/github@0.5.2
  - @opengeni/documents@0.6.9
  - @opengeni/storage@0.2.105
  - @opengeni/artifact-tool@0.3.4
  - @opengeni/codemode@0.4.12
  - @opengeni/events@0.3.123
  - @opengeni/observability@0.8.3

## 2.0.1

### Patch Changes

- b2dd2f7: Bound the remaining request-scoped workspace control-row mutations and make the lock budget a first-class setting: `updateWorkspaceSettings`, `deleteSessionTreeIfQuiescent`, queue move/edit/delete, composer draft save, and the MCP agent message accept an optional `controlLockTimeoutMs` that API routes and core commands pass (lifecycle callers keep the unbounded wait), so a busy workspace yields the same typed retryable 503 `WORKSPACE_CONTROL_BUSY`. `OPENGENI_WORKSPACE_CONTROL_LOCK_TIMEOUT_MS` is now parsed and validated once at boot by `@opengeni/config` (`workspaceControlLockTimeoutMs`, positive integer ms, default 20000), installed into `@opengeni/db` by `createApp` through `configureWorkspaceControlRequestLockTimeoutMs`, and rendered by the deployment runtime-env generator as an optional passthrough.
- ab81e47: Allow the managed staging Slack app and bot to use the visibly distinct `OpenGeni Staging` identity. The manifest, runtime configuration, installation verification, durable binding contract, SDK, web projection, and deployment artifacts now preserve one closed environment-qualified display-name setting while production continues to default to `OpenGeni`.
- Updated dependencies [b2dd2f7]
- Updated dependencies [ab81e47]
  - @opengeni/db@3.0.1
  - @opengeni/core@2.0.1
  - @opengeni/config@0.18.1
  - @opengeni/contracts@2.1.1
  - @opengeni/documents@0.6.8
  - @opengeni/events@0.3.122
  - @opengeni/github@0.5.1
  - @opengeni/runtime@1.2.1
  - @opengeni/storage@0.2.104
  - @opengeni/artifact-tool@0.3.3
  - @opengeni/codemode@0.4.11
  - @opengeni/observability@0.8.2

## 2.0.0

### Major Changes

- 2027bc3: Stop silently creating personal Connections when the caller never asked for one.

  ## Read before upgrading

  **1. `configured` product-access-mode deployments lose personal Connections
  entirely.** If your deployment runs `OPENGENI_PRODUCT_ACCESS_MODE=configured`
  (a shared operator key rather than managed sign-in), personal Gmail, hosted
  Slack MCP, Google Drive, and Atlassian connect will stop working after this
  upgrade, and there is no workspace-owned alternative for the personal-only
  providers. The shared configured key resolves to
  `principalKind: "configured_key"`, and its subject comes from a caller-supplied
  `x-opengeni-subject` header that proves nothing — a shared operator key cannot
  supply the per-human consent a personal Connection represents. Existing personal
  Connections in such a deployment keep working until their refresh token fails
  (see below), but no new one can be created and none can be re-consented. Move to
  `managed` mode if you need personal Connections. `local` mode is unaffected: its
  bootstrap `dev` subject is a `human_session` and genuinely is the sole operator.

  **2. Breaking for direct API/SDK callers of
  `POST /v1/workspaces/:workspaceId/integrations/oauth/start`.** An omitted
  `ownership` is now a **422** when the resolved provider profile allows both
  ownerships; the caller must choose. Reconnects and single-ownership profiles
  (Gmail, hosted Slack MCP) are unaffected, as is the web app, which always sends
  an explicit value.

  **3. Machine-owned personal Connections have no re-consent path.** See
  "Existing rows" below for the remediation and a survey query to run first.

  ## What changed

  The Integration Definition OAuth start resolved an omitted `ownership` to
  `personal`, inverting the documented workspace-owned default. It no longer
  guesses. Resolving the omission to `workspace` instead was rejected
  deliberately: an executed probe confirmed it flips a newly connected Outlook
  mailbox (and Drive/OneDrive) from subject-scoped to workspace-shared, which is a
  real narrow-to-broad widening, and this change must only narrow or make
  explicit. The MCP OAuth start keeps its existing, already-correct
  `defaultOwnershipFor` behaviour.

  Personal ownership is now restricted to a managed human on every path that mints
  a new personal owner: MCP OAuth start, Integration Definition OAuth start,
  manual `POST /connections`, first-party social OAuth start, and the
  personal-only Google Drive and Atlassian install routes. An API key, the shared
  `configured:` key, a service principal, an agent attempt, a grant that fails
  `contextIntegrity`, or a principal substituting another subject now gets an
  explicit **422** instead of a machine-owned personal Connection. That is a
  refusal, never a silent downgrade — Gmail and Slack's hosted MCP are
  personal-only and must not become workspace-owned. This helper shares the
  following core checks with the pre-existing `requireConnectionAuthorityOwner`:
  `contextIntegrity`, exact authenticated/grant subject identity,
  `principalKind: "human_session"`, and no service-initiator provenance. This
  ownership-value helper intentionally adds a stricter defence-in-depth rejection
  for OpenGeni's reserved machine-subject namespaces; the predicates are not
  identical. Start-time ownership-value rejection is a 422, while the sibling
  self-owner authority surface uses a 403.

  An OAuth callback carries signed state, not a live principal, so it cannot
  re-evaluate `principalKind`. Every start path that may persist a personal owner
  now stamps a `personalOwnerVerified` claim into its HMAC-signed state, and **all
  five** callbacks that can persist one — Integration Definition OAuth, MCP OAuth,
  Google Drive, Atlassian, and social — require it. A state minted before the
  claim existed lacks it and fails closed, which closes the one `oauthStateTtlMs`
  in-flight window across a rolling deploy and is why the MCP callback's legacy
  `?? "personal"` decode can no longer land a machine-owned row.
  Callback refusals use each flow's existing bounded redirect/error projection;
  they are not uniformly surfaced as HTTP 422 (for example, Integration
  Definition OAuth reports `connection_conflict` and social OAuth reports
  `not_authorized`).

  ## Existing rows

  No schema change and no data migration. Existing personal Connections owned by a
  machine subject already sit on the `legacy_user` authority lane
  (`bind_connection_authority` mints the `user` scope only for a subject with an
  active organization membership), they remain listable and readable, and they
  **are** runtime-resolvable today: `personalConnectionDelegationSourceForGrant`
  returns a subject source for an `api_key` grant, so an api_key-owned Connection
  still resolves for that api_key. Credential-broker refresh-token renewal is
  untouched.

  What they lose is any **re-consent path**: interactive OAuth start refuses the
  machine principal, callbacks fail closed through their flow-specific
  redirect/error projections, and migration 0256 makes the owner column immutable,
  so the owner cannot be converted in place. When such a Connection's stored
  refresh token finally fails, the remediation is to create a replacement
  Connection as workspace-owned (or personal, connected by the human who should
  own it), repoint the capability at it, then revoke the stale row. Survey the
  population before upgrading:

  ```sql
  select coalesce(authority_scope, '(pre-0256)') as scope,
         split_part(subject_id, ':', 1) as subject_prefix,
         count(*)
  from connections
  where subject_id is not null
  group by 1, 2
  order by 3 desc;
  ```

### Minor Changes

- 3e1ad07: Add turn-atomic personal Variable Set and Rig attachments for create, Send, and
  Steer, including logical-turn once receipts, recovery-safe snapshots, warning
  acknowledgement, and SDK contracts.
- 438e476: Add explicit anonymous OpenAI-compatible model providers with credential-free
  transport, external billing attribution, catalog readiness, and an External
  picker rail while preserving older client parsing by classifying the route from
  existing billing metadata instead of widening closed client enums. Anonymous
  providers reject all configured request headers and query parameters, and the
  runtime strips credential-like headers as a defense in depth. Document the
  temporary OpenCode Zen free-preview configuration.
  Generic Chat Completions routes also reject an `unknown` finish reason before
  accepting a terminal response, so the same accepted turn recovers from durable
  history without executing tools from ambiguous output.
- dc8c73f: Add professional organization administration with canonical rename and a
  Personal-safe shared-workspace access inventory, explicit Organization /
  Workspace / Only-me scope at Rig and Variable Set creation, and activation-gated
  atomic private visibility when creating sessions.
- fbc760e: Add the first-party `goal_wait` MCP tool and a durable goal continuation hold.
  An orchestrator whose active goal depends on child sessions or an external
  event records a bounded hold (reason plus mandatory deadline, at most 7 days)
  with a `goal.held` timeline fact instead of busy-polling. The continuation
  materializer returns `held` while the declaring turn is still the latest
  finished turn and the deadline is ahead: it never consumes the goal wake
  revision and re-arms a delayed workflow wake at the deadline on every idle
  evaluation. Pending machine input wins with `queue`, and any newer finished
  turn, a passed deadline, or a human/API/agent goal mutation clears the hold.
  The goal projection reports a current hold as `blocked` / `held_for_input`
  with `nextAttemptAt` at the deadline (rolling migration 0317).
- 650d6f9: Add an optional OpenSandbox Kubernetes sandbox backend with exact ID-addressed
  resume, renewable provider TTL, portable workspace archives, private server
  proxy support, pinned upstream deployment artifacts, and Azure sandbox-pool
  capacity isolation. Existing backend defaults, including Modal, remain
  unchanged unless `opensandbox` is selected explicitly.
- fe54954: Add an authorized, quiescence-fenced API and SDK operation for permanently deleting a root session tree.
- 8cb165d: Add the default-off personal GitHub smart-HTTP broker and managed-sandbox runtime consumer.
  Short encrypted attempt-bound bearers and stable repository-bound routes keep broad OAuth
  credentials server-side while exact connection, selection, live provider permission, and
  read/write authority are revalidated before every streamed Git request.
- f7497fd: Add a disabled-by-default, user-owned personal GitHub OAuth lifecycle with
  separate deployment credentials, signed PKCE state, encrypted token custody,
  verified GitHub identity, typed SDK routes, reconnect fencing, and idempotent
  disconnect.
- ff011e6: Add bounded owner-only personal GitHub repository discovery, immutable selected-repository
  authority storage, full-replacement and verification APIs, typed SDK methods, and exact
  accepted-turn/scheduled-task authority snapshots for explicitly bound repository resources.
  The dedicated `connectionType: "github_personal"` resource discriminator preserves existing
  host-opaque Git credential bindings without reclassifying them as personal OAuth authority.
  Runtime Git and GitHub API execution remain unavailable until their separately audited broker
  and provider-consumer phases land.
- ba0be3d: Add activation-gated owner management for personal-resource session and standing grants, with kind-derived actions and permissions, exact session authority epochs, route-workspace-fenced revocation, RFC3339 lifecycle timestamps, bounded keyset pages, complete credential-free delegation receipts, FORCE-RLS-safe expiry and invalid-action settlement, and SDK methods that intentionally exclude standalone `once` and custom expiry.
- c7cafb1: Activate owner-only session visibility changes and same-workspace private forks
  through the public API and SDK after per-organization tenancy activation.

  Expose activation-gated session tenancy metadata, typed quiescence and
  idempotency conflicts, exact durable event fanout, and explicit retry fences.

- 5a651c8: Add the blocking first-party `session_wait` MCP tool so an agent can wait for new durable events on child or peer sessions, or for its own pending machine input, in one bounded call instead of sleeping and polling `session_events`/`session_get`/`sessions_list`.
- 48b9f09: Allow organization administrators to invite an email before registration, bind
  the invitation only after exact Better Auth email verification, and apply its
  initial shared-workspace access when the invited user joins without creating a
  redundant fallback organization.

### Patch Changes

- 3825727: Normalize legacy or malformed workspace-membership permissions before member listing and authorization, without restoring any obsolete authority.
- 9b4d5d5: Create Stripe invoices for prepaid-credit Checkout payments and expose an authorized Stripe Customer Portal session for invoices and payment information.
- 650d6f9: Route OpenSandbox browser and computer streams through the API frame-proxy so the workbench can show live JPEG/RFB when the lifecycle proxy cannot carry browserd WebSocket grants.
- d8ba09d: Make private children inherit their parent's visibility through an exact live-attempt capability, expose effective tool policy in session monitoring, keep late child results from restarting settled parents, and preserve private-owner authority on internal-update turns.
- 3b6b30e: Make the workspace control prefix fair and bounded: `lockWorkspaceInferenceControl` takes a FIFO transaction advisory lock before the row lock so Pause/Resume cannot be starved by continuous shared claim/settlement/append traffic, Send/Steer/queued Steer/realtime sync hold the prefix shared while the target branch is active and escalate through a savepoint only for a paused branch, and request-scoped API mutations fail with a typed retryable `WorkspaceControlBusyError` (HTTP 503) instead of parking a pooled connection and snapshot when the prefix stays busy.
- 3eb159a: Give the API a wider postgres pool so rail polls no longer jam a 10-wide checkout, and make the workspace switcher open and list every accessible workspace.
- Updated dependencies [7d15265]
- Updated dependencies [3e1ad07]
- Updated dependencies [e57ce11]
- Updated dependencies [438e476]
- Updated dependencies [3825727]
- Updated dependencies [1cd0eb0]
- Updated dependencies [ebb3669]
- Updated dependencies [dc8c73f]
- Updated dependencies [3999dd5]
- Updated dependencies [9b4d5d5]
- Updated dependencies [492fb71]
- Updated dependencies [66593eb]
- Updated dependencies [fbc760e]
- Updated dependencies [650d6f9]
- Updated dependencies [cc2fa1b]
- Updated dependencies [e9ff652]
- Updated dependencies [3141b5d]
- Updated dependencies [650d6f9]
- Updated dependencies [fe54954]
- Updated dependencies [8cb165d]
- Updated dependencies [f7497fd]
- Updated dependencies [ff011e6]
- Updated dependencies [ba0be3d]
- Updated dependencies [fba437f]
- Updated dependencies [9530e19]
- Updated dependencies [d8ba09d]
- Updated dependencies [f51adf8]
- Updated dependencies [009b947]
- Updated dependencies [72736ef]
- Updated dependencies [5b509be]
- Updated dependencies [6909443]
- Updated dependencies [c7cafb1]
- Updated dependencies [5a651c8]
- Updated dependencies [29a44c2]
- Updated dependencies [c83c590]
- Updated dependencies [48b9f09]
- Updated dependencies [3b6b30e]
  - @opengeni/runtime@1.2.0
  - @opengeni/contracts@2.1.0
  - @opengeni/db@3.0.0
  - @opengeni/core@2.0.0
  - @opengeni/config@0.18.0
  - @opengeni/codex@0.2.18
  - @opengeni/github@0.5.0
  - @opengeni/capabilities@0.3.0
  - @opengeni/codemode@0.4.10
  - @opengeni/artifact-tool@0.3.2
  - @opengeni/documents@0.6.7
  - @opengeni/events@0.3.121
  - @opengeni/observability@0.8.1
  - @opengeni/storage@0.2.103

## 1.0.1

### Patch Changes

- 6f61d6e: Mint public `wss` live-view proxy URLs behind TLS terminators. Drain existing sandbox leases even when ownership is off. Treat ownership-disabled stream-capabilities as no live sandbox.
- f275cc7: Treat a resolved object PUT as the write. Expected-present reads retry not-found. Screenshot history re-resolves from the artifact row instead of a sticky unavailable receipt.
- Updated dependencies [81d2da0]
- Updated dependencies [3e60b2a]
- Updated dependencies [f275cc7]
- Updated dependencies [b230459]
- Updated dependencies [8fa9820]
- Updated dependencies [323db7f]
- Updated dependencies [4f9b2a9]
- Updated dependencies [2a70d94]
- Updated dependencies [3d451bf]
- Updated dependencies [18474f1]
- Updated dependencies [c19fad8]
- Updated dependencies [093c17f]
  - @opengeni/config@0.17.1
  - @opengeni/db@2.1.0
  - @opengeni/storage@0.2.102
  - @opengeni/documents@0.6.6
  - @opengeni/core@1.5.1
  - @opengeni/runtime@1.1.3
  - @opengeni/github@0.4.65
  - @opengeni/events@0.3.120

## 1.0.0

### Major Changes

- 2cb04e0: Retire Memory V1's standing prompt block and its agent writes. `memoryPromptMode` is now always `retrieval_only`: no pinned/recency working set is injected into any agent prompt, and the `legacy_standing` rollback opt-out can no longer be selected. The `memory_save` and `memory_correct` first-party tools are removed; durable agent writes go through `remember` (explicit user-directed) and task-note promotion (the agent's own findings), while `memory_search` remains so an agent can still read what a workspace knows.

  Nothing is rewritten or deleted: `knowledge_memories` rows, human REST/UI audit, search, correction, export, and the Memory Slack publication path are unchanged. A workspace that stored `legacy_standing` keeps the stored value in its passthrough settings bag, where it simply stops meaning anything, and already accepted turns keep the mode they recorded because those snapshots are immutable facts about what was composed. Migration 0295 changes no data; it reports whether anything was still relying on the mode rather than assuming it was unused.

### Patch Changes

- Updated dependencies [5dc88ef]
- Updated dependencies [1c78ed0]
- Updated dependencies [f4afa19]
- Updated dependencies [f4afa19]
- Updated dependencies [d581eef]
- Updated dependencies [994a743]
- Updated dependencies [a7df809]
- Updated dependencies [51123b4]
- Updated dependencies [8583779]
- Updated dependencies [a99ef33]
- Updated dependencies [79ee99b]
- Updated dependencies [368ee6c]
- Updated dependencies [2cb04e0]
- Updated dependencies [f4afa19]
- Updated dependencies [4541ab2]
- Updated dependencies [747222a]
- Updated dependencies [7bc1cd1]
- Updated dependencies [6d22ab5]
  - @opengeni/db@2.0.0
  - @opengeni/contracts@2.0.0
  - @opengeni/core@1.5.0
  - @opengeni/runtime@1.1.2
  - @opengeni/config@0.17.0
  - @opengeni/observability@0.8.0
  - @opengeni/documents@0.6.5
  - @opengeni/events@0.3.119
  - @opengeni/artifact-tool@0.3.1
  - @opengeni/codemode@0.4.9
  - @opengeni/github@0.4.64
  - @opengeni/storage@0.2.101

## 0.33.1

### Patch Changes

- Updated dependencies [a03b86f]
  - @opengeni/db@1.5.0
  - @opengeni/core@1.4.1
  - @opengeni/documents@0.6.4
  - @opengeni/events@0.3.118

## 0.33.0

### Minor Changes

- 55e0417: Raise the durable per-session system-instruction limit from 32768 to 65536 characters across the public and first-party MCP contracts.

### Patch Changes

- f804057: Remove the arbitrary per-turn Codemode call cap. One turn may journal as many Codemode calls as the work needs; recovery still reuses that same journal rather than minting a new budget.
- Updated dependencies [0a6c577]
- Updated dependencies [f804057]
- Updated dependencies [6937eaf]
- Updated dependencies [e6c2fee]
- Updated dependencies [b05130a]
- Updated dependencies [418b531]
- Updated dependencies [55e0417]
  - @opengeni/config@0.16.8
  - @opengeni/db@1.4.0
  - @opengeni/storage@0.2.100
  - @opengeni/artifact-tool@0.3.0
  - @opengeni/contracts@1.4.0
  - @opengeni/core@1.4.0
  - @opengeni/documents@0.6.3
  - @opengeni/github@0.4.63
  - @opengeni/runtime@1.1.1
  - @opengeni/events@0.3.117
  - @opengeni/codemode@0.4.8
  - @opengeni/observability@0.7.11

## 0.32.2

### Patch Changes

- Updated dependencies [4c2d958]
- Updated dependencies [4c2d958]
- Updated dependencies [4c2d958]
  - @opengeni/contracts@1.3.0
  - @opengeni/core@1.3.0
  - @opengeni/db@1.3.0
  - @opengeni/runtime@1.1.0
  - @opengeni/artifact-tool@0.2.13
  - @opengeni/codemode@0.4.7
  - @opengeni/config@0.16.7
  - @opengeni/documents@0.6.2
  - @opengeni/events@0.3.116
  - @opengeni/github@0.4.62
  - @opengeni/observability@0.7.10
  - @opengeni/storage@0.2.99

## 0.32.1

### Patch Changes

- Updated dependencies [a65505d]
  - @opengeni/db@1.2.0
  - @opengeni/core@1.2.1
  - @opengeni/documents@0.6.1
  - @opengeni/events@0.3.115

## 0.32.0

### Minor Changes

- c297fc0: Add permission-first Company Brain guidance, Knowledge, proposal, and content-free accepted-turn context inspection surfaces.
- c297fc0: Add the permission-filtered Company Brain read and deterministic OKF export
  surface, subject-scoped full guidance history, and the Company Brain discovery
  and export experience.
- c297fc0: Route derived Company Brain proposals through the immutable workspace learning-policy snapshot before destination admission.
  Add exact rooted Task-note to proposed workspace Knowledge promotion with immutable value-free provenance and replay-safe MCP tools.
  Add atomic Task-note correction/revert with immutable old/new lineage, strict attempt/version fencing, and replay-safe first-party tooling.
- e9aabaa: Wire the governed-learning evaluator and activation controller into the Company Brain learning-policy router. Ways-of-working proposals now record a content-free decision receipt after they commit; under `automatic`, an eligible preference decision is activated through the destination lifecycle (instruction policy keeps a human activation boundary). The route receipt gains `learning`, `learningFailure`, and activation receipt/destination facts; `activation.activated` is no longer always `false`.
- 1f860f0: Add durable publication and authenticated download support for session sandbox files. Agents can publish bounded `/workspace` outputs through a first-party tool, raw sandbox links can recover through the session API, retained file receipts render with downloads, and retained screenshots expose an explicit download action.
- c297fc0: Add atomic rooted Task-note promotion into inactive instruction-policy and
  preference proposals while preserving exact source evidence, replay identity,
  and human-only activation.
- 4eb7abd: `remember` with `lane: knowledge` now returns `confirmation_required` bound to the Knowledge claim, and `remember_confirm` (`claimId`) approves the claim through the Knowledge review lifecycle after the exact initiating human answered the bound canonical question with `save` (rolling migration 0274, `confirm_remember_knowledge_claim`, immutable `remember_knowledge_confirmation_receipts`). `remember_confirm` accepts either `proposalId` + `decisionReceiptId` (preference / instruction policy) or `claimId` (knowledge); the confirm receipt carries `claimId` and a `knowledge` activation summary with `undo: knowledge_review`.
- 89d4ab3: Add the explicit user-directed `remember` / `remember_confirm` agent tools. Content becomes exact task-note evidence promoted through the learning-policy router; a preference activates immediately under `automatic`, Knowledge stays proposal-only, and everything else returns a bound `request_human_input` payload whose `save` answer authorizes activation through the new rolling migration 0272 `activate_human_confirmed_learning_decision` capability (`authority_kind = human_confirmed`, human-input request id recorded on the receipt).
- 7454580: Retire the legacy Memory V1 `memory_save` agent tool from the default retrieval-only surface: it is now compatibility-only, excluded from the default first-party tool catalog, and registered only when a workspace opts into the `legacy_standing` rollback mode. Agents save user-directed knowledge through `remember` and their own findings through task notes and governed promotion; `memory_search` and `memory_correct` remain.
- f72563d: Slack now has exactly two authorities: the personal hosted Slack MCP grant and the OpenGeni workspace bot. The workspace-owned hosted Slack MCP connection is removed: OAuth start, reconnect, the callback fence, and capability enablement reject an explicit non-personal ownership for `https://mcp.slack.com/mcp`, an omitted ownership on that resource defaults to personal, and `listEnabledMcpCapabilityServers` no longer runs a workspace-scoped Slack MCP installation enabled by an earlier release. The bot manifest and canonical bot allowlist gain the bot-token Real-time Search scopes `search:read.public`, `search:read.files`, and `search:read.users` as requested-but-not-required extras; apply them to the Slack app before deploying, since the install URL requests every requested scope. The bot search tool itself is a separate change.
- c297fc0: Complete governed goal rewrites with strict agent change metadata, immutable
  proposal rejection and CAS-fenced rollback, bounded revision pagination, and
  accepted-turn root constraints that child agents may inherit or narrow. The
  original raw-array goal-revision list remains unchanged; bounded pagination is
  available through a separately named API and SDK surface.

### Patch Changes

- 1aa02d4: Ship the branded macOS Connected Machine icon from every control plane and
  promote the existing signed agent 0.1.15 release as the default stable channel.
- db758f3: Publish governed-learning activations and undos to the configured workspace Slack channel through the existing durable publication outbox. The dead durable-learning adapter (`publishDurableLearningOutcomeToSlack`) is replaced by `publishGovernedLearningEventToSlack`, which projects only content-free receipt facts, uses `governed-learning:<event>:<receiptId>` idempotency, and fails closed for Slack-derived evidence.
- 6a8954f: The `remember` and `memory_search` tool descriptions now state where saved facts actually live: a confirmed `lane: knowledge` fact enters the human-reviewed Knowledge claim lifecycle (not workspace memory), and indexed workspace documents are searched with `knowledge_search`/`knowledge_get` on the separate Document Search (docs) MCP server rather than through workspace `memory_search`.
- 16cbd7b: Make `retrieval_only` the default Company Brain memory prompt mode. An absent or unrecognized workspace `memoryPromptMode` now removes the broad Memory V1 standing block, excludes legacy preference-kind rows from agent search, and omits the company profile from child prompts; an explicit `legacy_standing` remains the per-workspace rollback opt-out. Rolling migration 0271 applies the same fallback at turn acceptance so frozen snapshots and the contracts resolver agree.
- 6860c5f: Add organization, workspace, and owner-private scopes for Rigs and Connected Machines. Personal machine use and Rig materialization now revalidate exact-attempt grants, membership, workspace access, authority epochs, and generations before runtime access.
- 6c45ceb: Start fresh progressive-disclosure turns with only local tools, `tool_search`,
  and MCP servers explicitly marked eager by the session. Prepare every other
  strict or optional MCP concurrently, join the exact catalog only when searched
  or invoked, and keep worker first-party MCP traffic on an internal endpoint
  instead of a sandbox-facing public route while preserving the distinct root,
  documents, and files MCP paths.
- Updated dependencies [1aa02d4]
- Updated dependencies [ca75ed9]
- Updated dependencies [c297fc0]
- Updated dependencies [91d5caf]
- Updated dependencies [c297fc0]
- Updated dependencies [c297fc0]
- Updated dependencies [02e21fa]
- Updated dependencies [c297fc0]
- Updated dependencies [987742d]
- Updated dependencies [987742d]
- Updated dependencies [db758f3]
- Updated dependencies [e9aabaa]
- Updated dependencies [1f860f0]
- Updated dependencies [6a8954f]
- Updated dependencies [c297fc0]
- Updated dependencies [22c0c21]
- Updated dependencies [5cd7b46]
- Updated dependencies [4eb7abd]
- Updated dependencies [89d4ab3]
- Updated dependencies [304462e]
- Updated dependencies [7454580]
- Updated dependencies [16cbd7b]
- Updated dependencies [30ba620]
- Updated dependencies [d168b8f]
- Updated dependencies [6860c5f]
- Updated dependencies [f72563d]
- Updated dependencies [c297fc0]
- Updated dependencies [c297fc0]
- Updated dependencies [6c45ceb]
- Updated dependencies [c297fc0]
- Updated dependencies [ea52ff2]
- Updated dependencies [cac85bc]
  - @opengeni/config@0.16.6
  - @opengeni/contracts@1.2.0
  - @opengeni/core@1.2.0
  - @opengeni/db@1.1.0
  - @opengeni/documents@0.6.0
  - @opengeni/runtime@1.0.3
  - @opengeni/github@0.4.61
  - @opengeni/storage@0.2.98
  - @opengeni/artifact-tool@0.2.12
  - @opengeni/codemode@0.4.6
  - @opengeni/events@0.3.114
  - @opengeni/observability@0.7.9

## 0.31.2

### Patch Changes

- Updated dependencies [b06071c]
  - @opengeni/capabilities@0.2.3

## 0.31.1

### Patch Changes

- Updated dependencies [a77e804]
  - @opengeni/capabilities@0.2.2

## 0.31.0

### Minor Changes

- 9c4e0b8: Add the workspace-bot Slack App Home task inbox with exact linked-user authorization, bounded active/attention/recent task projection, convergent `views.publish` refreshes, access-revocation clearing, and canonical manifest support.

### Patch Changes

- a551666: Fix local Gmail provider OAuth callbacks, Google scope equivalence, stable
  Discovery compilation, and installed API integration visibility in session
  tool selection.
- 4d1ed07: Preserve complete bounded lazy-search tool schemas across durable model history, expose Linux desktop application launch when the image supports it, suppress the managed Chrome sandbox warning, label Computer sessions as Desktops in the UI, and keep AnyDoc available in headed desktop sandboxes.
- a186330: Import supported Slack images for exact shared-conversation private handoffs only after the immutable shared-task policy is revalidated immediately before file access.
- e9e1016: Allow agent `goal_set` to replace completed goals while continuing to protect
  active and paused goal intent.
- ec00479: Add provider-free Google Drive release-readiness receipts, configurable persisted sync budgets, bounded request retry and timeout handling, and scoped sync health telemetry, dashboards, and alerts.
- ffbbf4c: Add organization, workspace, and owner-private Variable Set scopes with independent metadata, plaintext-read, write, attachment, and runtime-use authority. Runtime secret materialization now revalidates the exact live attempt and personal grant immediately before ciphertext egress while audits remain value-free.
- 234a5e7: Replay exact completed Integration facet configure receipts before mutable instance, Connection, or provider validation while preserving request conflicts and exact-subject isolation.
- c056063: Project exact Integration Facet ownership so shared or externally managed bindings are read-only and direct removal reports retained owners truthfully.
- Updated dependencies [79f57b5]
- Updated dependencies [a551666]
- Updated dependencies [31231dc]
- Updated dependencies [90c0c3e]
- Updated dependencies [9c4e0b8]
- Updated dependencies [e0e0102]
- Updated dependencies [4d1ed07]
- Updated dependencies [ce3b370]
- Updated dependencies [e98daf6]
- Updated dependencies [b2af2df]
- Updated dependencies [e9e1016]
- Updated dependencies [d7dfc01]
- Updated dependencies [ec00479]
- Updated dependencies [ffbbf4c]
- Updated dependencies [3843825]
- Updated dependencies [1ab8023]
- Updated dependencies [d34dd9a]
- Updated dependencies [79f57b5]
- Updated dependencies [eeb7cb6]
- Updated dependencies [886682d]
- Updated dependencies [234a5e7]
- Updated dependencies [c3f0598]
- Updated dependencies [79f57b5]
- Updated dependencies [d2f172c]
- Updated dependencies [04b1a1f]
- Updated dependencies [c056063]
  - @opengeni/codemode@0.4.5
  - @opengeni/capabilities@0.2.1
  - @opengeni/db@1.0.2
  - @opengeni/observability@0.7.8
  - @opengeni/contracts@1.1.0
  - @opengeni/core@1.1.0
  - @opengeni/agent-proto@0.5.1
  - @opengeni/config@0.16.5
  - @opengeni/events@0.3.113
  - @opengeni/runtime@1.0.2
  - @opengeni/xai-subscription@0.1.1
  - @opengeni/documents@0.5.42
  - @opengeni/artifact-tool@0.2.11
  - @opengeni/github@0.4.60
  - @opengeni/storage@0.2.97

## 0.30.3

### Patch Changes

- Updated dependencies [448117d]
  - @opengeni/contracts@1.0.1
  - @opengeni/core@1.0.1
  - @opengeni/db@1.0.1
  - @opengeni/documents@0.5.41
  - @opengeni/runtime@1.0.1
  - @opengeni/artifact-tool@0.2.10
  - @opengeni/codemode@0.4.4
  - @opengeni/config@0.16.4
  - @opengeni/events@0.3.112
  - @opengeni/github@0.4.59
  - @opengeni/observability@0.7.7
  - @opengeni/storage@0.2.96

## 0.30.2

### Patch Changes

- 11913b7: Add separately consented Google Drive editable-artifact publishing with an explicit writable destination, connector-action approval policy, Google-native conversion, and retry-safe provider reconciliation.
- Updated dependencies [083387e]
- Updated dependencies [11913b7]
  - @opengeni/contracts@1.0.0
  - @opengeni/core@1.0.0
  - @opengeni/db@1.0.0
  - @opengeni/runtime@1.0.0
  - @opengeni/artifact-tool@0.2.9
  - @opengeni/codemode@0.4.3
  - @opengeni/config@0.16.3
  - @opengeni/documents@0.5.40
  - @opengeni/events@0.3.111
  - @opengeni/github@0.4.58
  - @opengeni/observability@0.7.6
  - @opengeni/storage@0.2.95

## 0.30.1

### Patch Changes

- Updated dependencies [944be7f]
- Updated dependencies [499c70c]
  - @opengeni/codemode@0.4.2
  - @opengeni/codex@0.2.17
  - @opengeni/runtime@0.23.1
  - @opengeni/db@0.36.1
  - @opengeni/config@0.16.2
  - @opengeni/core@0.28.1
  - @opengeni/documents@0.5.39
  - @opengeni/events@0.3.110
  - @opengeni/github@0.4.57
  - @opengeni/storage@0.2.94

## 0.30.0

### Minor Changes

- 478d7fe: Add explicit, bounded root-task-tree coordination note tools with exact-attempt authority, private-session visibility, expiry, immutable create/archive receipts, and safe retry semantics.
- 478d7fe: Persist exact accepted-turn goal authority, separate semantic goal revisions
  from execution progress, and add policy-controlled rewrite proposals with API,
  SDK, MCP, and runtime support.

### Patch Changes

- d86610d: Prevent deterministic model-generated worker-spawn failures, hide exhausted nested-agent creation, and show bounded structured session orchestration diagnostics in worker timeline rows while preserving the advanced public REST/SDK create contract.
- 478d7fe: Add permission-first agent Knowledge search, exact fetch, and cursor-bounded browsing over authorized Documents.
- Updated dependencies [d86610d]
- Updated dependencies [d86610d]
- Updated dependencies [6435af7]
- Updated dependencies [478d7fe]
- Updated dependencies [d86610d]
- Updated dependencies [d86610d]
- Updated dependencies [d86610d]
- Updated dependencies [478d7fe]
- Updated dependencies [478d7fe]
- Updated dependencies [478d7fe]
  - @opengeni/contracts@0.50.0
  - @opengeni/core@0.28.0
  - @opengeni/runtime@0.23.0
  - @opengeni/db@0.36.0
  - @opengeni/config@0.16.1
  - @opengeni/documents@0.5.38
  - @opengeni/artifact-tool@0.2.8
  - @opengeni/codemode@0.4.1
  - @opengeni/events@0.3.109
  - @opengeni/github@0.4.56
  - @opengeni/observability@0.7.5
  - @opengeni/storage@0.2.93

## 0.29.2

### Patch Changes

- Updated dependencies [b0b2bed]
- Updated dependencies [a01170c]
  - @opengeni/agent-proto@0.5.0
  - @opengeni/codemode@0.4.0
  - @opengeni/config@0.16.0
  - @opengeni/contracts@0.49.0
  - @opengeni/runtime@0.22.0
  - @opengeni/db@0.35.1
  - @opengeni/core@0.27.2
  - @opengeni/documents@0.5.37
  - @opengeni/github@0.4.55
  - @opengeni/storage@0.2.92
  - @opengeni/artifact-tool@0.2.7
  - @opengeni/events@0.3.108
  - @opengeni/observability@0.7.4

## 0.29.1

### Patch Changes

- Updated dependencies [61e0b89]
  - @opengeni/runtime@0.21.2
  - @opengeni/core@0.27.1

## 0.29.0

### Minor Changes

- 8beed26: Add workspace-governed Slack shared-conversation task policies with durable enforcement and public contracts, and enforce vertical-only agent session authority across core and persistence.
- 8beed26: Add managed-human organization membership discovery. Expose the exact active
  self-membership and personal-workspace identity returned by the existing
  narrow provisioning capability through a managed-session-only API route and
  typed SDK method, while denying delegated/API-key principals and terminal
  memberships.
- 8beed26: Activate server-authoritative session visibility and content forking. Add user-private session ownership, authority-epoch transitions, explicit cross-workspace fork operations, session-scoped RLS actor propagation, and API authorization that preserves workspace-shared access while enforcing private-session ownership.

### Patch Changes

- 8beed26: Import authorized images from Slack direct messages and existing task-thread replies.
- Updated dependencies [8beed26]
- Updated dependencies [8beed26]
- Updated dependencies [8beed26]
- Updated dependencies [8beed26]
  - @opengeni/contracts@0.48.0
  - @opengeni/db@0.35.0
  - @opengeni/core@0.27.0
  - @opengeni/artifact-tool@0.2.6
  - @opengeni/codemode@0.3.3
  - @opengeni/config@0.15.1
  - @opengeni/documents@0.5.36
  - @opengeni/events@0.3.107
  - @opengeni/github@0.4.54
  - @opengeni/observability@0.7.3
  - @opengeni/runtime@0.21.1
  - @opengeni/storage@0.2.91

## 0.28.0

### Minor Changes

- 1e78f58: Replace provider presets and nullable integration identities with immutable Integration Definitions. Curated and workspace-authored integrations now share one definition-based contract, provenance model, OAuth callback, SDK route, runtime projection, and maintenance migration with no legacy API alias or fallback authority.
- 1e78f58: Make Facet definitions and bindings authoritative throughout the Integration domain. Public routes, SDK methods, Pack components, owner identities, physical tables, persisted manifests, and runtime projections now use one Facet vocabulary with a maintenance cutover and no compatibility aliases.
- 746bbbe: Add canonical human identities with multiple verified login bindings, revisioned and audited lifecycle operations, immediate session invalidation, fail-closed recovery and collision handling, and metadata-minimal managed identity API routes.
- 1e78f58: Make normalized Plugin, Version, Skill Facet, and component-owner records authoritative for curated and imported Skills. Add reviewed library install, list, update, preview, and uninstall contracts; preserve Pack and Plugin ownership independently; and retire every non-MCP row from the generic capability catalog and installation ledger through a collision-free maintenance migration.

### Patch Changes

- Updated dependencies [1e78f58]
- Updated dependencies [1c4ac69]
- Updated dependencies [1e78f58]
- Updated dependencies [746bbbe]
- Updated dependencies [1e78f58]
- Updated dependencies [9849e25]
- Updated dependencies [1e78f58]
  - @opengeni/capabilities@0.2.0
  - @opengeni/config@0.15.0
  - @opengeni/contracts@0.47.0
  - @opengeni/db@0.34.0
  - @opengeni/runtime@0.21.0
  - @opengeni/core@0.26.0
  - @opengeni/documents@0.5.35
  - @opengeni/github@0.4.53
  - @opengeni/storage@0.2.90
  - @opengeni/artifact-tool@0.2.5
  - @opengeni/codemode@0.3.2
  - @opengeni/events@0.3.106
  - @opengeni/observability@0.7.2

## 0.27.1

### Patch Changes

- Updated dependencies [73d34d6]
- Updated dependencies [3d74340]
  - @opengeni/codex@0.2.16
  - @opengeni/contracts@0.46.0
  - @opengeni/db@0.33.0
  - @opengeni/config@0.14.1
  - @opengeni/core@0.25.1
  - @opengeni/runtime@0.20.1
  - @opengeni/artifact-tool@0.2.4
  - @opengeni/codemode@0.3.1
  - @opengeni/documents@0.5.34
  - @opengeni/events@0.3.105
  - @opengeni/github@0.4.52
  - @opengeni/observability@0.7.1
  - @opengeni/storage@0.2.89

## 0.27.0

### Minor Changes

- d2def0c: Add the complete browser-native and semantic computer interaction system across managed sandboxes, Connected Machines, attached Chrome, and external browser placements. Ship durable browser identities, authentication repair, network routing, downloads/uploads, shared causal control, public SDK and React workbench surfaces, and one exact MCP/Codemode execution catalog with native Connected Machine access.

### Patch Changes

- d15d3e8: Repair the Slack reaction-task experience with initial-only session links, disabled link/media unfurls, workspace-service-principal delivery, conservative terminal-output coalescing, direct execution of safe specified requests, and bounded deterministic import of exact reacted-message PNG/JPEG/WebP attachments as reference-only workspace files. Preserve fail-closed provider-outcome reconciliation and keep generic model-facing posting unavailable without a trusted durable logical-delivery identity.
- Updated dependencies [d2def0c]
- Updated dependencies [314c7ba]
- Updated dependencies [5215c0e]
- Updated dependencies [d15d3e8]
- Updated dependencies [d241d13]
- Updated dependencies [3f81608]
- Updated dependencies [733c22f]
- Updated dependencies [42a1242]
  - @opengeni/codemode@0.3.0
  - @opengeni/config@0.14.0
  - @opengeni/contracts@0.45.0
  - @opengeni/core@0.25.0
  - @opengeni/db@0.32.0
  - @opengeni/observability@0.7.0
  - @opengeni/runtime@0.20.0
  - @opengeni/documents@0.5.33
  - @opengeni/github@0.4.51
  - @opengeni/storage@0.2.88
  - @opengeni/artifact-tool@0.2.3
  - @opengeni/events@0.3.104

## 0.26.1

### Patch Changes

- Updated dependencies [d73a2a9]
- Updated dependencies [b57d61f]
- Updated dependencies [5c5ea4a]
- Updated dependencies [98e807e]
  - @opengeni/capabilities@0.1.1
  - @opengeni/contracts@0.44.1
  - @opengeni/runtime@0.19.2
  - @opengeni/core@0.24.1
  - @opengeni/db@0.31.1
  - @opengeni/artifact-tool@0.2.2
  - @opengeni/codemode@0.2.2
  - @opengeni/config@0.13.2
  - @opengeni/documents@0.5.32
  - @opengeni/events@0.3.103
  - @opengeni/github@0.4.50
  - @opengeni/observability@0.6.2
  - @opengeni/storage@0.2.87

## 0.26.0

### Minor Changes

- aeb07f4: Add durable workspace decision publication to verified Slack bot channels with immutable configuration revisions, outbox attempts and receipts, bounded retries and terminal states, admin review/history UX, typed SDK methods, and a post-persistence governed-learning outcome adapter.

### Patch Changes

- 87e9ae6: Add durable Google Drive Changes cursors, Shared Drive-aware delta draining,
  bounded full reconciliation, cursor-invalid repair, and a default-off
  Workspace Events wake seam. Normalize My Drive's root alias before ancestry
  checks and preserve cumulative item, provider-request, and elapsed budgets
  across delta, continuation, and full-repair checkpoints. Carry bounded
  per-object revision floors across delta-to-full and checkpointed full scans so
  older or equal Drive revisions cannot regress accepted metadata/current-version
  state, fail closed on conflicting fallback identities, and keep the first
  observation in one scan generation as a durable monotonic floor. Fence item
  version/metadata writes plus checkpoint and terminal cursor settlement to the
  exact lease, initiating subject, scan, checkpoint generation, and accepted
  floor, so a lost full-page checkpoint cannot replay version 8 as version 7.
- 8b6803a: Make Modal sandbox recovery command-ready and accurately diagnosed, use workspace-only snapshots for new sessions, enforce checkpoint cadence, and publish cached rig images only after an independent cold boot.
- ff7203c: Add a read-only Atlassian Jira and Confluence connector with shared OAuth setup, selected-source live agent search and reads, and optional governed knowledge synchronization.
- Updated dependencies [87e9ae6]
- Updated dependencies [8b6803a]
- Updated dependencies [aeb07f4]
- Updated dependencies [ff7203c]
  - @opengeni/config@0.13.1
  - @opengeni/core@0.24.0
  - @opengeni/db@0.31.0
  - @opengeni/contracts@0.44.0
  - @opengeni/runtime@0.19.1
  - @opengeni/documents@0.5.31
  - @opengeni/github@0.4.49
  - @opengeni/storage@0.2.86
  - @opengeni/events@0.3.102
  - @opengeni/artifact-tool@0.2.1
  - @opengeni/codemode@0.2.1
  - @opengeni/observability@0.6.1

## 0.25.0

### Minor Changes

- b46f4de: Add a compact, cursor-paginated agent-topology read surface with root, direct-child, and search filters for lazy hierarchy browsers.
- dcfe6eb: Add canonical attempt-scoped CodeMode, browser and computer interaction, and durable collaborative editable artifacts. Agents and humans now share one artifact head through the same application authority; direct MCP and CodeMode support bounded inspection, fenced edits, trusted Office import, and asynchronous export to workspace files. The session UI gains a first-class Artifacts workspace, and React interaction viewers move to an explicit lazy-loadable subpath.
- a858835: Add unambiguous Slack installation bindings and a token-free, subject-bound workspace access-request lifecycle for signed Slack identity links.

### Patch Changes

- 2f4ce5e: Add durable Seedance video generation with workspace model and funding policy,
  secure media references, retained video artifacts, sandbox materialization,
  OpenGeni-credit and workspace-gateway funding, and SDK/React playback surfaces.
- 7954468: Recognize threaded Slack mentions delivered as message events, include bounded invocation context, and avoid duplicate final replies or repeated session links.
- d1db1d3: Make agent-spawned workers inherit omitted model, reasoning, and latency settings from the exact calling turn so Codex subscription sessions do not silently fall back to OpenGeni-credit models.
- bd5514e: Add explicitly enabled provider-neutral knowledge-source schedules with durable wake provenance, generation-fenced execution checkpoints and index obligations, fail-closed ACL activation seams, no-agent execution, layered pause state, shared schedule administration, and Google Drive source lifecycle integration.
- 90eea29: Make connected-machine removal show every dependent session and support an explicit canonical move-to-default-sandbox confirmation before revocation. Default moves prove managed sandbox readiness through the existing fleet route, active turns remain fail-closed, and typed swap rejections surface as visible errors instead of false success.
- 5fcad0a: Expose an agent-safe checkpointed listing of newly indexed documents with source and provenance metadata.
- Updated dependencies [b46f4de]
- Updated dependencies [2f4ce5e]
- Updated dependencies [d55a093]
- Updated dependencies [7954468]
- Updated dependencies [dcfe6eb]
- Updated dependencies [cccc2b3]
- Updated dependencies [d1db1d3]
- Updated dependencies [96965c2]
- Updated dependencies [a8e44ae]
- Updated dependencies [ad9123b]
- Updated dependencies [eade67f]
- Updated dependencies [31666e2]
- Updated dependencies [bd5514e]
- Updated dependencies [90eea29]
- Updated dependencies [a858835]
- Updated dependencies [5fcad0a]
  - @opengeni/contracts@0.43.0
  - @opengeni/db@0.30.0
  - @opengeni/config@0.13.0
  - @opengeni/core@0.23.0
  - @opengeni/network@0.2.2
  - @opengeni/runtime@0.19.0
  - @opengeni/agent-proto@0.4.0
  - @opengeni/artifact-tool@0.2.0
  - @opengeni/codemode@0.2.0
  - @opengeni/observability@0.6.0
  - @opengeni/documents@0.5.30
  - @opengeni/events@0.3.101
  - @opengeni/github@0.4.48
  - @opengeni/storage@0.2.85
  - @opengeni/codex@0.2.15

## 0.24.2

### Patch Changes

- 98b94e8: Project physical cancellation immediately from atomic Steer and Pause receipts, then reconcile it against durable queue truth.
- Updated dependencies [98b94e8]
- Updated dependencies [2cd6dce]
  - @opengeni/core@0.22.2
  - @opengeni/contracts@0.42.1
  - @opengeni/db@0.29.1
  - @opengeni/runtime@0.18.39
  - @opengeni/artifact-tool@0.1.1
  - @opengeni/config@0.12.10
  - @opengeni/documents@0.5.29
  - @opengeni/events@0.3.100
  - @opengeni/github@0.4.47
  - @opengeni/observability@0.5.16
  - @opengeni/storage@0.2.84

## 0.24.1

### Patch Changes

- Updated dependencies [df985c0]
  - @opengeni/core@0.22.1

## 0.24.0

### Minor Changes

- 7b2d5ff: Add trust-gated in-session capability recommendations, human-owned authorization
  requests, and a GitHub owner-consent flow that returns to the initiating session.
- d1189ba: Add the OpenGeni-owned document, spreadsheet, and presentation authoring engine,
  its durable API/domain/live-sync surfaces, first-party React workbench, and
  editable-artifact client SDK. Publish independently lazy, identity-pinned browser
  WASM runtimes for each editor modality.

### Patch Changes

- Updated dependencies [7b2d5ff]
- Updated dependencies [d1189ba]
  - @opengeni/contracts@0.42.0
  - @opengeni/core@0.22.0
  - @opengeni/artifact-tool@0.1.0
  - @opengeni/db@0.29.0
  - @opengeni/config@0.12.9
  - @opengeni/documents@0.5.28
  - @opengeni/events@0.3.99
  - @opengeni/github@0.4.46
  - @opengeni/observability@0.5.15
  - @opengeni/runtime@0.18.38
  - @opengeni/storage@0.2.83

## 0.23.19

### Patch Changes

- Updated dependencies [bea1e89]
  - @opengeni/runtime@0.18.37
  - @opengeni/core@0.21.27

## 0.23.18

### Patch Changes

- ef78ecf: Separate credential-free capability discovery from exact, permission-checked live-plane grants; mint terminal credentials just in time, preserve first input across connection setup, and bound pre-open terminal memory.
- Updated dependencies [ef78ecf]
  - @opengeni/contracts@0.41.4
  - @opengeni/runtime@0.18.36
  - @opengeni/config@0.12.8
  - @opengeni/core@0.21.26
  - @opengeni/db@0.28.18
  - @opengeni/documents@0.5.27
  - @opengeni/events@0.3.98
  - @opengeni/github@0.4.45
  - @opengeni/observability@0.5.14
  - @opengeni/storage@0.2.82

## 0.23.17

### Patch Changes

- Updated dependencies [8485ff5]
- Updated dependencies [dfcf698]
- Updated dependencies [1385585]
  - @opengeni/runtime@0.18.35
  - @opengeni/db@0.28.17
  - @opengeni/contracts@0.41.3
  - @opengeni/observability@0.5.13
  - @opengeni/core@0.21.25
  - @opengeni/documents@0.5.26
  - @opengeni/events@0.3.97
  - @opengeni/config@0.12.7
  - @opengeni/github@0.4.44
  - @opengeni/storage@0.2.81

## 0.23.16

### Patch Changes

- Updated dependencies [435a4f2]
  - @opengeni/runtime@0.18.34
  - @opengeni/core@0.21.24

## 0.23.15

### Patch Changes

- 4903fef: Recover side-effect-free Modal Channel-A reads through one additional cancel-aware fresh-handle rebuild when a provider command-router rollover outlives the first replacement handle.

## 0.23.14

### Patch Changes

- e627d88: Keep known-cold sandbox views passive, fence delayed live-read invalidations across draining transitions, and expose bounded structural Channel-A failure diagnostics without leaking provider details.
- Updated dependencies [e627d88]
  - @opengeni/observability@0.5.12
  - @opengeni/core@0.21.23

## 0.23.13

### Patch Changes

- e2edfbc: Add provider-aware image generation with permanent verified artifacts,
  prompt-cache-safe history, sandbox materialization, and SDK/React rendering.
- db82911: Keep teardown-owned workspaces capture-backed until explicit reacquisition reaches warm, and prevent historical events or capability reads from issuing provider I/O during teardown.
- 7f70d33: Bound long-running service memory, upgrade the OpenAI Agents SDK to 0.14.3, and preserve exact provider, streaming, and durable-resume semantics.
- Updated dependencies [e2edfbc]
- Updated dependencies [db82911]
- Updated dependencies [7f70d33]
  - @opengeni/codex@0.2.14
  - @opengeni/config@0.12.6
  - @opengeni/contracts@0.41.2
  - @opengeni/db@0.28.16
  - @opengeni/network@0.2.1
  - @opengeni/runtime@0.18.33
  - @opengeni/core@0.21.22
  - @opengeni/documents@0.5.25
  - @opengeni/github@0.4.43
  - @opengeni/storage@0.2.80
  - @opengeni/events@0.3.96
  - @opengeni/observability@0.5.11

## 0.23.12

### Patch Changes

- 56f612b: Isolate read handles from process-capable handles, replace Modal's transport in place when its command-router URL rotates, rebuild the exact lease-fenced handle once for side-effect-free reads after a typed provider outage, and correlate handle recovery safely across API and reaper logs.
- Updated dependencies [56f612b]
  - @opengeni/observability@0.5.10
  - @opengeni/runtime@0.18.32
  - @opengeni/core@0.21.21

## 0.23.11

### Patch Changes

- 5806484: Serialize separate read-only Modal Channel-A requests across API replicas while preserving concurrent reads inside each batch.
- Updated dependencies [5806484]
  - @opengeni/db@0.28.15
  - @opengeni/core@0.21.20
  - @opengeni/documents@0.5.24
  - @opengeni/events@0.3.95

## 0.23.10

### Patch Changes

- b59e5bd: Wait for concurrent structured sandbox reads to settle and retry only typed transient failures once.
- Updated dependencies [b59e5bd]
  - @opengeni/runtime@0.18.31
  - @opengeni/core@0.21.19

## 0.23.9

### Patch Changes

- Updated dependencies [81a51ac]
  - @opengeni/db@0.28.14
  - @opengeni/observability@0.5.9
  - @opengeni/core@0.21.18
  - @opengeni/documents@0.5.23
  - @opengeni/events@0.3.94

## 0.23.8

### Patch Changes

- 2727236: Make sandbox draining crash-safe with durable capture and teardown ownership, idempotent Modal snapshots, scoped operator holds, parallel Temporal reaping, exact lifecycle errors, and verified Local/Docker workspace recovery.
- Updated dependencies [2727236]
- Updated dependencies [c8eb465]
  - @opengeni/config@0.12.5
  - @opengeni/contracts@0.41.1
  - @opengeni/core@0.21.17
  - @opengeni/db@0.28.13
  - @opengeni/runtime@0.18.30
  - @opengeni/documents@0.5.22
  - @opengeni/github@0.4.42
  - @opengeni/storage@0.2.79
  - @opengeni/events@0.3.93
  - @opengeni/observability@0.5.8

## 0.23.7

### Patch Changes

- e1daf06: Preserve exact retained session-event payloads for explicit forensic full replay while keeping ordinary HTTP event reads byte-bounded through the existing projection.
- Updated dependencies [e1daf06]
  - @opengeni/events@0.3.92
  - @opengeni/core@0.21.16

## 0.23.6

### Patch Changes

- Updated dependencies [bb9a346]
  - @opengeni/config@0.12.4
  - @opengeni/contracts@0.41.0
  - @opengeni/core@0.21.15
  - @opengeni/db@0.28.12
  - @opengeni/runtime@0.18.29
  - @opengeni/documents@0.5.21
  - @opengeni/github@0.4.41
  - @opengeni/storage@0.2.78
  - @opengeni/events@0.3.91
  - @opengeni/observability@0.5.7

## 0.23.5

### Patch Changes

- Updated dependencies [a2099b1]
  - @opengeni/runtime@0.18.28
  - @opengeni/core@0.21.14

## 0.23.4

### Patch Changes

- Updated dependencies [74e7a31]
  - @opengeni/runtime@0.18.27
  - @opengeni/core@0.21.13

## 0.23.3

### Patch Changes

- Updated dependencies [909daef]
- Updated dependencies [dec7ada]
  - @opengeni/runtime@0.18.26
  - @opengeni/config@0.12.3
  - @opengeni/core@0.21.12
  - @opengeni/db@0.28.11
  - @opengeni/documents@0.5.20
  - @opengeni/github@0.4.40
  - @opengeni/storage@0.2.77
  - @opengeni/events@0.3.90

## 0.23.2

### Patch Changes

- ed969a4: Return typed validation errors for malformed session Send and Steer requests.
- Updated dependencies [7d13f51]
- Updated dependencies [7ac558e]
  - @opengeni/config@0.12.2
  - @opengeni/core@0.21.11
  - @opengeni/db@0.28.10
  - @opengeni/documents@0.5.19
  - @opengeni/github@0.4.39
  - @opengeni/runtime@0.18.25
  - @opengeni/storage@0.2.76
  - @opengeni/events@0.3.89

## 0.23.1

### Patch Changes

- fed43cf: Make embedded Files and Changes durable and responsive: capture complete branch comparisons, batch file-frontier and multi-repository Git reads behind one sandbox lease, preserve live stream responsiveness during reconciliation, harden portable sandbox reads, and polish the workbench's file tree, resizable panes, machine/terminal states, and embedded composer geometry.
- Updated dependencies [fed43cf]
- Updated dependencies [410835e]
  - @opengeni/contracts@0.40.0
  - @opengeni/runtime@0.18.24
  - @opengeni/storage@0.2.75
  - @opengeni/config@0.12.1
  - @opengeni/core@0.21.10
  - @opengeni/db@0.28.9
  - @opengeni/documents@0.5.18
  - @opengeni/events@0.3.88
  - @opengeni/github@0.4.38
  - @opengeni/observability@0.5.6

## 0.23.0

### Minor Changes

- f8eb9f9: Serve signed stable and beta Connected Machine update manifests from each enrolled deployment, with explicit release promotion pointers.

### Patch Changes

- 5dfb93d: Make Connected Machine command duration unbounded by default over replayable op-stream execution, preserve explicit positive deadlines for constrained deployments, wire and finalize streaming across direct and swapped machine routes, remove the generated service's aggregate memory throttle while retaining accounting and OOM isolation, and bound transient reordering memory by bytes without limiting command resources or output.
- Updated dependencies [f8eb9f9]
- Updated dependencies [5dfb93d]
- Updated dependencies [200586a]
- Updated dependencies [5dfb93d]
- Updated dependencies [5dfb93d]
  - @opengeni/config@0.12.0
  - @opengeni/runtime@0.18.23
  - @opengeni/contracts@0.39.5
  - @opengeni/core@0.21.9
  - @opengeni/db@0.28.8
  - @opengeni/documents@0.5.17
  - @opengeni/github@0.4.37
  - @opengeni/storage@0.2.74
  - @opengeni/events@0.3.87
  - @opengeni/observability@0.5.5

## 0.22.8

### Patch Changes

- Updated dependencies [377180c]
  - @opengeni/db@0.28.7
  - @opengeni/core@0.21.8
  - @opengeni/documents@0.5.16
  - @opengeni/events@0.3.86

## 0.22.7

### Patch Changes

- 70ced80: Add an offline-safe Connected Machine enrollment removal lifecycle with credential revocation, durable audit history, guarded route and lease handling, SDK/MCP support, and accessible active-list reconciliation.
- e636c36: Accept resumable voice chunks through Bun's native HTTP body reader without assuming the reader exposes an optional stream-lock release method.
- Updated dependencies [43fa8f4]
- Updated dependencies [70ced80]
- Updated dependencies [2c83ce5]
  - @opengeni/core@0.21.7
  - @opengeni/runtime@0.18.22
  - @opengeni/contracts@0.39.4
  - @opengeni/db@0.28.6
  - @opengeni/config@0.11.5
  - @opengeni/documents@0.5.15
  - @opengeni/events@0.3.85
  - @opengeni/github@0.4.36
  - @opengeni/observability@0.5.4
  - @opengeni/storage@0.2.73

## 0.22.6

### Patch Changes

- Updated dependencies [43d45c6]
  - @opengeni/codex@0.2.13
  - @opengeni/config@0.11.4
  - @opengeni/core@0.21.6
  - @opengeni/db@0.28.5
  - @opengeni/runtime@0.18.21
  - @opengeni/documents@0.5.14
  - @opengeni/github@0.4.35
  - @opengeni/storage@0.2.72
  - @opengeni/events@0.3.84

## 0.22.5

### Patch Changes

- 5d8bb99: Allow scheduled tasks to target and durably wake one authorized existing session without creating a helper session or replacing its goal.
- 238fb7e: Keep human-to-human Slack DM shortcuts initiating-user-private and route durable acknowledgements, progress, results, and replies through the invoking user's OpenGeni bot DM.
- 34c5cdb: Retain validated computer screenshots as authenticated, integrity-checked session artifacts with bounded event/history receipts, SDK range assembly, and React rendering while preserving historical inline-image compatibility.

  Fence screenshot cleanup and quota accounting across parent deletion, duplicate settlement, expiry, compensation, and garbage-collection races so provider objects are deleted only after durable lifecycle ownership and quota is released exactly once.

- 252095e: Keep durable composer voice recordings in automatic bounded recovery after transient failures, while requiring explicit insertion for every delayed or reload-recovered transcript.
- fb71b89: Anchor interval scheduled-task cadence to an explicit `startAt` instead of the Temporal epoch grid.
- Updated dependencies [b783f12]
- Updated dependencies [fc7cc08]
- Updated dependencies [ece124b]
- Updated dependencies [7a84e1b]
- Updated dependencies [5d8bb99]
- Updated dependencies [238fb7e]
- Updated dependencies [af24281]
- Updated dependencies [34c5cdb]
  - @opengeni/runtime@0.18.20
  - @opengeni/core@0.21.5
  - @opengeni/db@0.28.4
  - @opengeni/contracts@0.39.3
  - @opengeni/config@0.11.3
  - @opengeni/documents@0.5.13
  - @opengeni/events@0.3.83
  - @opengeni/github@0.4.34
  - @opengeni/observability@0.5.3
  - @opengeni/storage@0.2.71

## 0.22.4

### Patch Changes

- 7dbd057: Preserve provider-defined repository clone paths and centralize provider-declared `.git` alias semantics across resource identity and credential routing.
- 30a0b9a: Preserve internal content exactly, replace heuristic rewriting with lossless persistence, and keep public telemetry on reviewed structural projections.
- c3876d4: Preserve sliding managed-session renewal cookies on protected API responses so active browser sessions do not expire at their original sign-in boundary.
- 23de73b: Add explicitly permissioned, audited plaintext reads for encrypted workspace variable-set values across REST, SDK, React, MCP, and UI surfaces.
- Updated dependencies [1fbb6e7]
- Updated dependencies [7dbd057]
- Updated dependencies [78a1577]
- Updated dependencies [30a0b9a]
- Updated dependencies [c3876d4]
- Updated dependencies [23de73b]
- Updated dependencies [1503151]
- Updated dependencies [0b23696]
- Updated dependencies [4c7b956]
- Updated dependencies [42c04ce]
- Updated dependencies [a296081]
  - @opengeni/runtime@0.18.19
  - @opengeni/contracts@0.39.2
  - @opengeni/core@0.21.4
  - @opengeni/observability@0.5.2
  - @opengeni/codex@0.2.12
  - @opengeni/db@0.28.3
  - @opengeni/events@0.3.82
  - @opengeni/config@0.11.2
  - @opengeni/documents@0.5.12
  - @opengeni/github@0.4.33
  - @opengeni/storage@0.2.70

## 0.22.3

### Patch Changes

- 5d1d0c2: Make browser live streams visibility-aware, share one routed session feed,
  bound reconciliation and heartbeat recovery, coalesce overlapping reads, and
  expose the append, publish, and SSE connection lifecycle in metrics.
- ce823ce: Replace first-party MCP mutation entity echoes with strict, versioned compact
  receipts; add bounded scheduled-task list/detail projections and preserve worker
  session references across receipt and legacy timeline results.
- Updated dependencies [110d255]
- Updated dependencies [41f7ae3]
- Updated dependencies [5d1d0c2]
- Updated dependencies [ce823ce]
  - @opengeni/db@0.28.2
  - @opengeni/core@0.21.3
  - @opengeni/runtime@0.18.18
  - @opengeni/events@0.3.81
  - @opengeni/contracts@0.39.1
  - @opengeni/documents@0.5.11
  - @opengeni/config@0.11.1
  - @opengeni/github@0.4.32
  - @opengeni/observability@0.5.1
  - @opengeni/storage@0.2.69

## 0.22.2

### Patch Changes

- Updated dependencies [33166b0]
  - @opengeni/observability@0.5.0
  - @opengeni/core@0.21.2

## 0.22.1

### Patch Changes

- Updated dependencies [55f6ad0]
- Updated dependencies [18eea76]
  - @opengeni/db@0.28.1
  - @opengeni/runtime@0.18.17
  - @opengeni/core@0.21.1
  - @opengeni/documents@0.5.10
  - @opengeni/events@0.3.80

## 0.22.0

### Minor Changes

- 6eb0b23: Add production resumable composer transcription with exact-subject durable
  manifests, idempotent SHA-256 chunk uploads, bounded ffmpeg segmentation, one
  recording-wide provider pin, persisted retryable segment results, deterministic
  assembly, cross-browser SDK recovery, object-ledger cleanup, and expiry purging
  of transcript metadata after every provider object is confirmed deleted. Legacy
  one-shot voice input remains compatible.

### Patch Changes

- 49c7f9c: Prevent deadlocks between sandbox mutation settlement and retained-process promotion, retry idempotent settlement transactions after transient database conflicts, and clarify that an idle session sandbox can be restored when the next operation needs it.
- Updated dependencies [49c7f9c]
- Updated dependencies [5b6d36e]
- Updated dependencies [6eb0b23]
- Updated dependencies [5b6d36e]
  - @opengeni/db@0.28.0
  - @opengeni/config@0.11.0
  - @opengeni/contracts@0.39.0
  - @opengeni/core@0.21.0
  - @opengeni/runtime@0.18.16
  - @opengeni/documents@0.5.9
  - @opengeni/events@0.3.79
  - @opengeni/github@0.4.31
  - @opengeni/storage@0.2.68
  - @opengeni/observability@0.4.17

## 0.21.15

### Patch Changes

- Updated dependencies [cbf165a]
  - @opengeni/db@0.27.12
  - @opengeni/core@0.20.17
  - @opengeni/documents@0.5.8
  - @opengeni/events@0.3.78

## 0.21.14

### Patch Changes

- Updated dependencies [8135dbb]
- Updated dependencies [17643a5]
  - @opengeni/config@0.10.14
  - @opengeni/db@0.27.11
  - @opengeni/core@0.20.16
  - @opengeni/documents@0.5.7
  - @opengeni/github@0.4.30
  - @opengeni/runtime@0.18.15
  - @opengeni/storage@0.2.67
  - @opengeni/events@0.3.77

## 0.21.13

### Patch Changes

- Updated dependencies [c6c9acb]
  - @opengeni/runtime@0.18.14
  - @opengeni/core@0.20.15

## 0.21.12

### Patch Changes

- 69bc207: Keep Codex history canonical across subscriptions and providers, separate optional owner-designated Codex Apps authority from inference allocation, and fence Apps authorization through each remote request.
- c0f8e40: Prevent model-visible GitHub installation credential exposure and duplicate brokered MCP side effects after ambiguous 401 responses.
- Updated dependencies [69bc207]
- Updated dependencies [144fd9e]
- Updated dependencies [c0f8e40]
  - @opengeni/codex@0.2.11
  - @opengeni/core@0.20.14
  - @opengeni/db@0.27.10
  - @opengeni/runtime@0.18.13
  - @opengeni/contracts@0.38.3
  - @opengeni/config@0.10.13
  - @opengeni/documents@0.5.6
  - @opengeni/events@0.3.76
  - @opengeni/github@0.4.29
  - @opengeni/observability@0.4.16
  - @opengeni/storage@0.2.66

## 0.21.11

### Patch Changes

- Updated dependencies [8105c25]
  - @opengeni/runtime@0.18.12
  - @opengeni/core@0.20.13

## 0.21.10

### Patch Changes

- 4502474: Add workspace-default and explicitly personal ownership for first-party social connections, preserve causal personal authority for agent work, and retain actionable structured gateway errors.
- Updated dependencies [4502474]
- Updated dependencies [1ea5e62]
- Updated dependencies [ee79969]
  - @opengeni/contracts@0.38.2
  - @opengeni/core@0.20.12
  - @opengeni/db@0.27.9
  - @opengeni/runtime@0.18.11
  - @opengeni/config@0.10.12
  - @opengeni/documents@0.5.5
  - @opengeni/events@0.3.75
  - @opengeni/github@0.4.28
  - @opengeni/observability@0.4.15
  - @opengeni/storage@0.2.65

## 0.21.9

### Patch Changes

- Updated dependencies [dfa3aef]
  - @opengeni/core@0.20.11
  - @opengeni/db@0.27.8
  - @opengeni/documents@0.5.4
  - @opengeni/events@0.3.74

## 0.21.8

### Patch Changes

- 8c9b9a7: Return actionable operator configuration guidance when social OAuth credentials are missing.

## 0.21.7

### Patch Changes

- c29fd4c: Bound MCP OAuth callbacks through token exchange and persistence, return safe stage-specific failures to the capabilities UI, and replace incompatible dynamic client registrations with a compare-and-swap update.
- Updated dependencies [c29fd4c]
  - @opengeni/core@0.20.10
  - @opengeni/db@0.27.7
  - @opengeni/documents@0.5.3
  - @opengeni/events@0.3.73

## 0.21.6

### Patch Changes

- Updated dependencies [664c1d8]
  - @opengeni/network@0.2.0
  - @opengeni/core@0.20.9
  - @opengeni/db@0.27.6
  - @opengeni/runtime@0.18.10
  - @opengeni/documents@0.5.2
  - @opengeni/events@0.3.72

## 0.21.5

### Patch Changes

- Updated dependencies [c9d8b69]
  - @opengeni/contracts@0.38.1
  - @opengeni/db@0.27.5
  - @opengeni/config@0.10.11
  - @opengeni/core@0.20.8
  - @opengeni/documents@0.5.1
  - @opengeni/events@0.3.71
  - @opengeni/github@0.4.27
  - @opengeni/observability@0.4.14
  - @opengeni/runtime@0.18.9
  - @opengeni/storage@0.2.64

## 0.21.4

### Patch Changes

- Updated dependencies [b6e39fc]
- Updated dependencies [bef5920]
  - @opengeni/db@0.27.4
  - @opengeni/config@0.10.10
  - @opengeni/contracts@0.38.0
  - @opengeni/documents@0.5.0
  - @opengeni/core@0.20.7
  - @opengeni/events@0.3.70
  - @opengeni/github@0.4.26
  - @opengeni/runtime@0.18.8
  - @opengeni/storage@0.2.63
  - @opengeni/observability@0.4.13

## 0.21.3

### Patch Changes

- Updated dependencies [d5df927]
- Updated dependencies [4976e1c]
  - @opengeni/documents@0.4.1
  - @opengeni/core@0.20.6
  - @opengeni/network@0.1.2
  - @opengeni/db@0.27.3
  - @opengeni/runtime@0.18.7
  - @opengeni/events@0.3.69

## 0.21.2

### Patch Changes

- Updated dependencies [fd13ba9]
  - @opengeni/contracts@0.37.0
  - @opengeni/documents@0.4.0
  - @opengeni/config@0.10.9
  - @opengeni/core@0.20.5
  - @opengeni/db@0.27.2
  - @opengeni/events@0.3.68
  - @opengeni/github@0.4.25
  - @opengeni/observability@0.4.12
  - @opengeni/runtime@0.18.6
  - @opengeni/storage@0.2.62

## 0.21.1

### Patch Changes

- Updated dependencies [abe0de6]
  - @opengeni/config@0.10.8
  - @opengeni/contracts@0.36.1
  - @opengeni/core@0.20.4
  - @opengeni/db@0.27.1
  - @opengeni/documents@0.3.4
  - @opengeni/github@0.4.24
  - @opengeni/runtime@0.18.5
  - @opengeni/storage@0.2.61
  - @opengeni/events@0.3.67
  - @opengeni/observability@0.4.11

## 0.21.0

### Minor Changes

- 00f7d3b: Add durable, tenant-isolated onboarding proposals that atomically create inactive instruction-policy drafts with typed replay, stale-baseline, conflict, and audit contracts, plus a bounded Workspace State admin composer.

### Patch Changes

- Updated dependencies [00f7d3b]
  - @opengeni/contracts@0.36.0
  - @opengeni/db@0.27.0
  - @opengeni/config@0.10.7
  - @opengeni/core@0.20.3
  - @opengeni/documents@0.3.3
  - @opengeni/events@0.3.66
  - @opengeni/github@0.4.23
  - @opengeni/observability@0.4.10
  - @opengeni/runtime@0.18.4
  - @opengeni/storage@0.2.60

## 0.20.0

### Minor Changes

- b121e7c: Add durable Google Drive pause, resume, disconnect, reconnect, revoked-token,
  removed-app, and permission re-consent lifecycle handling with version-fenced
  state transitions, generation-bound disconnect idempotency, stale-replay
  protection, and secret-safe provider error classification.

### Patch Changes

- Updated dependencies [b121e7c]
  - @opengeni/contracts@0.35.0
  - @opengeni/db@0.26.0
  - @opengeni/config@0.10.6
  - @opengeni/core@0.20.2
  - @opengeni/documents@0.3.2
  - @opengeni/events@0.3.65
  - @opengeni/github@0.4.22
  - @opengeni/observability@0.4.9
  - @opengeni/runtime@0.18.3
  - @opengeni/storage@0.2.59

## 0.19.0

### Minor Changes

- b83af7a: Add replay-safe workspace instruction policy administration across the API,
  contracts, database, and SDK, including immutable operation receipts that reject
  changed requests reusing the same operation identifier.

### Patch Changes

- Updated dependencies [b83af7a]
  - @opengeni/contracts@0.34.0
  - @opengeni/db@0.25.0
  - @opengeni/config@0.10.5
  - @opengeni/core@0.20.1
  - @opengeni/documents@0.3.1
  - @opengeni/events@0.3.64
  - @opengeni/github@0.4.21
  - @opengeni/observability@0.4.8
  - @opengeni/runtime@0.18.2
  - @opengeni/storage@0.2.58

## 0.18.0

### Minor Changes

- 3e4842d: Add subject-authorized accepted-attempt governance inspection to Workspace State,
  including immutable policy/preference snapshot metadata and deterministic current
  drift classification without exposing prompt or personal preference content.

### Patch Changes

- d1f0c3d: Add immutable organization, workspace, and initiating-user personal authority to Documents and chunks; filter retrieval by exact account and authority before ranking; require exact account-admin authority for organization publication; and preserve authority through a drained API, worker, and indexing-workflow cutover.
- 1d0f2ae: Expose one effective document retrieval contract across REST, SDK, and MCP that binds the immutable initiating subject outside caller input, filters organization/workspace/personal authority before ranking, and preserves source plus authorization provenance in typed results.
- Updated dependencies [d1f0c3d]
- Updated dependencies [1d0f2ae]
- Updated dependencies [088d7cb]
- Updated dependencies [74bd3a5]
- Updated dependencies [3e4842d]
  - @opengeni/contracts@0.33.0
  - @opengeni/documents@0.3.0
  - @opengeni/core@0.20.0
  - @opengeni/db@0.24.0
  - @opengeni/config@0.10.4
  - @opengeni/runtime@0.18.1
  - @opengeni/events@0.3.63
  - @opengeni/github@0.4.20
  - @opengeni/observability@0.4.7
  - @opengeni/storage@0.2.57

## 0.17.0

### Minor Changes

- e03397d: Freeze workspace instruction policies and structured preference descriptors at
  the accepted logical-turn boundary, add immutable per-session policy roles, and
  compose the resulting exact-attempt governance into agent and compaction prompts.

### Patch Changes

- ecc4288: Add a deterministic, fail-closed Google Drive OAuth scope-capability contract and
  require recursive selected-source read access before callback persistence or
  source browsing.
- 4f15920: Add an authorized, server-mediated connected-Codex GPT-Live V3 WebRTC SDP path with credential-safe negotiation and browser lifecycle helpers.
- acfcf38: Preserve one durable task per distinct authorized Slack reaction when concurrent events share a canonical session, including route-bind, acknowledgement, and inbox-settlement recovery.
- Updated dependencies [13b961e]
- Updated dependencies [ecc4288]
- Updated dependencies [e03397d]
- Updated dependencies [4f15920]
- Updated dependencies [acfcf38]
- Updated dependencies [3baaebd]
  - @opengeni/contracts@0.32.0
  - @opengeni/core@0.19.0
  - @opengeni/db@0.23.0
  - @opengeni/runtime@0.18.0
  - @opengeni/codex@0.2.10
  - @opengeni/config@0.10.3
  - @opengeni/documents@0.2.72
  - @opengeni/events@0.3.62
  - @opengeni/github@0.4.19
  - @opengeni/observability@0.4.6
  - @opengeni/storage@0.2.56

## 0.16.6

### Patch Changes

- Updated dependencies [e62495f]
- Updated dependencies [b4982fa]
- Updated dependencies [b4982fa]
- Updated dependencies [70e6d56]
  - @opengeni/contracts@0.31.2
  - @opengeni/core@0.18.2
  - @opengeni/config@0.10.2
  - @opengeni/runtime@0.17.2
  - @opengeni/db@0.22.3
  - @opengeni/documents@0.2.71
  - @opengeni/events@0.3.61
  - @opengeni/github@0.4.18
  - @opengeni/observability@0.4.5
  - @opengeni/storage@0.2.55

## 0.16.5

### Patch Changes

- 9c4d73d: Add curated OpenGeni-credit and workspace-key Vercel AI Gateway model paths for
  DeepSeek V4 Flash and Kimi K3, including exact provider routing, cache-aware
  pricing and metering, Responses tool continuity, provider-blind catalog UX, and
  stable remote-compaction cache prefixes.
- Updated dependencies [9c4d73d]
  - @opengeni/config@0.10.1
  - @opengeni/contracts@0.31.1
  - @opengeni/core@0.18.1
  - @opengeni/db@0.22.2
  - @opengeni/runtime@0.17.1
  - @opengeni/documents@0.2.70
  - @opengeni/github@0.4.17
  - @opengeni/storage@0.2.54
  - @opengeni/events@0.3.60
  - @opengeni/observability@0.4.4

## 0.16.4

### Patch Changes

- Updated dependencies [8b3e46f]
  - @opengeni/config@0.10.0
  - @opengeni/contracts@0.31.0
  - @opengeni/core@0.18.0
  - @opengeni/runtime@0.17.0
  - @opengeni/db@0.22.1
  - @opengeni/documents@0.2.69
  - @opengeni/github@0.4.16
  - @opengeni/storage@0.2.53
  - @opengeni/events@0.3.59
  - @opengeni/observability@0.4.3

## 0.16.3

### Patch Changes

- e07eb52: Enforce frozen Allow, Ask, and Block connector action policies before provider execution while persisting metadata-only approval, decision, and outcome evidence.
- Updated dependencies [e07eb52]
- Updated dependencies [c4a0031]
- Updated dependencies [4fcb6af]
  - @opengeni/db@0.22.0
  - @opengeni/runtime@0.16.3
  - @opengeni/core@0.17.3
  - @opengeni/documents@0.2.68
  - @opengeni/events@0.3.58

## 0.16.2

### Patch Changes

- 6500589: Automatically restore and list each workspace's Default document collection so uploads no longer require creating a base first, while preserving existing base-specific APIs and optional collection organization.
- Updated dependencies [6500589]
  - @opengeni/documents@0.2.67
  - @opengeni/core@0.17.2

## 0.16.1

### Patch Changes

- Updated dependencies [2321119]
  - @opengeni/contracts@0.30.0
  - @opengeni/db@0.21.0
  - @opengeni/config@0.9.3
  - @opengeni/core@0.17.1
  - @opengeni/documents@0.2.66
  - @opengeni/events@0.3.57
  - @opengeni/github@0.4.15
  - @opengeni/observability@0.4.2
  - @opengeni/runtime@0.16.2
  - @opengeni/storage@0.2.52

## 0.16.0

### Minor Changes

- dd71248: Make workspace-owned MCP OAuth connections the default, add explicit personal
  connection ownership, and preserve exact delegated personal authority across
  turns, child sessions, goals, schedules, retries, and recovery with safe
  tool-level degradation when a personal connection is unavailable.

### Patch Changes

- 03ed7eb: Preserve the linked Slack user's latest effective browser-selected turn model for inbound tasks and surface bounded session admission failures in Slack.
- Updated dependencies [f4fa05c]
- Updated dependencies [dd71248]
- Updated dependencies [03ed7eb]
  - @opengeni/runtime@0.16.1
  - @opengeni/contracts@0.29.0
  - @opengeni/core@0.17.0
  - @opengeni/db@0.20.0
  - @opengeni/config@0.9.2
  - @opengeni/documents@0.2.65
  - @opengeni/events@0.3.56
  - @opengeni/github@0.4.14
  - @opengeni/observability@0.4.1
  - @opengeni/storage@0.2.51

## 0.15.6

### Patch Changes

- Updated dependencies [38ba6bc]
  - @opengeni/observability@0.4.0
  - @opengeni/runtime@0.16.0
  - @opengeni/core@0.16.3

## 0.15.5

### Patch Changes

- 3035b59: Publish regression coverage for Slack interaction durability, permanent preflight rejection, and read-only context-tool policy.
- Updated dependencies [1a2d41f]
  - @opengeni/db@0.19.0
  - @opengeni/core@0.16.2
  - @opengeni/documents@0.2.64
  - @opengeni/events@0.3.55

## 0.15.4

### Patch Changes

- 8ffa77e: Compress large JSON API responses and serve the production web application with precompressed, immutable hashed assets.

## 0.15.3

### Patch Changes

- 659b3ff: Harden Slack-triggered session delivery, identity linking, provider backoff, explicit connection-tool selection, and replay-safe bounded progress/final delivery.
- Updated dependencies [659b3ff]
  - @opengeni/contracts@0.28.1
  - @opengeni/db@0.18.1
  - @opengeni/config@0.9.1
  - @opengeni/core@0.16.1
  - @opengeni/documents@0.2.63
  - @opengeni/events@0.3.54
  - @opengeni/github@0.4.13
  - @opengeni/runtime@0.15.3
  - @opengeni/storage@0.2.50

## 0.15.2

### Patch Changes

- d4d8960: Keep Personal Slack UI, reconnect, and broker credential selection on one deterministic legacy-duplicate ordering.
- Updated dependencies [d4d8960]
- Updated dependencies [ec0bc02]
- Updated dependencies [3b8d653]
- Updated dependencies [5a4c559]
  - @opengeni/contracts@0.28.0
  - @opengeni/db@0.18.0
  - @opengeni/config@0.9.0
  - @opengeni/runtime@0.15.2
  - @opengeni/core@0.16.0
  - @opengeni/documents@0.2.62
  - @opengeni/events@0.3.53
  - @opengeni/github@0.4.12
  - @opengeni/storage@0.2.49

## 0.15.1

### Patch Changes

- 8243ffe: Allow browser SDK clients to call the public API from arbitrary origins with explicit bearer credentials while keeping cross-origin cookie sessions limited to operator-configured trusted origins.
- Updated dependencies [8243ffe]
  - @opengeni/config@0.8.1
  - @opengeni/core@0.15.1
  - @opengeni/db@0.17.1
  - @opengeni/documents@0.2.61
  - @opengeni/github@0.4.11
  - @opengeni/runtime@0.15.1
  - @opengeni/storage@0.2.48
  - @opengeni/events@0.3.52

## 0.15.0

### Minor Changes

- 1ec9912: Add generic, versioned workspace artifacts with content-addressed HTML storage, a static HTML/CSS renderer, rollback history, and first-party agent publishing tools. JavaScript and active or navigation-capable markup are removed from the initial renderer until executable artifacts have a stronger isolation boundary.

### Patch Changes

- Updated dependencies [dcc35c5]
- Updated dependencies [1ec9912]
  - @opengeni/config@0.8.0
  - @opengeni/contracts@0.27.0
  - @opengeni/core@0.15.0
  - @opengeni/db@0.17.0
  - @opengeni/runtime@0.15.0
  - @opengeni/documents@0.2.60
  - @opengeni/github@0.4.10
  - @opengeni/storage@0.2.47
  - @opengeni/events@0.3.51

## 0.14.4

### Patch Changes

- Updated dependencies [cb4d78d]
  - @opengeni/runtime@0.14.16
  - @opengeni/core@0.14.4

## 0.14.3

### Patch Changes

- Updated dependencies [c52acc0]
  - @opengeni/codex@0.2.9
  - @opengeni/config@0.7.22
  - @opengeni/contracts@0.26.1
  - @opengeni/core@0.14.3
  - @opengeni/db@0.16.2
  - @opengeni/runtime@0.14.15
  - @opengeni/documents@0.2.59
  - @opengeni/github@0.4.9
  - @opengeni/storage@0.2.46
  - @opengeni/events@0.3.50

## 0.14.2

### Patch Changes

- Updated dependencies [11cdf20]
  - @opengeni/runtime@0.14.14
  - @opengeni/core@0.14.2

## 0.14.1

### Patch Changes

- Updated dependencies [02fb98c]
  - @opengeni/db@0.16.1
  - @opengeni/core@0.14.1
  - @opengeni/documents@0.2.58
  - @opengeni/events@0.3.49

## 0.14.0

### Minor Changes

- f413e6c: Add real Workspace Insights: durable `model_call_facts` after authoritative
  `agent.model.usage`, a `workspace:admin` insights API over usage_events + facts +
  live joins, SDK client, and a web console that drops mock rollups for honest
  UTC credit/token/cache/warm/caps reporting.

### Patch Changes

- Updated dependencies [b5175a8]
- Updated dependencies [f413e6c]
  - @opengeni/db@0.16.0
  - @opengeni/contracts@0.26.0
  - @opengeni/core@0.14.0
  - @opengeni/documents@0.2.57
  - @opengeni/events@0.3.48
  - @opengeni/config@0.7.21
  - @opengeni/github@0.4.8
  - @opengeni/runtime@0.14.13
  - @opengeni/storage@0.2.45

## 0.13.6

### Patch Changes

- 0199108: Harden the workspace Slack bot with one fail-closed scope policy, deterministic legacy connection selection, and durable replay-safe message deletion operation identities.
- 42428a2: Add per-session Codex remote compaction v2 (`remote_v2` / `portable`), with UI landmarks, Codex-only model locking, and opaque token accounting aligned to Codex CLI.
- 7b65614: Keep over-limit viewer-only sandboxes drained until a fresh serialized balance
  or monthly-cap evaluation clears a durable workspace admission gate. Viewer
  reattach can no longer re-arm a draining box or spawn a cold successor, while a
  turn-held sandbox remains viewable.
- Updated dependencies [0199108]
- Updated dependencies [42428a2]
- Updated dependencies [7b65614]
- Updated dependencies [b2e975f]
- Updated dependencies [9f3b931]
  - @opengeni/contracts@0.25.0
  - @opengeni/core@0.13.10
  - @opengeni/db@0.15.6
  - @opengeni/runtime@0.14.12
  - @opengeni/config@0.7.20
  - @opengeni/github@0.4.7
  - @opengeni/storage@0.2.44
  - @opengeni/documents@0.2.56
  - @opengeni/events@0.3.47

## Unreleased

### Minor Changes

- Add server-side native voice-input transcription with OpenAI, Azure OpenAI, and gated experimental Codex subscription providers.
- Prefer Codex STT when subscription routing is enabled and a workspace has an
  active attached Codex credential; fall through to OpenAI/Azure when none is
  attached. Drop the unauthenticated Cloudflare HEAD probe.

## 0.13.5

### Patch Changes

- e19ba28: Prefer dynamic client registration for Linear MCP authorization when Linear advertises both DCR and Client ID Metadata Documents.
- Updated dependencies [710b081]
- Updated dependencies [b7df541]
  - @opengeni/core@0.13.9
  - @opengeni/contracts@0.24.3
  - @opengeni/config@0.7.19
  - @opengeni/db@0.15.5
  - @opengeni/runtime@0.14.11
  - @opengeni/documents@0.2.55
  - @opengeni/events@0.3.46
  - @opengeni/github@0.4.6
  - @opengeni/storage@0.2.43

## 0.13.4

### Patch Changes

- Updated dependencies [84fb671]
- Updated dependencies [96eb64b]
  - @opengeni/db@0.15.4
  - @opengeni/config@0.7.18
  - @opengeni/contracts@0.24.2
  - @opengeni/github@0.4.5
  - @opengeni/runtime@0.14.10
  - @opengeni/storage@0.2.42
  - @opengeni/core@0.13.8
  - @opengeni/documents@0.2.54
  - @opengeni/events@0.3.45

## 0.13.3

### Patch Changes

- Updated dependencies [510eae3]
  - @opengeni/db@0.15.3
  - @opengeni/core@0.13.7
  - @opengeni/documents@0.2.53
  - @opengeni/events@0.3.44

## 0.13.2

### Patch Changes

- 387cb73: Return the canonical validation envelope when a knowledge-search request exceeds the maximum result limit.
- ddff8db: Add the read-only Workspace State inventory with bounded, authorization-scoped
  Documents aggregates and a deterministic metadata-only Memory projection. The
  projection explicitly labels legacy `knowledge_memories` preference-kind counts
  as non-authoritative observations while preserving the structured preference
  registry as the sole active preference authority.
- Updated dependencies [3450ee5]
- Updated dependencies [ddff8db]
- Updated dependencies [0a9a6eb]
  - @opengeni/runtime@0.14.9
  - @opengeni/contracts@0.24.1
  - @opengeni/db@0.15.2
  - @opengeni/documents@0.2.52
  - @opengeni/config@0.7.17
  - @opengeni/storage@0.2.41
  - @opengeni/core@0.13.6
  - @opengeni/events@0.3.43
  - @opengeni/github@0.4.4

## 0.13.1

### Patch Changes

- Updated dependencies [6d167f4]
  - @opengeni/codex@0.2.8
  - @opengeni/db@0.15.1
  - @opengeni/config@0.7.16
  - @opengeni/core@0.13.5
  - @opengeni/runtime@0.14.8
  - @opengeni/documents@0.2.51
  - @opengeni/events@0.3.42
  - @opengeni/github@0.4.3
  - @opengeni/storage@0.2.40

## 0.13.0

### Minor Changes

- 1f6f13f: Add the isolated, versioned organization/workspace/user preference registry,
  including audited proposal and activation flows, deterministic attempt-bound
  descriptors, authorized full-content retrieval, REST/MCP tools, and SDK types.
  Attempt reads revalidate current generation and immutable-human authority in one
  locked transaction; lifecycle writes use scope-version CAS and database-owned
  audit functions that prevent direct head mutation or history erasure. Snapshot
  creation is database-canonical and lifecycle governance requires a signed
  `human_session` principal; expiry filtering and supersession are transactionally
  enforced before bounds or terminal mutation.

### Patch Changes

- a19971e: Treat native provider snapshot receipts as typed opaque artifacts instead of tar
  trees; track every Modal Image in a provider-bound, crash-safe checkpoint ledger;
  garbage-collect displaced and publication-losing Images; adopt only provable
  legacy ownership; bind retained processes to their exact Modal namespace and
  reconcile historical terminal boxes without touching successors; rotate finite
  Modal boxes through the canonical checkpoint/drain/rematerialization path before
  their persisted deadline without checkpointing across an active direct API
  mutation; memoize terminal recovery failures; and use Modal's
  documented 24-hour maximum as the default hard box lifetime. Frame confined
  filesystem/Git command output at both boundaries with a fresh attempt nonce and
  strict exit-status parsing so provider diagnostics, truncation, or delayed
  retries cannot corrupt Modal-like `execCommand` control records. Upgrade the
  Modal JavaScript SDK to 0.9.0 and explicitly retain native checkpoint Images
  until the provider-bound artifact ledger proves that their exact ids are safe
  to garbage-collect.
- Updated dependencies [a19971e]
- Updated dependencies [1f6f13f]
  - @opengeni/config@0.7.15
  - @opengeni/contracts@0.24.0
  - @opengeni/db@0.15.0
  - @opengeni/runtime@0.14.7
  - @opengeni/core@0.13.4
  - @opengeni/documents@0.2.50
  - @opengeni/github@0.4.2
  - @opengeni/storage@0.2.39
  - @opengeni/events@0.3.41

## 0.12.16

### Patch Changes

- Updated dependencies [848287f]
- Updated dependencies [2a7900f]
- Updated dependencies [821f664]
  - @opengeni/db@0.14.7
  - @opengeni/runtime@0.14.6
  - @opengeni/core@0.13.3
  - @opengeni/documents@0.2.49
  - @opengeni/events@0.3.40

## 0.12.15

### Patch Changes

- Updated dependencies [2aca964]
  - @opengeni/db@0.14.6
  - @opengeni/core@0.13.2
  - @opengeni/documents@0.2.48
  - @opengeni/events@0.3.39

## 0.12.14

### Patch Changes

- ad0bdc3: Surface managed-credit admission rejections with actionable composer recovery guidance while preserving drafts and attachments, and canonicalize default attachment mounts across established-session draft admission and replay.
- Updated dependencies [ad0bdc3]
  - @opengeni/contracts@0.23.1
  - @opengeni/db@0.14.5
  - @opengeni/config@0.7.14
  - @opengeni/core@0.13.1
  - @opengeni/documents@0.2.47
  - @opengeni/events@0.3.38
  - @opengeni/github@0.4.1
  - @opengeni/runtime@0.14.5
  - @opengeni/storage@0.2.38

## 0.12.13

### Patch Changes

- 39b1b84: Keep MCP request timeouts distinct from recoverable connection authentication errors.
- bcb50cf: Thread the configured Connected Machine control and exec deadlines through
  `run_on`, and return truthful typed timeout/deadline command receipts without
  replaying ambiguous execution.
- Updated dependencies [ea38a4c]
- Updated dependencies [39b1b84]
- Updated dependencies [1973d2a]
- Updated dependencies [bcb50cf]
- Updated dependencies [8478e60]
  - @opengeni/db@0.14.4
  - @opengeni/runtime@0.14.4
  - @opengeni/core@0.13.0
  - @opengeni/documents@0.2.46
  - @opengeni/events@0.3.37

## 0.12.12

### Patch Changes

- Updated dependencies [33dc88f]
- Updated dependencies [36451c6]
  - @opengeni/contracts@0.23.0
  - @opengeni/github@0.4.0
  - @opengeni/config@0.7.13
  - @opengeni/runtime@0.14.3
  - @opengeni/core@0.12.10
  - @opengeni/db@0.14.3
  - @opengeni/documents@0.2.45
  - @opengeni/events@0.3.36
  - @opengeni/storage@0.2.37

## 0.12.11

### Patch Changes

- 47a0927: Authorize first-party MCP Pause, Resume, and Agent Steer commands exactly once at the canonical command boundary instead of repeating the embedding host authorization call before persistence.
- 1c4018e: Replace one-turn tool overrides with one durable session tool policy, expose
  OpenGeni-native tools in the same selection, default available tools on, and
  render delivered machine inputs as compact typed timeline updates instead of
  raw protocol JSON.
- Updated dependencies [47a0927]
- Updated dependencies [1c4018e]
  - @opengeni/core@0.12.9
  - @opengeni/config@0.7.12
  - @opengeni/contracts@0.22.1
  - @opengeni/db@0.14.2
  - @opengeni/documents@0.2.44
  - @opengeni/github@0.3.24
  - @opengeni/runtime@0.14.2
  - @opengeni/storage@0.2.36
  - @opengeni/events@0.3.35

## 0.12.10

### Patch Changes

- 83db425: Reuse the already-validated inline workspace-capture response for an immutable capture revision instead of repeating full manifest schema validation on every poll.

## 0.12.9

### Patch Changes

- 6908a7a: Resolve session existence and the latest workspace capture in one RLS-scoped query so capture metadata requests avoid loading the full session projection.
- Updated dependencies [6908a7a]
  - @opengeni/db@0.14.1
  - @opengeni/core@0.12.8
  - @opengeni/documents@0.2.43
  - @opengeni/events@0.3.34

## 0.12.8

### Patch Changes

- 37bb6f7: Cache validated immutable workspace-capture manifests within strict process-local memory bounds.

## 0.12.7

### Patch Changes

- Updated dependencies [f2eebc8]
  - @opengeni/core@0.12.7

## 0.12.6

### Patch Changes

- dfc3235: Separate first-party MCP authorization from exact per-session tool visibility, add fail-closed registration policy, and isolate file download URLs on the files MCP surface.
- Updated dependencies [29ad09b]
- Updated dependencies [b2e23f3]
- Updated dependencies [dfc3235]
  - @opengeni/contracts@0.22.0
  - @opengeni/db@0.14.0
  - @opengeni/runtime@0.14.1
  - @opengeni/config@0.7.11
  - @opengeni/core@0.12.6
  - @opengeni/documents@0.2.42
  - @opengeni/events@0.3.33
  - @opengeni/github@0.3.23
  - @opengeni/storage@0.2.35

## 0.12.5

### Patch Changes

- 519d93c: Add validated inline per-session skills and discover skills directly from already-materialized repository resources.
- Updated dependencies [519d93c]
- Updated dependencies [7b962a6]
  - @opengeni/contracts@0.21.0
  - @opengeni/runtime@0.14.0
  - @opengeni/config@0.7.10
  - @opengeni/core@0.12.5
  - @opengeni/db@0.13.4
  - @opengeni/documents@0.2.41
  - @opengeni/events@0.3.32
  - @opengeni/github@0.3.22
  - @opengeni/storage@0.2.34

## 0.12.4

### Patch Changes

- 110bb77: Enforce exact-subject ownership for personal OAuth capabilities and add secure direct OAuth installation for the separate workspace OpenGeni Slack bot.
- Updated dependencies [110bb77]
  - @opengeni/config@0.7.9
  - @opengeni/contracts@0.20.2
  - @opengeni/core@0.12.4
  - @opengeni/db@0.13.3
  - @opengeni/runtime@0.13.14
  - @opengeni/documents@0.2.40
  - @opengeni/github@0.3.21
  - @opengeni/storage@0.2.33
  - @opengeni/events@0.3.31

## 0.12.3

### Patch Changes

- Updated dependencies [8b8545e]
  - @opengeni/db@0.13.2
  - @opengeni/core@0.12.3
  - @opengeni/documents@0.2.39
  - @opengeni/events@0.3.30

## 0.12.2

### Patch Changes

- f92af07: Keep Toolspace MCP networking portable under Bun and return a valid empty `tools/list` result when no programmatic tools are currently available.
- Updated dependencies [f92af07]
  - @opengeni/runtime@0.13.13
  - @opengeni/core@0.12.2

## 0.12.1

### Patch Changes

- Updated dependencies [ffd246c]
  - @opengeni/contracts@0.20.1
  - @opengeni/runtime@0.13.12
  - @opengeni/config@0.7.8
  - @opengeni/core@0.12.1
  - @opengeni/db@0.13.1
  - @opengeni/documents@0.2.38
  - @opengeni/events@0.3.29
  - @opengeni/github@0.3.20
  - @opengeni/storage@0.2.32

## 0.12.0

### Minor Changes

- 06a5801: Add the backend workspace instruction-policy revision, activation, rollback, audit, API, and SDK control surface.
- 5511c24: Add a secure workspace-shared OpenGeni Slack bot connection with schema-backed verified-install eligibility, immutable team/bot identity across reinstall, idempotent post-operation convergence, exact scope validation, first-party channel/history/user/post tools, explicit scheduled-task routing and rebinding, and install/reinstall/recovery UI and documentation.

### Patch Changes

- fd764e0: Route direct file, Git, and terminal calls to a machine-targeted session from the first request without creating a phantom provider lease, and make token-driven agent installation replace stale enrollment credentials.
- Updated dependencies [06a5801]
- Updated dependencies [9326255]
- Updated dependencies [fd764e0]
- Updated dependencies [5511c24]
  - @opengeni/contracts@0.20.0
  - @opengeni/db@0.13.0
  - @opengeni/config@0.7.7
  - @opengeni/core@0.12.0
  - @opengeni/documents@0.2.37
  - @opengeni/events@0.3.28
  - @opengeni/github@0.3.19
  - @opengeni/runtime@0.13.11
  - @opengeni/storage@0.2.31

## 0.11.8

### Patch Changes

- Updated dependencies [9a8f793]
- Updated dependencies [c135339]
- Updated dependencies [543bb26]
- Updated dependencies [8356146]
  - @opengeni/contracts@0.19.4
  - @opengeni/db@0.12.6
  - @opengeni/github@0.3.18
  - @opengeni/core@0.11.8
  - @opengeni/runtime@0.13.10
  - @opengeni/config@0.7.6
  - @opengeni/documents@0.2.36
  - @opengeni/events@0.3.27
  - @opengeni/storage@0.2.30

## 0.11.7

### Patch Changes

- a0f2442: Return typed correlation-safe API failures, discard bounded non-JSON gateway bodies in the SDK, preserve retryability and ambiguous mutation outcomes, and keep composer drafts stable across transient failures and live policy rerenders.
- Updated dependencies [a0f2442]
  - @opengeni/contracts@0.19.3
  - @opengeni/config@0.7.5
  - @opengeni/core@0.11.7
  - @opengeni/db@0.12.5
  - @opengeni/documents@0.2.35
  - @opengeni/events@0.3.26
  - @opengeni/github@0.3.17
  - @opengeni/runtime@0.13.9
  - @opengeni/storage@0.2.29

## 0.11.6

### Patch Changes

- Updated dependencies [85cb323]
  - @opengeni/config@0.7.4
  - @opengeni/contracts@0.19.2
  - @opengeni/core@0.11.6
  - @opengeni/db@0.12.4
  - @opengeni/documents@0.2.34
  - @opengeni/github@0.3.16
  - @opengeni/runtime@0.13.8
  - @opengeni/storage@0.2.28
  - @opengeni/events@0.3.25

## 0.11.5

### Patch Changes

- Updated dependencies [1386679]
- Updated dependencies [b7290a3]
- Updated dependencies [dcde939]
- Updated dependencies [5685f32]
- Updated dependencies [de20184]
  - @opengeni/db@0.12.3
  - @opengeni/runtime@0.13.7
  - @opengeni/config@0.7.3
  - @opengeni/contracts@0.19.1
  - @opengeni/core@0.11.5
  - @opengeni/documents@0.2.33
  - @opengeni/events@0.3.24
  - @opengeni/github@0.3.15
  - @opengeni/storage@0.2.27

## 0.11.4

### Patch Changes

- Updated dependencies [7c6aa7c]
  - @opengeni/config@0.7.2
  - @opengeni/db@0.12.2
  - @opengeni/core@0.11.4
  - @opengeni/documents@0.2.32
  - @opengeni/github@0.3.14
  - @opengeni/runtime@0.13.6
  - @opengeni/storage@0.2.26
  - @opengeni/events@0.3.23

## 0.11.3

### Patch Changes

- Updated dependencies [d03ee4b]
  - @opengeni/runtime@0.13.5
  - @opengeni/core@0.11.3

## 0.11.2

### Patch Changes

- 55c6559: Retain release-capable source heads with immutable GitHub prereleases and make
  the unbaked agent installer resolve through an explicitly configured stable
  version instead of a mutable release alias.
- Updated dependencies [55c6559]
- Updated dependencies [ac20b93]
  - @opengeni/config@0.7.1
  - @opengeni/runtime@0.13.4
  - @opengeni/core@0.11.2
  - @opengeni/db@0.12.1
  - @opengeni/documents@0.2.31
  - @opengeni/github@0.3.13
  - @opengeni/storage@0.2.25
  - @opengeni/events@0.3.22

## 0.11.1

### Patch Changes

- Updated dependencies [43e3503]
  - @opengeni/runtime@0.13.3
  - @opengeni/core@0.11.1

## 0.11.0

### Minor Changes

- 46bac05: Enforce a configurable inclusive nested-agent depth at the transactional
  session-creation boundary with a server default of three. Persist immutable
  lineage and policy snapshots, and return idempotent typed denial evidence without
  creating run, workflow, sandbox, usage, or billing artifacts.

### Patch Changes

- c549ed8: Persist and transactionally materialize revisioned active-goal continuation
  obligations, recover their Temporal delivery without human input or model
  polling, preserve authoritative human/Steer ordering, and expose truthful
  scheduled, running, blocked, and invariant-broken continuation state to clients.
  Make agent goal updates revisioned, attempt-recoverable commands so ambiguous
  commit responses reconcile without duplicate mutation or stale overwrites.
- 860de22: Persist actor-private pre-session drafts on the server, consume only the exact accepted revision after durable session initialization, return structured create errors, deduplicate create resources, derive checksums for SDK uploads, restore finalized attachments without browser-local byte authority, and preserve attachments added while an earlier send is in flight.
- 5b57a2d: Make provisioned-sandbox recovery truthful and atomic. Provider existence,
  lease liveness, route attachment, archive availability, restore progress,
  verified workspace readiness, and epochs are exposed separately; attach/swap
  must certify readiness. Definitive provider loss is exact-instance fenced,
  concurrent observers receive typed recovery/superseded outcomes, and ambiguous
  operations are never replayed. Rematerialization selects one verified archive
  revision under the lease lock, verifies archive bytes and restored tree contents,
  and fails closed as degraded or unrecoverable instead of publishing a partial,
  mixed, previous, or clean fallback workspace.

  Unify every persistable workspace mutation under durable turn, API-direct, or
  retained-process authority. Direct requests use exact request UUID holders;
  yielded processes retain their parent admission and exact pinned provider/route
  identity until durable exit/loss settlement. Direct/process authority blocks
  archive capture, process stdin receives a distinct mutation admission, and PTY
  control cannot be rerouted by active-pointer movement.

  Make terminal execution physically synchronous: `terminalExec` always returns a
  numeric `exitCode` with `running: false`, and timeout/error paths return only
  after exact process-group absence and retained settlement. Interactive PTYs open
  only after durable promotion, close only on exact terminal proof, and report
  provider loss truthfully.

  Activate the generation/process schema through maintenance migration 0117. All
  old API/control/turn writers must stop before the one-way cutover and may not
  restart afterward; archive completeness requires the exact closed generation.

- Updated dependencies [c549ed8]
- Updated dependencies [46bac05]
- Updated dependencies [860de22]
- Updated dependencies [5b57a2d]
  - @opengeni/contracts@0.19.0
  - @opengeni/db@0.12.0
  - @opengeni/config@0.7.0
  - @opengeni/core@0.11.0
  - @opengeni/runtime@0.13.2
  - @opengeni/documents@0.2.30
  - @opengeni/events@0.3.21
  - @opengeni/github@0.3.12
  - @opengeni/storage@0.2.24

## 0.10.0

### Minor Changes

- 0ed0f01: Add per-member session pin preferences with isolated server persistence, bounded/reused stable
  pagination snapshots, snapshot-free pin polling, typed SDK and React reconciliation, and accessible
  list and header controls.

### Patch Changes

- Updated dependencies [744a93d]
- Updated dependencies [0ed0f01]
- Updated dependencies [b32938f]
  - @opengeni/config@0.6.10
  - @opengeni/contracts@0.18.1
  - @opengeni/db@0.11.0
  - @opengeni/core@0.10.1
  - @opengeni/documents@0.2.29
  - @opengeni/github@0.3.11
  - @opengeni/runtime@0.13.1
  - @opengeni/storage@0.2.23
  - @opengeni/events@0.3.20

## 0.9.0

### Minor Changes

- 0d60720: Add capability-first session tool policies with omission-as-discovery defaults,
  explicit per-turn narrowing and child inheritance, secret-safe effective-policy
  projections, stable lazy `tool_search` catalogs, and matching API, SDK, React,
  worker, embedding, and audit contracts.

  Harden credential-bearing MCP and OAuth traffic with destination-bound
  credentials, single-resolution DNS-pinned transport, bounded catalogs, schemas,
  results, request and response bodies, and independently validated manual
  redirects. Extend renewable, session-bound Toolspace access to connected
  machines while dynamically fencing every call to the session's active attempt.

### Patch Changes

- Updated dependencies [0d60720]
- Updated dependencies [bdd531c]
  - @opengeni/config@0.6.9
  - @opengeni/contracts@0.18.0
  - @opengeni/core@0.10.0
  - @opengeni/db@0.10.7
  - @opengeni/network@0.1.1
  - @opengeni/runtime@0.13.0
  - @opengeni/codex@0.2.7
  - @opengeni/documents@0.2.28
  - @opengeni/github@0.3.10
  - @opengeni/storage@0.2.22
  - @opengeni/events@0.3.19

## 0.8.7

### Patch Changes

- 524599e: Normalize model, provider, upstream deployment, credential source, billing,
  capability, health, and pricing identity; expose a secret-safe authenticated
  workspace catalog with separate fail-closed credential readiness for federated
  providers; and persist the accepted model/reasoning execution policy on new
  logical turns.
- Updated dependencies [524599e]
  - @opengeni/config@0.6.8
  - @opengeni/contracts@0.17.3
  - @opengeni/core@0.9.7
  - @opengeni/db@0.10.6
  - @opengeni/runtime@0.12.6
  - @opengeni/documents@0.2.27
  - @opengeni/github@0.3.9
  - @opengeni/storage@0.2.21
  - @opengeni/events@0.3.18

## 0.8.6

### Patch Changes

- 229902b: Add trustworthy per-subscription Codex quota/reset-credit overview and allocator OCC controls, plus an owning-human managed-cookie-only reset redemption flow with durable ambiguity-safe provider idempotency.
- Updated dependencies [229902b]
  - @opengeni/codex@0.2.6
  - @opengeni/db@0.10.5
  - @opengeni/core@0.9.6
  - @opengeni/config@0.6.7
  - @opengeni/runtime@0.12.5
  - @opengeni/documents@0.2.26
  - @opengeni/events@0.3.17
  - @opengeni/github@0.3.8
  - @opengeni/storage@0.2.20

## 0.8.5

### Patch Changes

- Updated dependencies [4966649]
- Updated dependencies [cb188f9]
  - @opengeni/contracts@0.17.2
  - @opengeni/db@0.10.4
  - @opengeni/config@0.6.6
  - @opengeni/runtime@0.12.4
  - @opengeni/core@0.9.5
  - @opengeni/documents@0.2.25
  - @opengeni/events@0.3.16
  - @opengeni/github@0.3.7
  - @opengeni/storage@0.2.19

## 0.8.4

### Patch Changes

- 2174006: Bound Modal display startup ownership, parse terminal state only from trusted provider metadata, poll yielded processes to completion, and prevent detached desktop processes from retaining startup locks.
- Updated dependencies [2174006]
- Updated dependencies [4e16410]
  - @opengeni/runtime@0.12.3
  - @opengeni/core@0.9.4

## 0.8.3

### Patch Changes

- Updated dependencies [495c62c]
  - @opengeni/db@0.10.3
  - @opengeni/core@0.9.3
  - @opengeni/documents@0.2.24
  - @opengeni/events@0.3.15

## 0.8.2

### Patch Changes

- ff23da5: Keep oversized event previews bounded while optionally linking them to integrity-addressed workspace-file evidence, and expose access-controlled metadata plus capped provider-native range retrieval through the API and SDK.
- Updated dependencies [ff23da5]
  - @opengeni/contracts@0.17.1
  - @opengeni/db@0.10.2
  - @opengeni/events@0.3.14
  - @opengeni/storage@0.2.18
  - @opengeni/config@0.6.5
  - @opengeni/core@0.9.2
  - @opengeni/documents@0.2.23
  - @opengeni/github@0.3.6
  - @opengeni/runtime@0.12.2

## 0.8.1

### Patch Changes

- Updated dependencies [eed3438]
  - @opengeni/db@0.10.1
  - @opengeni/core@0.9.1
  - @opengeni/documents@0.2.22
  - @opengeni/events@0.3.13

## 0.8.0

### Minor Changes

- d1dee7a: Let embedding hosts read and update an existing session MCP server's approval
  policy through the public API, SDK, and React session hook. Each claimed
  attempt freezes its policy under the session lock, so updates affect the next
  attempt without reinterpreting work already running; model MCP and
  Toolspace/Code Mode consume the same exact snapshot. Toolspace tokens and
  side-effect receipts bind every proxied call to the exact active attempt, so
  Pause, Steer, recovery, and late outputs preserve one authoritative owner.

### Patch Changes

- Updated dependencies [d1dee7a]
  - @opengeni/contracts@0.17.0
  - @opengeni/config@0.6.4
  - @opengeni/core@0.9.0
  - @opengeni/db@0.10.0
  - @opengeni/documents@0.2.21
  - @opengeni/events@0.3.12
  - @opengeni/github@0.3.5
  - @opengeni/runtime@0.12.1
  - @opengeni/storage@0.2.17

## 0.7.4

### Patch Changes

- Updated dependencies [b9cec61]
- Updated dependencies [c978676]
  - @opengeni/contracts@0.16.0
  - @opengeni/runtime@0.12.0
  - @opengeni/config@0.6.3
  - @opengeni/core@0.8.1
  - @opengeni/db@0.9.4
  - @opengeni/documents@0.2.20
  - @opengeni/events@0.3.11
  - @opengeni/github@0.3.4
  - @opengeni/storage@0.2.16

## 0.7.3

### Patch Changes

- Updated dependencies [9f84cc9]
  - @opengeni/contracts@0.15.0
  - @opengeni/core@0.8.0
  - @opengeni/db@0.9.3
  - @opengeni/runtime@0.11.0
  - @opengeni/config@0.6.2
  - @opengeni/documents@0.2.19
  - @opengeni/events@0.3.10
  - @opengeni/github@0.3.3
  - @opengeni/storage@0.2.15

## 0.7.2

### Patch Changes

- Updated dependencies [136227e]
- Updated dependencies [3aee519]
  - @opengeni/contracts@0.14.0
  - @opengeni/core@0.7.0
  - @opengeni/runtime@0.10.0
  - @opengeni/config@0.6.1
  - @opengeni/db@0.9.2
  - @opengeni/documents@0.2.18
  - @opengeni/events@0.3.9
  - @opengeni/github@0.3.2
  - @opengeni/storage@0.2.14

## 0.7.1

### Patch Changes

- 1f0ed18: Restore immutable concurrent-index migration history, stage populated-table migrations safely, and reject goal-bearing child sessions whose resulting first-party authority lacks `goals:manage`.
- Updated dependencies [1f0ed18]
- Updated dependencies [00e1cdc]
  - @opengeni/core@0.6.1
  - @opengeni/db@0.9.1
  - @opengeni/documents@0.2.17
  - @opengeni/events@0.3.8

## 0.7.0

### Minor Changes

- 1f9305b: Add a host-owned session authorization port for embedded deployments. The port
  receives server-resolved root lineage and live agent-attempt authority, scopes
  session listing inside database queries, distinguishes exact from whole-tree
  projection access, gates HTTP/core/first-party MCP/Toolspace surfaces, and
  periodically reauthorizes idle SSE streams while standalone deployments retain
  their existing behavior when the port is unset.
- a11a7fc: Support mixed GitHub, GitLab, and Azure DevOps repositories—including multiple
  accounts or installations for one provider—in a single session through bounded,
  host-opaque credential bindings and optional read/write access intent.

  Validate binding/provider/host echoes before token injection, isolate tokens in
  hashed binding files, select Git credentials by remote path, fail provider CLIs
  closed on ambiguous bindings, and renew each binding independently while keeping
  legacy one-binding-per-provider request and file aliases compatible.

- dda6398: Add durable structured human-input tool calls with exact-turn ownership,
  answer/skip/expiry/cancellation outcomes, restart-safe Temporal resumption,
  authorized API and SDK methods, and headless plus styled React embed surfaces.
- e8ca4f6: Let trusted embedding hosts sign a service-only causal initiator separately
  from the delegated subject that authorizes a create, Send, or Steer command.
  Freeze that service and its non-secret provenance onto the new session/turn,
  while rejecting human impersonation, exact agent-attempt replacement, reserved
  lineage fields, the legacy migration sentinel, and oversized provenance.
  Service-provenance HTTP tokens use a prefix-bound `ogd2_` envelope so older
  rolling-deploy verifiers fail closed instead of silently stripping attribution.
- 736f4fe: Persist and expose one immutable subject-or-service initiator for every accepted turn, including creator-safe idempotent repair, queue-edit preservation, exact live-attempt fencing for agent-created sessions, signed agent inheritance, causally dominant Agent Steer attribution, explicit service producers, rolling legacy backfill, and database-enforced immutability.
  Bounded agent provenance now retains its first causal hop together with the
  newest hops, so deep child chains do not discard their root authority when the
  middle of the audit path is truncated.

### Patch Changes

- 1fcd83d: Make repository mount paths provider-neutral and collision-free. Omitted paths
  now resolve to a canonical host-aware default that distinguishes GitHub,
  GitLab, Azure DevOps, and custom hosts, while one shared portable-path validator
  rejects traversal and case-folded collisions before sandbox execution.

  Hosts upgrading sessions persisted without `mountPath` should expect those
  repositories to materialize at the new host-aware location. To preserve an
  existing warm workspace location, stamp the session's former effective
  `repos/<owner>/<repo>` path explicitly before upgrading. Previously accepted
  explicit paths that are non-portable or collide after Unicode normalization and
  case folding now fail validation and must be renamed.

- 4401ce7: Add a scope-checked host MCP credential resolver to the public embedding port and use it consistently for model-visible MCP tools and Toolspace/Code Mode while preserving the standalone connection broker as the default. Requests carry both the immediate session and its workspace-scoped lineage root so embedded hosts can authorize child sessions through one durable root binding. Provider-neutral bindings now carry a provider family, provider host, opaque host binding id, and exact selected-repository set; successful credentials must echo the complete binding before headers are accepted. Incompatible endpoint authentication and unenforceable resource containment surface as explicit unavailable states instead of starting a duplicate OpenGeni provider connection.
- c389adc: Add a provider-neutral host run-credential port with frozen turn/session lineage,
  off-manifest environment and file generations, proactive renewal, attempt-safe
  cleanup with bounded generation retention, output redaction hints, and structured
  reconnect UI support. Hosts can explicitly opt a frozen target out, and the
  POSIX materializer supports both Linux `flock` and a portable directory-lock
  fallback with cross-platform base64 decoding.
- 8c66185: Let agent-created child sessions inherit omitted repository, MCP tool, and
  per-session MCP server context from their trusted immediate parent. Explicit
  arrays remain authoritative, mixed Git providers and multiple bindings are
  preserved, and credential headers are copied only as encrypted ciphertext.
- 3ce795b: Route Toolspace token seeding, renewal, agent commands, and Channel-A terminal
  commands through deterministic per-session files when several sessions share a
  sandbox group. Preserve the box manifest's stable legacy pointer for warm-box
  compatibility, remove any legacy bearer during seeding, and prevent the
  group-global ttyd process from inheriting session-bound Toolspace authority.
- d249403: Allow embedding hosts to preallocate a session UUID before OpenGeni admits the
  initial turn. Session creation preserves idempotent replays of the same UUID and
  returns a conflict for UUID reuse or an idempotency replay that changes identity.
  The additive create response also returns `initialTurnId`, so an embedding host
  can correlate a preallocated host run without misusing the nullable
  `activeTurnId` execution pointer.
- 0c4796d: Bound opt-in `sessions_list` latest-message previews by a deterministic aggregate UTF-8 budget.
  Rows that exceed the budget remain discoverable with explicit omission metadata and a
  `session_events` drill-down route, while the existing response envelope and pagination cap remain
  independent.
- 5529945: Support Temporal Cloud and secured external Temporal endpoints across every API
  and worker connection. API-key authentication enables TLS automatically, while
  optional server-auth TLS, SNI override, custom root CA, and paired mTLS
  certificate settings share one validated connection policy.
- Updated dependencies [3a2258b]
- Updated dependencies [1fcd83d]
- Updated dependencies [32011f1]
- Updated dependencies [3983021]
- Updated dependencies [4401ce7]
- Updated dependencies [c389adc]
- Updated dependencies [1f9305b]
- Updated dependencies [8c66185]
- Updated dependencies [3ce795b]
- Updated dependencies [334b63f]
- Updated dependencies [d249403]
- Updated dependencies [a11a7fc]
- Updated dependencies [94f2580]
- Updated dependencies [b9d6e58]
- Updated dependencies [44ff327]
- Updated dependencies [dda6398]
- Updated dependencies [5529945]
- Updated dependencies [e8ca4f6]
- Updated dependencies [736f4fe]
  - @opengeni/core@0.6.0
  - @opengeni/contracts@0.13.0
  - @opengeni/runtime@0.9.0
  - @opengeni/config@0.6.0
  - @opengeni/db@0.9.0
  - @opengeni/documents@0.2.16
  - @opengeni/events@0.3.7
  - @opengeni/github@0.3.1
  - @opengeni/storage@0.2.13

## 0.6.0

### Minor Changes

- dbb6232: Support linking an existing GitHub App installation to multiple OpenGeni workspaces with independent repository allowlists.

  - Discover installations through GitHub App user OAuth, require repository-level administrator permission, and configure the OAuth callback in generated App manifests.
  - Persist workspace-scoped installation bindings and repository selections while retaining legacy `all` bindings for compatibility.
  - Enforce the current binding during repository listing, session admission, MCP token minting, and GitHub-authenticated worker turn startup.
  - Add SDK and web controls to link, rescope, and unlink a workspace without uninstalling the GitHub App or affecting another workspace.

### Patch Changes

- Bound model-facing tool output, complete input accounting, compact session discovery,
  event and realtime projections, authorized evidence retrieval, and compaction failure
  convergence with explicit truncation and loss metadata throughout the output lifecycle.
  Session event `latest` lookups are now class-exclusive across REST, MCP, and SDK clients.
  Updated-order session discovery now uses a transactional workspace activity-revision fence,
  and the workspace-control bounds migration rewrites only historical cap violations.
- Updated dependencies [77d65f9]
- Updated dependencies
- Updated dependencies [dbb6232]
- Updated dependencies [3e65c23]
  - @opengeni/db@0.8.0
  - @opengeni/core@0.5.0
  - @opengeni/codex@0.2.5
  - @opengeni/config@0.5.3
  - @opengeni/contracts@0.12.0
  - @opengeni/events@0.3.6
  - @opengeni/runtime@0.8.2
  - @opengeni/github@0.3.0
  - @opengeni/documents@0.2.15
  - @opengeni/storage@0.2.12

## 0.5.9

### Patch Changes

- Updated dependencies [28290a0]
- Updated dependencies [9a7dec2]
  - @opengeni/db@0.7.5
  - @opengeni/runtime@0.8.1
  - @opengeni/core@0.4.12
  - @opengeni/documents@0.2.14
  - @opengeni/events@0.3.5

## 0.5.8

### Patch Changes

- 14ce2e3: Bound model-facing textual tool output with Codex-compatible, replay-idempotent semantics, account
  for complete current model input, make compaction failure/progress transitions
  durable and convergent, and replace recursive session discovery with a compact
  paginated projection.
- Updated dependencies [14ce2e3]
- Updated dependencies [053c5df]
- Updated dependencies [ec0697a]
  - @opengeni/codex@0.2.4
  - @opengeni/config@0.5.2
  - @opengeni/db@0.7.4
  - @opengeni/runtime@0.8.0
  - @opengeni/contracts@0.11.0
  - @opengeni/core@0.4.11
  - @opengeni/documents@0.2.13
  - @opengeni/github@0.2.11
  - @opengeni/storage@0.2.11
  - @opengeni/events@0.3.4

## 0.5.7

### Patch Changes

- Updated dependencies [b9dbb63]
  - @opengeni/db@0.7.3
  - @opengeni/core@0.4.10
  - @opengeni/documents@0.2.12
  - @opengeni/events@0.3.3

## 0.5.6

### Patch Changes

- Updated dependencies [6882ff2]
  - @opengeni/codex@0.2.3
  - @opengeni/config@0.5.1
  - @opengeni/core@0.4.9
  - @opengeni/db@0.7.2
  - @opengeni/runtime@0.7.1
  - @opengeni/documents@0.2.11
  - @opengeni/github@0.2.10
  - @opengeni/storage@0.2.10
  - @opengeni/events@0.3.2

## 0.5.5

### Patch Changes

- Updated dependencies [ea52b39]
  - @opengeni/db@0.7.1
  - @opengeni/core@0.4.8
  - @opengeni/documents@0.2.10
  - @opengeni/events@0.3.1

## 0.5.4

### Patch Changes

- 0805620: Make active-sandbox pointer swaps establishment-safe. A swap or create-time seed to a target no turn can establish (a non-group Modal sibling, or an unknown backend kind) is now rejected before the epoch-fenced pointer commit with a typed rejection `code`, leaving the pointer and epoch untouched. At turn start a persisted pointer whose target is structurally unestablishable (a deleted sandbox row, a Modal sibling, or an enrollment-less selfhosted row) is reset to the session home under the epoch fence and announced with a new `session.route.reconciled` event, honoring a concurrent higher-epoch swap rather than clobbering it. A null pointer resolves to the session home backend, and the routing proxy's per-op cache is keyed on the full `(activeEpoch, activeSandboxId)` tuple so a clear-to-null re-lands the next op on home rather than a stale swapped-to session. Adds the optional `SwapActiveSandboxResponse.code` discriminant and the `session.route.reconciled` session event type to the public contracts and SDK wire types.
- faf1487: Add workspace-local, holder-fenced Codex subscription leases with deterministic
  fairness across worker replicas, explicit allocator eligibility, and
  failure-classified same-turn failover. All-exhausted active goals now persist one
  generation- and policy-fenced capacity waiter, wake from authoritative reset
  timers or revisioned capacity mutations, survive Temporal restart and
  continue-as-new, and enqueue at most one normal continuation without synthetic
  user messages, full-turn replay, provider/model rewriting, or automatic
  entitlement redemption.

  Expose a generic accepted-turn policy-scope and per-scope unavailable-diagnostic
  seam for future named pools while resolving exact live/frozen same-turn reuse
  before membership filtering. Preserve manual versus policy pin semantics and
  session-sharded cache affinity without moving an in-flight lease or the legacy
  workspace pointer for policy homes.

- b804fd4: Add provider-neutral git credential contracts and runtime sandbox token-file seeding for GitHub, GitLab, and Azure DevOps. Sandboxes now provision `gh`, `glab`, and `az` wrappers that read current token files at invocation time without storing token values in manifests.
- e4d3569: Add per-member workspace session pins with stable pinned-first listing, subject-scoped FORCE-RLS persistence, snapshot-backed activity pagination, optimistic OCC-safe pin/unpin updates, and accessible responsive web controls.
- 5942493: Repair missing file-upload usage records on idempotent finalize retries, reclaim abandoned direct-upload objects through a fenced Temporal cleanup schedule, and preserve accessible provider-backed image previews across reloads.
- a5f58f9: Make "stop" mean stop, and stop the child-completion flood from outrunning it.

  - **Stop drains the queue.** A non-steer interrupt now cancels the active turn AND all queued turns, emitting one `turn.queue_drained` summary event. Steer still promotes exactly one steered message.
  - **A user-paused goal is sacred.** A machine child-completion turn can no longer re-activate a goal the user paused (`goal_set` is refused for such callers), and the wake text drops the "resume it now" nudge when the manager's own goal is user-paused. The caller is classified by its own signed turn identity (a new `turnId` claim on the first-party MCP token), not the session's live active pointer — so the guard cannot be raced into refusing a legitimate human `goal_set`.
  - **Child-completion notifications coalesce.** N spawned workers reaching terminal states now fold into ONE queued digest turn (one model run) instead of N turns, so the flood can no longer outrun a human's stop button. Each worker still gets its own result card.
  - **Human messages preempt machine notifications.** A person's message jumps ahead of any queued child-completion notification turns (behind the running turn and earlier human turns) — it never waits behind a flood of "worker FAILED" notices.
  - **Child-completion suppression opt-in.** A new first-party `set_child_notifications_mode` tool lets a manager switch spawned-worker completions to `passive`: they appear as timeline cards only and never queue a turn or a model run. `digest` remains the default.
  - **Honest steering copy.** The composer no longer claims steer "injects this message now"; it cancels the current step and runs the message next while the goal continues, and the stop button says it clears queued messages and pauses the goal.

- Updated dependencies [332ac15]
- Updated dependencies [ad4502a]
- Updated dependencies [ec508d4]
- Updated dependencies [58c78c6]
- Updated dependencies [477b2bb]
- Updated dependencies [477b2bb]
- Updated dependencies [04d7595]
- Updated dependencies [0805620]
- Updated dependencies [1132866]
- Updated dependencies [faf1487]
- Updated dependencies [13d0889]
- Updated dependencies [832f84c]
- Updated dependencies [b125213]
- Updated dependencies [b804fd4]
- Updated dependencies [37ade2c]
- Updated dependencies [4a25bfc]
- Updated dependencies [4a25bfc]
- Updated dependencies [3148404]
- Updated dependencies [a0cb58f]
- Updated dependencies [3584f26]
- Updated dependencies [e4d3569]
- Updated dependencies [63f9113]
- Updated dependencies [f4a25d9]
- Updated dependencies [810542f]
- Updated dependencies [5942493]
- Updated dependencies [726cf2c]
- Updated dependencies [0f10413]
- Updated dependencies [3148404]
- Updated dependencies [1d57c33]
- Updated dependencies [a5f58f9]
- Updated dependencies [8fef500]
- Updated dependencies [27a114c]
- Updated dependencies [9d4283d]
  - @opengeni/core@0.4.7
  - @opengeni/db@0.7.0
  - @opengeni/config@0.5.0
  - @opengeni/runtime@0.7.0
  - @opengeni/codex@0.2.2
  - @opengeni/contracts@0.10.0
  - @opengeni/documents@0.2.9
  - @opengeni/events@0.3.0
  - @opengeni/github@0.2.9
  - @opengeni/storage@0.2.9
  - @opengeni/agent-proto@0.3.0

## 0.5.3

### Patch Changes

- ac924ca: Fix Modal private-registry sandbox image handling for embedded deployments and republish the observability API surface.

  Modal registry Secrets are resolved through the authenticated OpenGeni Modal client, and Modal private-registry images are now warmed at turn time for pack-scoped sandbox images, not only at worker boot for the deployment-global image ref.

  `@opengeni/observability` is minor-bumped so the already-source-shipped `setGauge`, `incrementCounter`, `observeHistogram`, and `debug` methods are available to external consumers. The published direct dependents are patch-bumped so their 0.x caret ranges resolve to the new observability minor in a coherent install.

- Updated dependencies [ac924ca]
  - @opengeni/observability@0.3.0
  - @opengeni/runtime@0.6.1
  - @opengeni/core@0.4.6

## 0.5.2

### Patch Changes

- Updated dependencies [1e7a243]
  - @opengeni/config@0.4.0
  - @opengeni/runtime@0.6.0
  - @opengeni/core@0.4.5
  - @opengeni/db@0.6.1
  - @opengeni/documents@0.2.8
  - @opengeni/github@0.2.8
  - @opengeni/storage@0.2.8
  - @opengeni/events@0.2.8

## 0.5.1

### Patch Changes

- b34b912: Toolspace: selfhosted parity + generic programmatic-calling agent instructions.

  Connected-machine (selfhosted) turns now receive the toolspace token like every other backend. The git-token skip does not transfer: the platform GitHub token is inert on a user machine, but the toolspace token is the machine's only path to programmatic tool calling. It is safe to deliver because it grants no more than the machine owner's own authority — `toolspace:call` only, bound to its own session, turn TTL, budgeted, approval-tools excluded. Delivery mirrors the docker path: the token is seeded to `$OPENGENI_TOOLSPACE_TOKEN_FILE` over the machine's exec channel, off-manifest, targeting the public sandbox-routable API URL; the platform setup hooks (repository clone, az login) still never run against the user's machine.

  When a toolspace token is minted for a turn (feature enabled, any backend), the agent's composed instructions carry a short, generic substrate note: every MCP tool is also callable programmatically from the sandbox via `ogtool` (or MCP JSON-RPC to `$OPENGENI_TOOLSPACE_URL` with the bearer from `$OPENGENI_TOOLSPACE_TOKEN_FILE`), prefer programmatic calls for loops/polling/bulk filtering because those results do not consume model context, and approval-required tools must still be invoked normally. The note composes after the workspace persona + CORE but before the per-session instructions. The `@opengeni/core` and `@opengeni/api-router` bumps are the dependent-closure patch for the runtime minor.

- Updated dependencies [b34b912]
  - @opengeni/runtime@0.5.0
  - @opengeni/core@0.4.4

## 0.5.0

### Minor Changes

- 602db89: Add Toolspace programmatic tool access for sandboxes.

  The new `toolspace:call` permission is an explicit, session-bound delegated grant for sandbox code. When `OPENGENI_TOOLSPACE_ENABLED=true`, worker turns mint a narrow `ogd_` token to a sandbox token file and expose `OPENGENI_TOOLSPACE_URL`; the first-party MCP route uses that token to compose the session's safe first-party, capability-backed, and per-session MCP tools, with approval-required tools denied as MCP `isError` results.

### Patch Changes

- Updated dependencies [602db89]
  - @opengeni/contracts@0.9.0
  - @opengeni/config@0.3.0
  - @opengeni/db@0.6.0
  - @opengeni/runtime@0.4.0
  - @opengeni/core@0.4.3
  - @opengeni/documents@0.2.7
  - @opengeni/events@0.2.7
  - @opengeni/github@0.2.7
  - @opengeni/storage@0.2.7

## 0.4.2

### Patch Changes

- Updated dependencies [7bfe593]
- Updated dependencies [550b055]
- Updated dependencies [db468cc]
  - @opengeni/contracts@0.8.0
  - @opengeni/db@0.5.0
  - @opengeni/events@0.2.6
  - @opengeni/config@0.2.6
  - @opengeni/core@0.4.2
  - @opengeni/documents@0.2.6
  - @opengeni/github@0.2.6
  - @opengeni/runtime@0.3.2
  - @opengeni/storage@0.2.6

## 0.4.1

### Patch Changes

- Updated dependencies [5ca067f]
  - @opengeni/contracts@0.7.0
  - @opengeni/config@0.2.5
  - @opengeni/core@0.4.1
  - @opengeni/db@0.4.1
  - @opengeni/documents@0.2.5
  - @opengeni/events@0.2.5
  - @opengeni/github@0.2.5
  - @opengeni/runtime@0.3.1
  - @opengeni/storage@0.2.5

## 0.4.0

### Minor Changes

- e513236: Add an optional per-session `instructions` field to `CreateSessionRequest`: a first-class, system-level agent persona lever composed AFTER the per-workspace `agentInstructions` (session-specific last, non-bypassable CORE preserved). It is org-visible session metadata (returned on the session record) but is never emitted as a timeline event, so hosts can deliver per-agent-type prompts without leaking prompt content into the user-visible timeline or weakening instruction authority. Absent ⇒ byte-identical to today's composition.

### Patch Changes

- Updated dependencies [dbe3a19]
- Updated dependencies [3c223ca]
- Updated dependencies [e513236]
  - @opengeni/config@0.2.4
  - @opengeni/runtime@0.3.0
  - @opengeni/contracts@0.6.0
  - @opengeni/db@0.4.0
  - @opengeni/core@0.4.0
  - @opengeni/documents@0.2.4
  - @opengeni/github@0.2.4
  - @opengeni/storage@0.2.4
  - @opengeni/events@0.2.4

## 0.3.0

### Minor Changes

- 15deca0: Add per-session third-party MCP servers with write-only encrypted headers, metadata-only responses/events, `mcp_servers:attach` permission gating, and per-message credential rotation.

### Patch Changes

- Updated dependencies [15deca0]
  - @opengeni/contracts@0.5.0
  - @opengeni/db@0.3.0
  - @opengeni/core@0.3.0
  - @opengeni/config@0.2.3
  - @opengeni/documents@0.2.3
  - @opengeni/events@0.2.3
  - @opengeni/github@0.2.3
  - @opengeni/runtime@0.2.3
  - @opengeni/storage@0.2.3

## 0.2.2

### Patch Changes

- 5962dd0: Republish the closure so published manifests reference `@opengeni/contracts@^0.4.0`. The previous `^0.3.0` ranges exclude 0.4.0 under 0.x caret semantics, causing consumers to nest a stale contracts copy that lacks the current export surface.
- Updated dependencies [5962dd0]
  - @opengeni/agent-proto@0.2.1
  - @opengeni/codex@0.2.1
  - @opengeni/config@0.2.2
  - @opengeni/core@0.2.2
  - @opengeni/db@0.2.2
  - @opengeni/documents@0.2.2
  - @opengeni/events@0.2.2
  - @opengeni/github@0.2.2
  - @opengeni/observability@0.2.1
  - @opengeni/runtime@0.2.2
  - @opengeni/storage@0.2.2

## 0.2.1

### Patch Changes

- Updated dependencies [548e307]
  - @opengeni/contracts@0.4.0
  - @opengeni/config@0.2.1
  - @opengeni/core@0.2.1
  - @opengeni/db@0.2.1
  - @opengeni/documents@0.2.1
  - @opengeni/events@0.2.1
  - @opengeni/github@0.2.1
  - @opengeni/runtime@0.2.1
  - @opengeni/storage@0.2.1

## 0.2.0

### Minor Changes

- 2170732: Publish the full Stage C `@opengeni/*` runtime closure to npm so external hosts can consume OpenGeni from published packages instead of vendored workspace tarballs.

  The release pipeline now builds every publishable package, rewrites every published `workspace:*` dependency to a concrete semver range, rewrites source entry points to dist entry points for every publishable package, and leaves only leaf-only non-runtime packages ignored.

### Patch Changes

- Updated dependencies [2170732]
  - @opengeni/agent-proto@0.2.0
  - @opengeni/codex@0.2.0
  - @opengeni/config@0.2.0
  - @opengeni/core@0.2.0
  - @opengeni/db@0.2.0
  - @opengeni/documents@0.2.0
  - @opengeni/events@0.2.0
  - @opengeni/github@0.2.0
  - @opengeni/observability@0.2.0
  - @opengeni/runtime@0.2.0
  - @opengeni/storage@0.2.0
