# Agent instructions and organization agents

How a chat bound to an agent gets its instructions, and what an organization agent chat fixes. Part of the [run lifecycle](../run-lifecycle.md).

## Agent instructions

The system prompt these layers build is fixed for the session's prompt epoch
([prompt epochs](../prompt-epochs.md)): later requests of the same live history
and model send the stored bytes. The session's own instructions
(`sessions.instructions`) follow the same channel pattern as agent edits: a
change since the epoch's system prompt is written once as an
`<opengeni_session_instructions>` developer item before the turn's first
input (`opengeniSessionInstructionsHistoryId` in the turn's metadata freezes
it for retries), and compaction drops these items so the next epoch's system
prompt carries the current text. The item is a line diff against the epoch's
instructions, or the full text when that is not larger. Skills whose content
version changed since the model was last told are named the same way in an
`<opengeni_skill_updates>` item (`opengeniSkillUpdatesHistoryId`). Every turn
kind, scheduled turns included, takes this path.

A chat started for an agent ([`agents.md`](../agents.md)) may be bound to one of its
revisions: `sessions.agent_prompt_revision` names the `agent_revisions` row
whose Instructions are in the chat's system prompt. NULL is every other chat,
including chats whose agent text is already in `sessions.instructions`; they
get no agent layer and no agent history items, and their prompt bytes are
unchanged.

- **Layer.** The worker reads the bound revision once per attempt, in the
  session's workspace. The turn's first attempt records it in the turn's
  metadata (`opengeniAgentPromptRevision`) and later attempts reuse it, so
  every attempt of a turn builds the same system prompt even after an
  earlier attempt's compaction folded a newer revision. The agent and its
  revisions are read as the system, not as the turn's person: binding the
  chat to the agent is the authorization. An Only me agent's layer applies
  only while the chat is its owner's Only me chat; otherwise the chat runs as
  a plain chat. It is composed as the `agent_instructions` layer under a short
  preamble: they take precedence over default behavior and grant no
  additional authority. With an agent configuration it follows the Codemode
  and code-search directives and precedes Git bindings, Skills, governance,
  memory and session instructions.
  The legacy composer places it after those directives, or right after the
  persona when governance is rendered in the prompt. The layer ends the
  stable system-prompt prefix when only the shared persona and directives
  precede it, so with the deployment persona every chat of one agent shares a
  cached prefix.
- **Edits.** Before building the agent, the worker compares the agent's
  current revision with what the model already reads: the newest
  `<opengeni_agent_instructions>` developer item, or without one the system
  prompt. A different text is written once as a developer item before the
  turn's first input, and the turn's metadata
  (`opengeniAgentInstructionsHistoryId`) freezes it, so retries replay the
  same bytes and a turn that saw no item keeps seeing none. Unchanged
  Instructions (an older First message counts as part of them; see
  [agents](../agents.md#one-text)), or a revision that changed only other
  fields, write nothing, and neither does an agent whose current
  revision row cannot be read.
- **Compaction.** Agent items are never retained. The newest revision the
  summarized history showed (developer items only) is folded into
  `sessions.agent_prompt_revision` in the compaction's own fenced
  transaction, only forward and only to a revision of the chat's own agent.
  A turn that continues after compaction re-adds the newest item when its
  system prompt shows a different revision. Standalone compaction requests
  use the same layer as the turn.
- **Deleted agent or missing revision.** The chat continues as a plain chat
  without the layer. If the agent row is gone and an earlier edit item
  exists, one item withdraws it. The turn never fails for this.
- **Claim gate (migration 1276).** A BEFORE INSERT trigger on
  `session_turn_attempts` refuses, with SQLSTATE 55000, an attempt for a chat
  with a non-NULL `agent_prompt_revision` unless the claim set
  `opengeni.agent_instructions_protocol_v1 = '1'`. The worker sets it
  transaction-locally around its own attempt registration only, like the
  filesystem discontinuity protocol. A worker build without this code
  therefore never runs an agent chat without its instructions. Its refused
  claim is not a failed chat: like other rejected claims
  ([settlement](settlement-and-goals.md)), the accepted
  work is parked in `sessions.admission_block` with `requires_action` and
  `retryPolicy = explicit_recheck`, keeping queued turns and history, and a
  Resume or a new Send/Steer claims it again on a current worker. It is not
  retried automatically. Nothing sets `agent_prompt_revision` before this
  worker is deployed, so rolling deploys meet the gate only if an old worker
  is still serving when the first agent chat is created.

## Organization agents

A chat that runs an organization (Console) agent ([`agents.md`](../agents.md))
records the version in `sessions.agent_version`, the version whose
Instructions are in its system prompt in `sessions.agent_prompt_version`, and
what its create changed in `sessions.agent_overrides`. `agent_prompt_revision`
stays NULL. Every other chat has NULL in all three and takes none of the steps
below.

- **Create.** Only a create whose `agent` names an organization agent (a key or
  id string, or an object with `ref`) runs the organization path; it becomes
  an ordinary create body (tool servers as session MCP servers with id = tool
  server key and no credentials; model and built-ins where the request is
  silent), so the rest of the create path is the same code.
- **Who may change what.** Saving an inline `config`, widening the agent's
  tool servers (tools it left off, less "Ask first") and replacing one of them
  through `mcpServers` need organization-level `agents:manage`
  (`authorizationHoldsOrganizationPermission`: an organization key in scope,
  or the owner or an admin); other callers may only narrow. Servers added
  under a new id pass the ordinary `mcp_servers:attach` check.
- **Worker chats.** A chat started by an organization agent chat inherits
  `agent_id`, `agent_version` and `agent_overrides`, and `agent_prompt_version`
  only when the version's `workers.shareInstructions` is on (NULL means no
  agent layer). Tools, approvals and per-chat logins come with the parent's MCP
  server snapshot as for every child chat.
- **Forks.** A fork copies `agent_id`, `agent_version`, `agent_prompt_version`
  and `agent_overrides` with the rest of the source row, and the agent's tool
  servers with its MCP servers, so it runs the same version with the same
  changes (`packages/db/test/session-fork-agent-parity-postgres.test.ts`).
- **Pinning.** The worker reads `agent_version` once per turn: the first
  attempt records it in the turn's metadata (`opengeniOrgAgentVersion`) and
  retries reuse it, with the prompt version in `opengeniAgentPromptRevision`.
  The layer is the same `agent_instructions` layer as a workspace agent's,
  read from the immutable version, so an archived agent keeps its text.
- **Logins.** For each MCP server whose id is one of the pinned version's tool
  server keys (and whose URL is the tool server's), a `per_user` server uses
  the workspace credential provider, then the stored login
  (`end_user_tool_credentials`) of the end user who started the turn (a turn
  another person started uses no stored login; only a turn no person started,
  such as an API key's or a schedule's, uses the chat's end user), then the
  chat's own headers, and never the shared key. An OAuth login expiring within
  five minutes is refreshed under a lease (`refresh_lease_until`, taken in a
  short transaction); the token request runs with no transaction open and the
  result is written only if the row is still the leased version. A failed
  refresh sets `refresh_failed_at`.
  `shared_key` servers use the organization's shared headers, `none` servers
  nothing. A server left without a login is dropped for the turn, named in the
  turn's unavailable-connector notice, and recorded as
  `session.tool_server.unavailable` (`missing_credentials` or
  `credentials_expired`).
- **Moves.** A publish with "move running chats" starts
  `orgAgentPublishMoveWorkflow` on the control queue. It reads chats in
  batches of 500 per workspace (the organization's managed workspaces except
  its Console test workspace, and the agent's access rows) and moves each in
  its own transaction under the session event lock: the agent's servers are
  materialized again for the new version, servers the chat added or replaced
  stay, the chat's recorded tool server changes are applied again (a change
  that only narrowed the old version is narrowed to the new one: its tools stay
  within the new version's and the new version's "Ask first" tools stay asked), per-chat
  headers stay while the URL is unchanged, the tool policy version is bumped
  (`session.tool_policy.updated`), `agent_version` is set and the overrides are
  compared again with the new version. `agent_prompt_version` is not changed:
  the next turn delivers the newer Instructions as a history item (as for an
  edited workspace agent) and compaction folds the version it showed into
  `agent_prompt_version`, never past `agent_version`. A chat with a running
  turn or waiting on a person is deferred; the workflow scans again with
  backoff (30 seconds doubling to 10 minutes) for up to six hours, then counts
  what is left as failed. A newer publish ends the move. Model, built-ins and
  other scalar settings are not moved.
- **Claim gate (migration 1505).** A BEFORE INSERT trigger on
  `session_turn_attempts` refuses, with SQLSTATE 55000, an attempt for a chat
  with a non-NULL `agent_version` unless the claim set
  `opengeni.org_agent_protocol_v1 = '1'`, which this worker sets around its
  own attempt registration. An older worker's refused claim parks the work as
  described for the agent-instructions gate above.
