# Secrets: vaults, references and delivery

Secrets replace Variable Sets. People and agents keep passwords, API keys,
one-time-code seeds, passkeys, notes and files in **vaults**, and agents use
them through `{{secret:…}}` **references**. A reference is resolved only at the
moment a tool executes. The plaintext never enters the model context, events,
journals, approvals, logs or stored tool arguments.

This page owns the model. Other docs link here instead of restating it.

## Model

A **vault** holds a flat list of **items**. An item holds named **fields**, and
each hosted field keeps encrypted **versions**.

| Concept | Values |
|---|---|
| Vault owner kind | `user` (shown as **Only me**), `workspace`, `organization`, `task` |
| Vault source | `opengeni` (hosted), `onepassword`, `host` (in-process embedder), `external` (remote embedder), `protonpass`, `keeper`, `bitwarden`, and the read-only cloud secret stores `awssecretsmanager`, `azurekeyvault`, `gcpsecretmanager` ([details](external-vaults.md#cloud-secret-stores)) |
| Vault mode | `read_write`, `read_only` (hosted vaults are always read-write) |
| Item type | `login`, `api_key`, `note`, `card`, `identity`, `ssh_key`, `file`, `passkey` |
| Item category | optional lower-case token such as `database` or `bank_account` ([details](external-vaults.md#item-types)) |
| Field kind | `text`, `concealed`, `totp`, `file` |

- **Only me** vaults belong to one organization member. No admin can list or
  read another person's Only me vault. Their owner sets where each one is
  usable with "Available in": every workspace of the organization they can
  access, or a list of them. Their Personal workspace (the vault's home)
  always has it. A new Only me vault starts in the workspace it was created or
  linked from (only Personal when added from there) unless the request sets
  `availability`; `allowedWorkspaceIds: null` means every workspace. The
  default **Private** vault is always available everywhere. Vaults created
  before this setting existed stay available everywhere until narrowed.
- **Workspace** vaults are usable by members of that workspace.
- **Organization** vaults are managed by the organization's owner or an admin
  (or a credential holding `account:admin`); their reach is set
  by "Available in": every shared workspace (`allowedWorkspaceIds: null`) or a
  list of them, and separately whether members' Personal workspaces have it
  (`allowPersonalWorkspaces`). The switch alone decides Personal workspaces,
  whichever workspace choice is made (migration 1171; before it, a vault with
  a list never reached a Personal workspace, so 1171 turned the switch off on
  those vaults to keep their reach).
- **Task** vaults hold secrets created during one task. There is one per root
  session, and it is deleted with that session.
- Default hosted vaults are created on first use: **Private** (Only me),
  **Shared** (workspace) and **Task**.
- Every hosted value is encrypted with the deployment's environment encryption key,
  including plain text fields. Ten versions are kept per field; older versions
  can be restored. Changing a field's kind needs a new value and starts its
  history over (hiding a text field as concealed keeps it). Deleting an item
  archives it; archived items can be restored and still count toward the
  2,000-item vault limit until they are deleted permanently. The one
  exception is an agent asking to erase an item its own chat created; see
  [Deleting items](#deleting-items).
- An Only-me vault lives in its owner's personal workspace when they have one,
  so deleting another workspace does not delete it. The exception is an Only-me
  vault linked from a password manager: it goes with the workspace its
  connection was added in. See
  [External vaults](external-vaults.md#connection-lifecycle).
- Items have a **primary field**, used when a reference names no field:
  `password` for logins, `value` for API keys, `note` for notes, `file` for
  files. Passkeys have none.
- Renaming a vault or item keeps the old name as an alias, so existing
  references keep working.
- Limits: 2,000 items per vault, 50 fields per item, 64 KiB per text value,
  256 KiB per file value, names up to 120 characters without `/ { } # \` or
  control characters. A field cannot be named `otp`.

## Who can use what

Agents act under the authority of the human who started the turn (or the
owner of a scheduled task, checked live at every run). The vaults a turn can
resolve are:

- that person's Only me vaults,
- the workspace's vaults,
- organization vaults available in this workspace,
- the root session's task vault.

A turn with no acting human (a service turn) gets the same set without Only me
vaults. A turn whose acting human lacks `secrets:use` (for example a viewer)
reaches only the task vault. If the chat's delegated permissions disable saved
logins, it can resolve only the Task answers to its own secure questions, not
other items in its root task vault or answers supplied to another session.

**Policy.** Sessions and scheduled tasks carry an optional vault policy,
`{"mode":"all"}` (the default) or `{"mode":"selected","vaultIds":[…]}`. The
effective set is reach ∩ the session's policy ∩ every ancestor's policy ∩ the
schedule's policy. The task vault is never narrowed. A child session cannot be
given a policy wider than its parent (`vault_policy_outside_parent`, 422), and
a later parent narrowing narrows existing children at the next resolution.
Set it with `PUT /v1/workspaces/:workspaceId/sessions/:sessionId/vault-policy`
or from the session Secrets panel.

**Permissions.**

| Permission | Grants |
|---|---|
| `secrets:list` | See vault and item metadata (names, websites, field names). |
| `secrets:use` | Let agents resolve references under your authority. On by default for members. Using a value never implies seeing it ([Who can see a value](#who-can-see-a-value)). |
| `secrets:write` | Create, edit, move and archive items in vaults you can reach. |
| `secrets:personal` | The same for your own Only me vaults alone: never a shared vault, someone else's login, or moving or copying one of yours into a shared vault. `secrets:write` includes it. Connecting an outside vault keeps needing `secrets:write`. |
| `secrets:read` | Reveal plaintext through the API (`reveal`, agent `secret_get`). Humans need a verified human session and `secrets:use` instead, and then only for items they may see; API keys need this literal permission. Copying a value into an item with `fromReference` needs the same reveal authority. |

The old `variable-sets:*` permission names are aliases, so stored roles and API
keys keep working without a rewrite. Viewers can list but not use or reveal. In a
chat, all of these follow what the person its turn works for may do at that
moment ([What a turn may do for its person](organization-tenancy.md#what-a-turn-may-do-for-its-person)),
also when a command resolves a reference.
Every reveal and every resolution batch writes an audit row
(`vault.field.revealed`, `vault.secret.used`); values are never audited.

### Who can see a value

Using a secret never implies seeing it. One rule
(`packages/core/src/domain/vaults/reveal-policy.ts`) decides every surface that
hands a value to a person or a model: the reveal route (Reveal, Copy, Download
and one-time codes in the app), agent `secret_get`, `fromReference` copies, and
moves or copies into a password manager.

- **Only me** items: their owner, as before.
- **Shared** items (workspace, task and organization vaults): the person who
  saved the item, and whoever administers where it lives (workspace admins for
  workspace and task vaults, the organization's owner and admins for
  organization vaults). Everyone else who may use the item uses it by reference
  only, and may still replace its values. Items from a connected password
  manager have no Opengeni creator, so only admins see them here.
- **API keys** with the literal `secrets:read` see any item that is not
  use-only.
- **Use only** items are shown to nobody, their creator and admins included.
  Set it when saving or editing (`useOnly: true`); values can then be
  replaced but never shown again, and it can't be turned off. Hosted vaults
  only: a password manager keeps its values readable there
  (`vault_operation_unsupported`).

An agent sees no more than the person it acts for, and only what that person
saved or owns: admin rights don't pass to agents. A refusal is
`vault_permission_denied` (403) with `details.reason` `use_without_reveal` or
`use_only`, and it reads nothing, so it writes no reveal audit row. Only
someone who can see an item may make it use-only. A copy of a use-only item is
use-only. Copying an item you may only use makes the copy use-only; moving it
where you would see it (your Only me vault) is refused, since a move keeps the
item; a move between shared vaults keeps it as it is; a move or copy into a
password manager is refused. One-time codes
count as values: people who may only use a login don't see its codes. Items
carry `useOnly` and `canReveal` so apps can hide what would be refused. New
shared items are not use-only by default:
the rule above already keeps their values from everyone but the saver and
admins, and use-only is irreversible, so it is a choice.

**Remaining gap.** Use-only protects stored values, not what is done with them.
Anyone who can use a secret can send it somewhere they can read: an agent told
to print, encode or post it, or a webhook, connection header or tool call that
carries the reference. Agent output is not masked
([Agent-visible content](#agent-visible-content) forbids rewriting it). Choose
who may use a secret accordingly, and rotate a value that leaked. The
database refuses to reveal or read out a use-only item too
(`read_vault_field_ciphertext`), so it holds during a rolling deploy; servers
still on the previous release keep the old member rule, and their copies
(`fromReference`, copy, copy into a password manager) aren't marked, until
they are replaced.

**Capability.** The `secrets` capability is on by default. When an agent
configuration switches it off, the agent gets no secret tools, prompt block or
skill, secret questions are refused, and references pass through every surface
literally.

## References

```
{{secret:Item}}                    primary field
{{secret:Item/field}}              a named field
{{secret:Vault/Item}}              an item in a named vault
{{secret:Vault/Item/field}}        fully qualified
{{secret:Item/otp}}                current TOTP code of the item's first TOTP field
{{secret:Vault/Item/field/otp}}    code of a named TOTP field
{{secret:Item#previous}}           the version below the current one
{{secret:id:<item-uuid>[/field]}}  by item ID, independent of names
{{secretfile:Item[/field]}}        the value delivered as a 0600 file path
\{{secret:Item}}                   literal text, no resolution
```

- A two-segment reference `A/B` is tried both as item `A` field `B` and as
  vault `A` item `B`; exactly one must match.
- With no vault named, lookup goes tier by tier: task, Only me, workspace,
  organization. The first tier with a match wins; within a tier current names
  beat aliases. Two matches in one tier are `ambiguous`, and the error lists
  ready, fully qualified references to choose from.
- Names match case-insensitively after Unicode NFC normalisation and trimming.
- References are at most 300 characters. Text that starts like a reference but
  does not parse fails the call with `invalid_reference`; it is never passed
  through. Hand-off tools (below) are the exception: they resolve nothing, so
  they keep such text as written.
- A tool call resolves all of its references or none. On any failure nothing is
  dispatched and the tool returns a typed error naming the references, never
  values. A missing secret's error includes a ready `request_human_input` call
  only when the relevant provider inventory could be checked. A provider
  outage or incomplete inventory is not proof that a secret is missing.
- A reference to an item or field marked "ask me each time" that no approval
  covers fails with `approval_required`, and Opengeni itself asks the person
  to allow that use (see [Approval for each use](#approval-for-each-use)).
- TOTP codes are computed at dispatch and never stored.
- An item's main secret has different names in different password managers:
  `password` (logins, Bitwarden), `credential` (1Password API credentials)
  and `value` (Opengeni API keys). A reference naming one of the three that
  finds nothing is looked up again with the other two; if exactly one of
  them resolves, to a concealed field, the reference uses it. So a reference
  to `Payments API/credential` keeps working after the item moves to a
  manager that calls the field `password`. An exact name always wins, an
  item with two of the others resolves neither, and no other field name is
  ever substituted.

The grammar, resolver, splicer, generator and TOTP each have one
implementation: `packages/contracts/src/secret-references.ts`,
`packages/core/src/domain/vaults/`, `packages/vaults/src/splice/`,
`packages/contracts/src/secret-generator.ts`.

## Where references resolve

| Surface | Behaviour |
|---|---|
| `exec_command` (every sandbox backend) | The command is spliced so each reference becomes a shell variable `OPENGENI_SECRET_n`, quoted correctly for its context. Values reach the process through native env where Opengeni owns the exec, or a 0600 env file that is sourced and deleted in the same command. Commands without references are untouched. |
| Connected machines | POSIX hosts use `/bin/sh`, Windows uses PowerShell; values travel in `ExecRequest.env`. `cmd.exe`, fish and unknown shells return `unsupported_shell`. No run credentials or tokens are copied onto machines. |
| `run_on` | The gateway preserves references and escapes for the target delivery boundary. Exec uses the same shell splicing and per-command env/file delivery as `exec_command`, including `secretfile`; file writes resolve content once; reads resolve nothing. |
| Credential profiles | Opt-in variables (for example `GH_TOKEN`) added to the environment of every `exec_command` and `run_on` exec, resolved per command through the same resolver. The command text is unchanged. See [Credential profiles](#credential-profiles). |
| `write_stdin`, `apply_patch`, `view_image` | Resolved in the runtime wrapper; stored patches and inputs keep the reference. `apply_patch` resolves only added lines; context and removed lines are matched as written, with escapes removed, so a patch can edit a file that holds a literal reference. |
| `{{secretfile:…}}` | Written to a 0600 file under an attempt-private directory in `/tmp/opengeni-private/secrets/` and replaced by its path; deletion is attempted at attempt end on the original recipient. An unavailable provider can leave the file behind, but cannot block turn completion. Use it for binary values and anything over 100 KiB. |
| MCP connectors, Codex apps, Codemode `ogtool` | Arguments are resolved after approval and passed only to the executing call; the journal, approval and receipts keep the reference. `secretfile` is not allowed in ordinary tool arguments; Opengeni's `run_on` retains its exec delivery boundary through these callers. Inside a shell command, `ogtool call` arguments are command text: escape a reference there (`\{{secret:Item}}`) or the shell resolves it before the tool sees it. |
| Opengeni's hand-off tools: sessions, messages, Steer, goals, schedules, task notes, Knowledge, instructions, Skills, artifacts, Sites data, notifications, and every Opengeni tool not named in the next row | Never resolved. The tool receives the reference text and stores or forwards it; the session, scheduled run or goal continuation that receives it resolves it only when it executes something (a shell command, `run_on`, browser typing, a connector call), under its own vault policy. A missing or malformed reference does not fail the call, and `secretfile` stays text. An escaped reference (`\{{secret:Item}}`) still arrives as `{{secret:Item}}`, so escaping here is optional. Opengeni tools added later are hand-off tools by default. Opengeni's built-in tools that send text to outside systems (Slack bot messages, X, Reddit and social replies, Fiken contacts and invoices, `web_fetch` URLs) are hand-off tools too: the recipient gets the reference text, never the value. |
| Opengeni tools that need a value | Only `excel_run` (runs code in the person's open workbook) and `admin_action_call` when the call fills a request field the action marks as a credential, such as a password manager's API key or an MCP server's headers: only that field resolves, and the rest of the body (a chat's first message, a note) stays reference text. Creating or updating a vault item resolves its body, which the vault keeps. Other `admin_action_call` calls, including actions that return a secret and `tools/invoke`, are hand-off. `event_sources_create_webhook` and `event_sources_update` resolve only `signingSecret`, which the webhook source keeps encrypted; a name or format next to it stays reference text. These resolve like connectors. The `secret_*` tools take references as names and never resolve them. The list and the reason for each entry live in `secretArgumentMode` (`packages/runtime/src/secret-argument-resolution.ts`). |
| Sites | Tool calls from a Site resolve with the viewer's authority (no task vault) and audit the Site. Hand-off tools keep reference text for Sites too. |
| Browser and desktop | `fill`, `type`, clipboard writes and key presses resolve for agent callers. Receipts keep the reference. `type` with `mode: "keys"` handles split one-time-code boxes. Resolved values are never pasted on the desktop. |
| Passkeys | Registering a passkey in the managed browser saves it as a `passkey` item, or in the connected vault the person chose for new secrets ([Where new secrets go](#agent-tools)); later logins use it from the vault and write the sign count back. A login in a connected password manager that holds a passkey (Bitwarden, Vaultwarden, Keeper, Proton Pass) shows `hasPasskey`, matches a `passkey` search and signs in the same way; its key is read live from the provider and never stored. See [external vaults](external-vaults.md). The browser holds a person's passkeys only while their agent's turn acts in it: a person or another turn driving the same browser finds none, and a passkey the page registers is saved only for the turn whose passkeys were loaded at the time. Which passkeys a turn may use is worked out before every action; they are loaded again only when something changed, and passkeys from a connected password manager when they were read there a minute ago or longer. |

Exec caps: 256 KiB of env per command and 100 KiB per value. Larger or binary
values return `too_large` or `binary_value` with a `secretfile` hint.
A backend without a private file writer fails commands with references with
an unsupported-routing error.

Hand-off tools exist because an agent once wrote an unescaped reference into
`session_create` (26 October 2026): the tool received the value and stored it
in the child's first message, while the caller's own journal kept only the
reference. Now a reference reaches another session, a schedule, a goal, a note,
Knowledge or an artifact only as text, and a backslash escape is no longer
needed to keep it that way. The receiving work resolves it with its own
principal and vault policy: a child's policy is never wider than its parent's
(the effective set is intersected with every ancestor at each resolution), and
a scheduled run uses the schedule's owner and policy. A message or Steer sent
into a turn that another person started resolves later under that turn's
person, exactly as if it had been typed in that chat. Inside a shell command or
a script, including `ogtool call`, the escape is still needed: the command or
file write puts the value in before any tool runs. With the `secrets`
capability on, the same escape keeps a reference as literal text in a file on
every write path (shell redirects, `apply_patch`, `write_stdin` to an editor,
`run_on` writes), for example in a README that documents one. With the `secrets`
capability off for an agent, nothing resolves in that agent's tool calls and
text passes unchanged, backslash included. A tool call nested in
`admin_action_call` (`tools/invoke`, `tools/calls`) is resolved by the app
under the person's own access, not the session's task vault or vault policy;
it needs full access, which already acts as the person.

Stored and agent-visible content is otherwise kept exact
([Agent-visible content](#agent-visible-content)).

### Shared service connections

A tool without OAuth that authenticates with a header (an API-key MCP server)
can be connected once for the whole workspace with a key from a vault: a
**shared service connection**. A workspace admin (`capabilities:manage`,
`connections:write` and `secrets:use`) connects it with ownership `workspace`
and a header value that is a reference, for example
`Authorization: Bearer {{secret:Team/Example key}}`, from the app connect
card's **Add a shared key**, the connect flow (`mcp-headers` or
`mcp-bearer` credentials) or `admin_action_call` on `advanceConnectAttempt`,
which keeps the reference text.

- **Stored as the reference.** The connection's encrypted credential holds the
  header with the reference, never the value, and its metadata says
  `credentialSource: "vault"` with the references (`credentialReferences`).
  Responses, events, logs and audit rows never carry the value.
- **Resolved only when Opengeni calls the tool**, for that one request, in the
  API's workspace tool gateway (apps, syncs, Codemode over HTTP) and in agent
  turns, through `resolveServiceConnectionHeaders`
  (`packages/core/src/domain/vaults/service-connection-credentials.ts`). The
  credential-free preflight resolves nothing.
- **The connection's own reach.** It resolves as the `service_connection`
  principal: the workspace's vaults and the organization vaults that work in
  this workspace, never anyone's Only me vault, never a chat's task vault, and
  never the reach of the person or agent whose call it is. Each use records
  `vault.secret.used` with `principalKind: "service_connection"` and the
  `connectionId`, plus `onBehalfOf` (the person, chat and turn whose call it
  was, when known) for the audit trail only. An item set to ask before each
  use can't be used here. Agents can't add a shared key through their prepared
  connection setup; an admin adds it.
- **Fails closed.** Adding one checks the key straight away: a missing item, an
  item out of reach, or a malformed reference is refused with a readable
  message that names nothing secret. If the item later disappears, calls stop
  with the connection's "needs reconnecting" state
  (`designated_credential_unavailable`), and nothing, not even the reference,
  is sent to the tool.
- **Approvals are unchanged.** Allow, ask first and block apply to its tools as
  to any connection, on every path.
- A personal connection can't hold a reference (422), and a literal key keeps
  working as before. Installation headers given to the capability enable
  route and a chat's own MCP server headers stay literal; use a shared
  service connection for a vault key.
- **This release never sends references as text.** A stored connection header
  that holds a reference but isn't marked as a shared service connection (for
  example a key saved by an older API replica while a rolling deploy is in
  progress) fails closed with `designated_credential_unavailable` and sends
  nothing; an admin adds the shared key again. Releases before this one don't
  know shared keys: while one still serves requests (during a rolling deploy,
  or after rolling back) it sends the stored reference text, which names the
  vault item but holds no value, and the call fails authentication.
- **Self-hosting.** Needs `OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY`, like every
  stored connection credential and hosted vault value. Keys in connected
  vaults (1Password, host, external providers) resolve in the API's tool
  gateway and in agent turns. Listing a connector's tools for its permission
  settings and MCP event sources read hosted Opengeni vaults only; with a key
  in a connected vault those fail closed like a missing item.

For `run_on`, resolution is scoped to exec `op.cmd` and write `op.content`;
`target`, `op.path` and `op.workdir` are literal routing/path inputs. Secret
failures dispatch no command or file write and return the gateway's canonical
`isError` tool result containing only the serialized secret failure, including
a missing-secret `askCard` or per-use `approvalCard`. No ordinary `run_on`
result fields are added to that failure. Approval cards describe the actual
target command or file write rather than a generic connector call.

Variable Sets used to inject every value into every sandbox as environment
variables. That is gone: nothing is injected, and a value exists in a process
only while a command that references it runs. Scripts that read ambient
variables should take them from a reference instead, for example
`API_TOKEN={{secret:Stripe}} ./deploy.sh`, or from a credential profile when
every command should have the variable.

## Keeping values out of commits

An agent once documented a harness by writing an unescaped reference into its
README (15 November 2026): the file write resolved it, and the value was
committed and pushed; GitHub push protection stopped it. Opengeni now refuses a
`git commit` or `git push` that would carry a value it filled in for a
reference earlier in the same sandbox. It is a guardrail against mistakes, not
a security control: an agent that runs git another way is not stopped.

- Every value the resolver delivers into a sandbox (commands, stdin,
  `apply_patch`, `run_on`) from a concealed field (or a field of unknown kind)
  is recorded as a ledger entry: its length, a keyed rolling hash truncated to
  16 bits and a keyed 128-bit HMAC, never the value. Usernames, emails and other
  plain-text fields, values shorter than 8 characters, one-time codes and
  binary `secretfile` values are not tracked; each line of 16 or more
  characters of a multi-line value (a PEM body) is tracked on its own. The key
  derives from the server's first-party delegation secret and the workspace,
  and never leaves the server: an entry reveals at most a 16-bit hint about a
  value, and other workspaces on a shared machine neither read nor match it.
- Entries are kept in memory for the attempt and in private files under
  `/tmp/opengeni-private/secret-ledger/` in the sandbox, so later turns and
  sessions of the workspace sharing the sandbox see them. Attempt-end cleanup
  leaves them; each attempt that resolves a new value adds one small file.
- Before an `exec_command` or `run_on` exec whose command runs `git commit` or
  `git push` (also after `cd`, with `-C`, or inside `sh -c`/`bash -c`), one
  helper replays the command's `git add` and `git commit` steps, in order and
  in their directories, on a throwaway copy of each repository's index, and
  prints exactly what each commit would take (with `-a`, `--include`,
  `--only` or paths as git applies them) and, for a push, the commits of the
  pushed branches (`HEAD` by default) that no remote has. Nothing is written
  into the repository: the index copy and the objects the replayed adds create
  live in a temporary directory. Every added line is matched exactly against the
  ledger. A match returns "Nothing was run:" with the file, line and commit,
  and how to write the reference literally, amend a commit or ignore a local
  file. Nothing else is matched.
- A value in a file that the commit or push does not take (an ignored `.env`,
  an untracked or unstaged file the command does not add, staged changes when
  only pushing) never blocks.
- The helper stops after 15 seconds (with `timeout`, and the runtime stops
  waiting shortly after, or at once when the turn is stopped); then the command
  runs unchecked. Commands without `git commit` or `git push` run no helper.
- The diff can be 8 MB and a long-lived ledger holds thousands of lines, so the
  server matches it in slices of a few milliseconds and other work in the same
  process continues meanwhile. The text is hashed once, and each length in the
  ledger costs a few integer operations per character.

Limits: not checked are git run from a script file or alias, with
`--git-dir`/`--work-tree` or `GIT_DIR`-style variables, or in a directory named
by a variable; git typed through `write_stdin`; interactive adds; changes made
in merge commits; connector or API pushes; Windows machines. A value written by
a command is not in its files yet when the helper runs: if the same command
commits it, a later push catches it, and if it also pushes it, nothing does.
The scan stops at 8 MiB of diff; recreating the sandbox loses the ledger. If the
helper fails, the command runs.

## Credential profiles

A credential profile is an opt-in list of environment variable names, each
mapped to one secret reference. Opengeni adds those variables to the
environment of every command an agent runs, so CLIs such as `gh`, `az` or
`terraform` find their credentials without the agent writing references into
each command or into the prompts of the chats it starts.

```json
{
  "entries": [
    { "name": "GH_TOKEN", "reference": "{{secret:cloudgeni-cloud-auth/CLOUDGENI_GITHUB_TOKEN/value}}" },
    { "name": "AZURE_CLIENT_ID", "reference": "{{secret:cloudgeni-cloud-auth/AZURE_CLIENT_ID/value}}" },
    { "name": "AZURE_CLIENT_SECRET", "reference": "{{secret:cloudgeni-cloud-auth/AZURE_CLIENT_SECRET/value}}" },
    { "name": "AZURE_TENANT_ID", "reference": "{{secret:cloudgeni-cloud-auth/AZURE_TENANT_ID/value}}" },
    { "name": "AZURE_SUBSCRIPTION_ID", "reference": "{{secret:cloudgeni-cloud-auth/AZURE_SUBSCRIPTION_ID/value}}" }
  ],
  "gitHelper": true
}
```

**Levels.** A workspace has at most one profile, used by every chat in it. A
chat can add its own profile, which the chats it starts inherit, the same way
the vault policy propagates. A command receives the workspace entries, then
each chat's entries from the root chat down to its own; a nearer level
replaces an entry with the same name (ignoring case). `gitHelper` follows the nearest level
that sets it and is off by default. Nothing is configured until someone sets a
profile.

**Delivery.** For each `exec_command` (including commands that keep running in
the background) and each `run_on` exec, the runtime resolves the effective
profile through the attempt's `SecretResolver`, so the vault policy, "Ask me
each time" approvals and the audit trail apply exactly as for a written
reference. Values ride the same in-memory carry as references
(`packages/runtime/src/sandbox/secret-delivery.ts`): Connected Machines receive
them in `ExecRequest.env`, and managed sandboxes export them from the 0600 env
file that is sourced and deleted in the same command. They exist only in the
command's process environment, never in the command text, stored tool
arguments, git config or files left on the machine. A command that prints one
(`env`, `printenv`, `gh auth status -t`) shows the value in its output like
any other output, so don't print them
([Agent-visible content](#agent-visible-content)). Profile variables are applied first, so anything the
command sets itself (`GH_TOKEN=… gh …`, `export`, a reference) wins. Each
command also gets `OPENGENI_CREDENTIAL_PROFILE_VARS`, the comma-separated names
(never values) the profile delivered. The profile is read again at most every
few seconds, so a change applies to the next commands without restarting
anything; a read that takes longer than about two seconds or fails uses the
last profile read in the attempt, or none, so a slow database never stalls
commands. Only one read runs at a time; once a command stopped waiting for it,
later commands use that fallback without waiting until it finishes (a stuck
read is replaced after 30 seconds).

**Lenient.** A profile never fails a command. An entry that cannot be resolved
(missing secret, policy, waiting for approval, provider unavailable, too large
or binary) is skipped and the command runs without it; the tool result ends
with a short note such as `[Note: credential profile skipped AZURE_TENANT_ID
(secret not found)]`. Each distinct note is shown once per attempt, not on
every command. A password manager that does not answer within about 15 seconds
skips its entries the same way; that lookup is not cancelled, so it can
still use an "Allow once" approval and be recorded in the audit trail even
though the command ran without the value. A managed sandbox that cannot receive the env
file (a backend without private file writes)
runs the command without the profile and says so once. An agent with secrets
turned off runs without the profile and without a note. An entry waiting for
the person's approval is asked for once per attempt; approving it with "Allow once" covers one command, so use a
longer approval for an item every command needs. Notes never show values.
Entries resolve only after the command's own references resolved. Entries from
Bitwarden and Vaultwarden are as good as hosted ones for this: an item is asked
for at most every 30 seconds however many commands use it. Other password
managers are read at least once a minute while commands run, and those requests
count toward the turn's limit of 50 provider requests, so prefer an Opengeni or
Bitwarden vault for profile items that every command uses.

**Git helper.** With `gitHelper: true` and `GH_TOKEN` set by the profile,
each command also gets per-command git configuration through
`GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_n` and `GIT_CONFIG_VALUE_n`: for
`https://github.com` it first clears the machine's own credential helpers and
then adds one that answers git's `get` request with `GH_TOKEN` from the
environment (user `x-access-token`). Nothing is written to global or repository
git config, and other hosts keep the machine's configuration. This needs git
2.31 or later; older git ignores the variables. On a Connected Machine whose
own environment already sets `GIT_CONFIG_COUNT`, the helper's entries replace
the first ones for that command, so put such settings in the profile instead.

**Precedence on managed sandboxes.** A profile is an explicit choice, so it
wins over the platform's repository bindings for the variables it delivers:
the git helper replaces the binding's helper for `github.com`, and the `gh`,
`glab` and `az` wrappers keep a profile-delivered `GH_TOKEN`, `GITLAB_TOKEN` or
`AZURE_DEVOPS_EXT_PAT` (they read `OPENGENI_CREDENTIAL_PROFILE_VARS`) instead
of replacing it with the binding token. Without a profile entry for that
variable, the bindings work as before. Host run credentials
([credentials.md](credentials.md)) are applied after the profile and win for
the same variable names. On Connected Machines there are no wrappers, so `gh`
reads `GH_TOKEN` directly.
For a self-managed GitLab, put `GITLAB_HOST` (and `GITLAB_SUBFOLDER` for a
GitLab under a subpath) in the profile next to `GITLAB_TOKEN`: glab 1.126 and
later send a token only to a host they are told about.

**Rules.** Names use letters, digits and underscores, do not start with a
digit, are unique ignoring case, and never start with `OPENGENI_` (reserved).
Each entry holds exactly one `{{secret:…}}` reference; `secretfile` references
are not accepted. An escaped reference (`\{{secret:…}}`, as written for
hand-off tools) is stored unescaped. At most 32 entries; each value is capped
at 100 KiB and all profile values of one command at 256 KiB. That cap is
counted separately from the command's own references (which have their own
256 KiB cap), so one command can carry up to 512 KiB of such variables. Saving an empty profile clears that
level. Changes are audited as `credential_profile.updated` or
`credential_profile.cleared` with variable names only.

**Configuring.** Reading needs `secrets:list`. Changing needs `secrets:write`
plus `workspace:admin` for the workspace profile (the owner of a Personal
workspace changes its profile too), or `sessions:control` and the chat's
tool-policy access for a chat profile. Use the HTTP routes below or
the `secret_profile_get` and `secret_profile_set` agent tools; there is no web
UI yet. Profiles hold references, never values.

## Secret values in tool output

A command that prints a resolved value (`echo {{secret:X}}`, `env`, `cat` of a
file the value was written to) no longer puts it in the chat. Every tool
result is checked once, when the tool returns it, and every saved secret value
the session resolved is replaced with `[redacted secret: Item/field]` before
the result is stored, shown or sent to the model. The marker names the item
and field, never the value, and has no braces, so it can never resolve again.

**What is matched.** Only exact text of concealed fields (or fields of unknown
kind) the session's references resolved: usernames, emails, URLs, file fields
and TOTP codes are not. A value matches when it appears trimmed, as written,
JSON-escaped (also as PHP writes `/` and Go writes `&`, `<` and `>`),
percent-encoded (either hex case), or base64-encoded in the
standard or URL alphabet: alone, inside longer encoded data at any byte
offset (every bit of the value is confirmed, including the 2 or 4 bits in
the character at each edge, and the marker covers those characters too), or
wrapped at 64 or 76 characters. In a multi-line value, each line of 16
characters or more made only of base64 characters (a PEM or key body, also
inside JSON) matches on its own; other lines, such as
`"type": "service_account",`, never do. Nothing else: no patterns, no
guessing, and no hex or other encodings. A string that is entirely a base64
data URL of an image, audio or video, and the base64 or byte data of image
and audio parts, are not scanned (file parts are, since a text file's base64
holds its text); every other string is, at any depth,
including an error's message, stack, own fields, `cause` and nested errors,
the fields of class instances, Maps and Sets, and the JSON form of objects
such as URLs. An error that can't be changed (frozen, or with a read-only
message) is replaced by a plain error with the redacted text.

**Minimum length.** Values shorter than 8 characters (after trimming) are
never redacted, because matching them would hide ordinary text. A value
shorter than 16 characters matches only as a whole word: no letter, digit or
`_` directly before or after it, nor a `-` or `.` with one of those beyond
it. So a password like `postgres` never hides part of `postgresql://`,
`postgres-db`, `postgres_backup` or `db.postgres.internal`, while
`user=postgres`, `"postgres"`, a sentence ending `postgres.` and a whole path
segment (`/srv/postgres/`) are still hidden. The same rule leaves a short
value glued to a letter visible, as in `mysql -pFakePass9`; save passwords of
16 characters or more, which match anywhere. JSON-escaped and percent-encoded
forms match from 12 characters (as whole words below 16). Base64 forms match
from 8 characters and never need a word boundary, because inside longer
encoded data a base64 character is always next to them: a short password in
an `Authorization: Basic` header is found whatever the username, with no
part of it left encoded beside the marker, and base64 of a different value
that merely begins the same way (`postgraduate` for `postgres`) is never hidden.

**What non-secret text can be hidden.** Only text identical to a saved
concealed value. Save identifiers you want to read back (tenant, client or
subscription IDs, usernames) as plain fields: a value saved in a concealed
field, or in a connected vault field of unknown kind, is hidden wherever it
appears in the chat's output, including paths and URLs. The marker is plain
text, so an agent that reads a file holding a value and writes the file back
writes the marker; it should write the `{{secret:Item/field}}` reference
instead, which the marker names. A call whose input contains one of the
chat's markers (a command, a patch, a typed text) gets a one-line note
saying so at the end of its result; other results are unchanged. Output can
also contain text that only looks like a marker, and printing candidate
values shows which one is hidden; neither tells an agent with shell access
anything it couldn't already learn.

**Where it runs.** In the agent's tool boundary, innermost: every function
tool (`exec_command`, background command reads, file reads, `apply_patch`
and the hosted patch editor, browser and computer reads, connectors and
first-party tools, `tool_result_read`, child session results), a thrown tool
error (an Error is redacted in place, a thrown string or object is replaced
by a redacted copy), and finished background command results delivered with
a tool result. A Codemode program's own tool calls get real results, so a
program can copy a value it is allowed to use from one tool to another (rule
4 below); what the program prints reaches the model only through its
command's output, which is redacted like any other (a reference such a call
resolved elsewhere makes the next result read the stored entries again; so
does a reference the attempt resolved only before the call started, since
its value may have been rotated and typed through the API meanwhile). A
value a program reads with `secret_get` is a plaintext read, like the
model's own, and is hidden only if the chat also resolved it by reference.
The timeline's copy of a program's call (its `agent.toolCall.output` event)
is redacted; the program's own journal keeps the real result.
The oversized-result store, the stored tool-output event, the history item
and the model input all receive the same redacted bytes, produced once per
call. A retained connector copy shown in the timeline is redacted when its
event is built, so it can hide a value learned after the model got the
result; it never shows more than the model got. The output a background
command result carries is redacted from the joined text, so a value split
across output chunks is replaced whole there.
`secret_get`, the explicit plaintext read, is left as it is. Attempt tools
are exempted by identity (server `opengeni`, tool `secret_get`), so a
connector's tool of the same name is still redacted; the model-facing
wrapper outside them skips the first-party name only to avoid scanning the
same result twice.

**Stored command output.** Command output stored for the chat
(`sandbox.command.output.delta`, shown in the timeline) is redacted when it
is stored once `OPENGENI_STORED_COMMAND_OUTPUT_REDACTION_ENABLED=true`. It
is off by default for one release: a release without it rejects a replayed
output frame that differs from its stored copy, so a stored redacted frame
would stall its command's completion during a rolling deploy or after a
rollback. Turn it on once every running release and the rollback floor
include it. With it on, each output frame is matched on its own, so a
replay of any frame stores the same text: a value split across two frames
stays in both stored frames (the timeline shows it), while the agent's
background command result, matched on the joined text, shows the marker.

**Not covered.** Interactive terminal output (`terminal.pty.output.delta`),
commands the API runs with streamed output, text inside screenshots and
recordings, values only a child session resolved (its answer is matched
against the parent's values), base64 of a larger file wrapped into lines
where a line break falls inside the value's encoding, and the part of a value
left at a cut: where a long result's head-and-tail window or a
`command_read` page ends inside a value, neither piece is the whole value,
so neither is hidden. A value a running command prints in two pieces
on either side of the point where `exec_command` yields: the partial result
returned at the yield shows the first piece (the redactor only holds
fingerprints, so it cannot tell an unfinished value from other text), while
later reads and the final result show the marker. These are mostly started
by a person or need a deliberate split; rotate a value that leaked there, or
remove it with the
[scrub](#removing-secrets-from-stored-history).

**Which values.** The attempt's resolvers add each value as it is delivered,
in memory. Every resolution by a live attempt (the worker, the API's browser
and computer typing, `run_on`) also stores entries in
`session_secret_redactions`: a 128-bit HMAC of each matched text, keyed with
a key derived from `OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY` and scoped to the
workspace, the marker's label, and the length with two short keyed hashes
(a 16-bit anchor of the first 8 characters and a 32-bit hash of the last 8)
sealed with AES-256-GCM under another key derived from the same secret,
bound to the row's HMAC and label. No value is stored, and no row helps
recover or confirm one without the server key, which already decrypts the
workspace's vault connections: unsealed, the short hashes of a short value
could be solved from a dump. Without the key a reader still sees the
labels, how many rows each value has (a rough length band) and whether two
chats or items of the workspace used the same value. Each row names its key
(`key_id`), so rows from before a key rotation are skipped rather than
misread: after rotating `OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY`, values an
old chat resolved before the rotation are hidden again only once it
resolves them again. A failed write of the rows never fails the use; it
logs a warning that names no value, and that value is then hidden only by
the process that resolved it. Rows are never changed; the runtime role may only read and add
them, and a private chat's rows are visible only to those who can see the
chat. An attempt starts reading them
when it starts, and reads them again before a result while a call is running
whose references its own resolver did not resolve (another process resolved
them). Entries belong to one chat and leave with it; a fork copies them.
Values used only in another chat are not matched. Without an encryption key
nothing is stored, each process matches only the values it resolved itself,
and the worker reports that at start.

**Prompt cache.** The redaction is deterministic for a value set and only
ever applies to a result as it is produced, so nothing already sent to a
model changes and every replay sends the same bytes. Learning a new value
changes only later results.

**Speed.** One pass per text with an 8-character rolling hash. A candidate
must match an anchor, a length and the tail hash before its HMAC is
computed, so a common run (spaces, zeros) that shares an anchor costs no
HMAC. On one core: about 6 ms per MiB of varied output with 50 saved values
(258 matched texts), about 80 ms per MiB for output made entirely of runs
that share anchors, and nothing at all when the chat has resolved no secret.
A tool result is scanned in slices of a few milliseconds, so it holds up no other
work, with the same limit on matching work as
[a tool server's answers](#values-sent-to-a-tool-server).
Stored command output reads its entries and finds matches before it takes
the chat's event-write lock.

**Rollout.** The table is new, and a release that predates it never reads or
writes it. A retry that stores a chunk again accepts the stored copy when it
differs only where the session's saved values match (each run of
overlapping matches the earlier writer knew replaced by one marker, the rest
left as it is, so learning a value that contains or overlaps a known one
later is fine), and rejects any other change. Only a
stored copy holding a marker of values this process doesn't know (another
key) is compared more loosely, as the same chunk with some text replaced by
markers.

## Values sent to a tool server

A tool server can repeat in its answer what Opengeni sent it: a sign-in header,
a token, a credential in its URL. Those exact values are replaced with
`[redacted secret: tool server credential]` in that server's own answers, once,
before the answer is stored, logged, shown or sent to the model. The matching is
the one above, with the same encodings and the same 8-character minimum; the
values live only in the process that made the request. There are no patterns over
the server's text, so a secret the server holds itself, which Opengeni never
sent, stays.

- **A failed setup** (connect, listing tools, close), which people read: every
  header value except protocol headers such as `content-type`, the user name,
  password and query values of the URL, and path segments of 16 characters or
  more with both letters and digits (not for Opengeni's own servers).
- **A tool call**, whose result the model reads: only credentials. A value is one
  - by the last word of its header, parameter or cookie name, before any version
    or number: `X-Auth-Token` and `X-Api-Key-V2`, but not `X-Token-Type`. The key
    of an account, such as `X-Project-Key`, counts only when its value mixes
    letters and digits like a generated key;
  - as the password in the URL or a Basic header;
  - as the user name there, when the password beside it is empty, `x`,
    `x-oauth-basic` or `api_token`, or when it is another filler and the user
    name looks generated (a UUID does not count);
  - in a published token format such as `ghp_…`;
  - when a connected account's sign-in supplies it: 16 characters or more with
    both letters and digits, unless the header's name ends in id, name, user,
    email, url, uri, host, domain, region, version, type, workspace, space,
    tenant, project, org, organization, account, customer, team, site, env or
    environment.

  Every other setting stays in the server's results: a tenant or project name, a
  region, an address, an id in the URL's path. Tool arguments that the protocol
  copies into `Mcp-Param-*` headers are never treated as credentials.

So a secret in the URL's path, or in a configured header or cookie with an unusual
name such as `X-Acme` or `cf_clearance`, is removed from a failed setup but not
from a tool result. Also not found: a value split across two content parts,
percent-encoded twice, in hexadecimal, inside an image, or used as an object key.

A tool list is treated like a tool call's result: descriptions and schemas lose a
credential they repeat before the list is cached or sent to the model, and tool
names stay as they are. The same rules apply where the API talks to a tool server
itself: an organization's tool server, where every header counts as a credential,
the tools of a connection, also while an account is being connected, a server's
event types, and event subscriptions, including the webhook secret they send. The
events themselves are kept as received.

This never changes bytes already sent to a model, and an answer that repeats
nothing is passed on unchanged. It can hide ordinary text that happens to equal a
value sent. It costs one in-memory scan per answer, a few milliseconds per MiB of
ordinary text, and never fails a call. A result over the size limit is refused
before the scan. The scan runs in short slices, and all longer scans in
one process take turns, so other work goes on meanwhile. A single object with
hundreds of thousands of keys is one longer step, shorter than parsing it. The
matching work for one answer is limited: an answer built to look like a sent value
millions of times is cut where the limit is reached and ends with
`[redacted secret: text left unchecked]`. A failed turn keeps at most 4 KiB of a
tool server's text.

## Agent-visible content

Opengeni never rewrites what an agent sees to hide secrets. These rules are
also in `docs/rules/content-and-secrets.md`:

1. Model context is append-only: nothing already sent to a model is
   rewritten, re-masked or reordered later.
2. Agent-visible content is never rewritten for secrecy: secrets flow by
   reference, delivery keeps values out of output, and leaks are removed by an
   explicit operator scrub. The exceptions are
   [Secret values in tool output](#secret-values-in-tool-output): exact values
   of saved secrets the session resolved are replaced in each tool result
   once, as it is produced, before it is stored or sent; and
   [Values sent to a tool server](#values-sent-to-a-tool-server).
3. No heuristics that guess whether text is secret in the agent path.
4. Protection may leave a field value out by standard markup; it never
   refuses an action the agent is authorized to take and never fails closed.
5. A change touching this must state whether it can change bytes already sent
   to a model (the answer must be no), what non-secret content it can hide,
   and its latency.
6. The second fallout fix to one protection mechanism must evaluate removing
   it.

How secrets stay out of the chat instead:

- Agents use secrets by reference. A value is resolved only where a tool runs
  and never enters tool arguments, events or history
  ([Where references resolve](#where-references-resolve)).
- Delivery keeps values out of output: environment files deleted by the same
  command, secret-file paths, and browser or desktop fills that type a value
  without echoing it.
- What a tool returns is what the agent sees and what is stored, with the
  values of saved secrets the session resolved replaced by a marker
  ([Secret values in tool output](#secret-values-in-tool-output)). Anything
  else a command prints, such as a value that was never saved or one shorter
  than 8 characters, stays in the chat; rotate it, or remove it with the
  [scrub](#removing-secrets-from-stored-history).
- Page reads leave out the values of fields that standard markup marks
  private: `type=password`, the `autocomplete` tokens `current-password`,
  `new-password`, `one-time-code` and `cc-*`, `type=hidden`, and the
  `data-private`, `data-sensitive` and `data-opengeni-private` attributes. The
  field stays present, labelled and fillable. Nothing is guessed from names,
  ids, placeholders or labels. Screenshots, recordings and clipboard copies
  are never refused. On Windows desktops, Edit controls keep their value out,
  because the desktop driver cannot tell a password box apart.
- `secret_get` returns a value to the model when the agent has
  `secrets:read`; that value is ordinary content from then on.

From 26 October to early November 2026, Opengeni masked known secret values
and secret-shaped strings in tool results, model input and stored text, and
captured shaped values into the Task vault. That was removed because it
rewrote text already sent to the model (one prompt-cache miss each time a new
value was learned, system prompt included), mangled tool names and file paths
that contained a short value, and hid content agents needed. Text it wrote
stays as it is: secret references and `[masked …]` markers in old chats are
plain text now, and Task-vault items it captured stay usable by reference.
Stored tool names it broke are fixed once by
`bun run db:repair-invalid-tool-names` (a dry run by default; `--apply`
writes).

## Asking a person

`request_human_input` supports a `kind: "secret"` question. The card shows a
masked field, an optional username, a password generator when the agent sets
`allowGenerate`, and where the value will be saved (`saveTo`: Only me,
workspace or task). The submitted value is written to a vault in the same
transaction as the answer; the agent receives only the reference, username and
vault name.

- The card is a page of the app that shows it, not of the site the secret is
  for, so it never asks a password manager to fill it: a stored login there
  would be the app's own. The web value field is `autocomplete="new-password"`
  (browsers never fill saved logins into it), the username is `off` and not
  named like a username, and every field carries the 1Password, LastPass,
  Bitwarden, Dashlane and Proton Pass opt-outs. The native card sets no
  password or username content type. The card names the site from `website`
  ("Your login for example.com") so the person knows whose login to type or
  paste.
- Save to lists the destinations this person can write as a visible choice,
  each saying who can use the value, with the agent's `saveTo` preselected
  and marked Suggested. Only the person changes it. Answering again for an
  item name that already exists in the chosen vault saves a new version of
  that item (the old value stays as `#previous`); a chat limited to its own
  answers gets a new, suffixed item instead.
- An Only me answer follows the person's choice of vault for new secrets (see
  "Where new secrets go" below). The card names that vault, and
  says before anything is typed when it can't be used. The value is written
  there before the answer is accepted, since a connected vault takes no part in
  Opengeni's transaction. The vault's items are listed again first, so an item
  with that name is updated, also one added there a moment ago, and the
  reference names the item that was written. Answers to the same question are
  saved one at a time. When the vault refuses the value, that answer is saved
  nowhere, the question stays open, and the card keeps what was typed next to
  the reason. The answer can still be refused after the save, for example
  because another answer on the card can't be saved: the value then stays in the
  chosen vault, the card says so, and answering again updates that item. An
  item the person's Private vault already has is updated there. Without a
  choice, the answer goes to Private.
- Other answers go to Opengeni's own vaults. Saving to Only me needs a signed-in
  human answering for their own turn. A verified external person using an
  embedding host's `asUser()` can do the same with `secrets:personal` (which
  `secrets:write` includes). This saves
  in that external person's own vault, not a linked native user's vault or
  a vault belonging to the host. The card shows only destinations the
  person can save to and the asking turn can read. If saved logins are off
  for the chat, the answer stays in This task.
- `itemType` may be `login`, `api_key`, `note`, `card`, `identity` or
  `ssh_key`. An SSH key question takes a pasted private key and saves its
  public key and fingerprint with it; it offers no Generate button (agents
  make new key pairs with `secret_save`'s `generateKey`). Card, identity and
  SSH key fields never offer a generator or password autofill. Files and
  passkeys are not asked for in a card.
- Slack, push and email show a link to the card instead of collecting values;
  a value pasted into a Slack thread is never saved as an answer or to a vault,
  though the message itself stays in Slack and in Opengeni's Slack inbox. Voice
  tells the person to answer in the app.
- `session_human_input_respond` from another agent accepts only a reference or
  a generate request, never a raw value.

## Approval for each use

A person can mark an item, or single fields of it by name, as "ask me each
time" on the item's page, and an agent can add marks for them. Agents still
list the item, see its fields and write
references to it; only the use of a marked value waits for a person. The same
rules apply to hosted and connected vaults and to every surface, because the
check sits in the one resolver (`createSecretResolver`), after the references
are matched and before any provider read or decryption.

When an agent's call uses a marked value that no approval covers:

1. Nothing is run and no value is read. The resolver records a pending request
   (the chat, the item and field names, the surface, the tool and, where known,
   the destination: a page's host, a machine or a connector) and fails the call
   with `approval_required`.
2. In the same step Opengeni posts its own approval card in the chat: a
   human-input request with origin `secret_use_approval` whose single,
   unskippable question (id `secret-approval:<request id>`) describes the
   stored request in Opengeni's words. It reaches the person like any other
   question: in the chat, the inbox, a phone push and the Slack thread. The
   agent does not relay anything; its tool output only says the person was
   asked and that the answer will arrive as an update. An identical blocked
   use in the same chat while the request is pending reuses it and its card,
   so the person is never notified twice.
3. The card belongs to the blocked use, not to the turn: the agent keeps
   working or ends its turn, and the card, its inbox item and its pending
   entry stay answerable after the turn ends. An agent cannot post such a
   card itself; `request_human_input` refuses a `secret-approval:` question.
4. Only the person the run acts for can answer it, signed in to Opengeni
   themselves (web, desktop or phone app). Answers from other agents, parent
   chats, API keys, personal keys, connected agents or the system acting as
   the person are refused. A Slack thread reply, or a phone notification's
   inline reply, never answers it: Slack and the push point to Opengeni, and
   a thread reply while a card is pending is an ordinary message.
5. The answer becomes a grant, recorded in the same transaction:

   | Choice | Covers | Ends |
   |---|---|---|
   | Allow once | The next use of those fields in this chat | When used, or 30 minutes after it was given |
   | Allow in this chat | Every use of those fields in this chat | When revoked |
   | Allow for 1 hour | Every use of those fields in any of the person's chats in the workspace | After an hour, or when revoked |
   | Deny | Nothing; the agent is told not to retry | |

   The same transaction gives the agent a `secret_use_approval_decided`
   update (an immediate machine input, see
   [durable agent inputs](durable-agent-inputs.md)) naming the decision and
   the item and field names, never values. It wakes an idle chat, or starts
   the next turn once a running one ends. When allowed, the agent retries the
   same call; when denied, it does not. A once grant is used up only after every
   value of the call was read, so a failed call keeps it, and two calls
   racing for one once grant cannot both use it.

Who is asked and who can change the rules:

- A person using their own reference (for example revealing it on the item's
  page) is not asked: the approval would be their own.
- A scheduled run asks the schedule's owner. A run that acts for no person
  (for example a session an API key started without one) has nobody to ask
  and is refused with `denied`, and so are Sites.
- `secret_get` never returns a marked value to an agent, even with
  `secrets:read`; the agent uses the reference where the value is needed.
- Marks and grants are listed with `GET …/items/:itemId/approval`. Changing the
  marks (`PUT …/approval`) and revoking a grant
  (`POST …/approval/grants/:grantId/revoke`) need `secrets:write` and access
  to the item. Adding marks and revoking grants only make use stricter, so API
  keys, agents and anything acting as the person (a connected agent, an agent
  with admin access, a personal API key) can do both. Removing a mark (turning
  off "every field" or unmarking a field) needs the person signed in to
  Opengeni themselves; anyone else gets `human_auth_required`, so an agent can
  never lift its own approval.
- The approval answer says what the caller may do: `canChange` (lift marks
  and revoke freely: the signed-in person) and `canAddMarks` (add marks:
  anyone with `secrets:write`). The answer to a `PUT` also carries `changed`,
  whether the marks are now different from before; `false` means the request
  matched the marks already in force.
- The secret-use audit row of an approved use lists the approvals it relied on
  (`approvalIds`) and its `destination`.

Limits:

- A grant covers its own chat. A child session the agent starts is a different
  chat and asks again (or uses an hour-long grant).
- Marks follow the item's id. If a connected vault's item is deleted and
  re-created in the password manager, it is a new item and needs marking again.
- Values the agent already received (for example in a file it wrote earlier)
  are not recalled by revoking a grant; revoking stops the next use.
- Cards are answered in Opengeni itself. A reply in a Slack or Teams thread,
  or an embedding product's server answering for its user, is refused; those
  surfaces link the person to the chat instead.

## Agent tools

With the `secrets` capability on, agents get:

| Tool | Purpose | Needs |
|---|---|---|
| `secret_search` | Find or list items by name, website, type or vault, with ready references. The first page lists every reachable vault and its item count; `nextCursor` pages through the rest (up to 1,000 items examined per call). | `secrets:list` |
| `secret_save` | Create or update an item of any type it names (logins, API keys, notes, cards, identities, SSH keys), optionally with a `category`; fields take a value, a generated password, a new SSH key pair (`generateKey`, for an `ssh_key` item's `private key`), another reference or a version to restore. | `secrets:write`, or `secrets:personal` for the acting person's own logins |
| `secret_get` | Reveal a value to the model. Agents do not hold `secrets:read` by default. | `secrets:read` |
| `secret_move` | Move or copy an item between vaults. | `secrets:write`, or `secrets:personal` between the acting person's own vaults |
| `secret_delete` | Archive an item; with `erase: true`, erase for good an item this chat created and nothing else touched ([Deleting items](#deleting-items)). | `secrets:write`, or `secrets:personal` for the acting person's own logins |
| `secret_profile_get` | Show the [credential profile](#credential-profiles): this chat's additions and what its commands receive (`scope: "session"`, the default), or the workspace profile. Names and references only. | `secrets:list` |
| `secret_profile_set` | Replace this chat's profile (inherited by the chats it starts) or, with `scope: "workspace"`, the workspace profile. References are stored as written, never resolved. | `secrets:write`, plus `sessions:control` (chat) or `workspace:admin` (workspace) |

**Where new secrets go.** `secret_save` without a named vault saves in the
person's **Private** vault. On the page of one of your own writable connected
vaults (Bitwarden, 1Password and similar), **Save new secrets here** makes your
agents save there instead, in every workspace. An agent that may change your
settings can make the same choice for you:

- It is one choice per person, for connected Only me vaults. Saving to the task
  vault, the workspace or a named vault is unchanged.
- An item Private already has is still updated there, so a name never means two
  items.
- When the chosen vault can't take the save (unreachable, read-only, not
  available in this workspace, or it can't hold that type of item), the save is
  refused with the reason and what you can do about it. It never goes to
  another vault instead.
- Unlinking the vault ends the choice: new secrets go to Private again.
- An answer to a secret question that goes to Only me is saved there too.
- A passkey a page registers in an agent's browser is saved there too, when
  Opengeni can save passkeys in that vault (Bitwarden and Vaultwarden): on the
  only login for the same site and account if it has no passkey yet and doesn't
  need approval before each use, else as a new login. The site already counts on
  the passkey by then, so it is saved in the person's Private vault first and
  archived there once the chosen vault has it. When that vault can't take it, it
  stays in Private, the agent is told, and the item's page says why. **Move**
  puts it in the chosen vault later. With any other connected vault, new
  passkeys go to Private as before.

With `secrets:personal` alone, `secret_save` also stores a value in the task
vault, and changes there only what the same person saved. A save that has no
person whose vault it could use is refused; it doesn't fall back to the
workspace vault as it does with `secrets:write`.

Discovery with no filters lists items; an empty query is not required. Keep
the same filters when following `nextCursor`. Provider freshness is reported
separately from pagination: `complete: false` means a relevant source could
not be checked, not that the caller should guess a different spelling. Use
`refresh: true` deliberately to recheck metadata and invalidate cached values;
it does not bypass provider rate limits. Check each source's `freshness` and
retry time before concluding that an empty list proves absence.

The always-on prompt block teaches the reference syntax and the login ladder
(reuse a session, sign in with the saved login and `/otp`, enroll your own 2FA,
read email or SMS codes through connectors, create accounts with generated
passwords when the task allows it, solve CAPTCHAs). Playbooks live in the
bundled `secrets` skill.

The retired `variable_set_*` and `environment_*` tools are no longer offered.

### Deleting items

An agent often asks a person for a password with a secret question, passes
the reference to a tool that keeps its own copy, and then has no use for the
saved one. `secret_delete` archives an item, as it always did. With
`erase: true` it erases such an item for good instead, so the product can
promise the person that the password is gone. Erasing is never inferred: a
call without `erase` only archives, and chats still on an earlier tool list
cannot pass it. With `erase: true`, an item is erased only when all of these
hold, and archived otherwise:

- this chat created it, through a secret question or `secret_save`;
- it is still in the hosted vault it was created in, and nobody moved or
  copied it since (a copy by this chat, another chat or a person, also into a
  connected vault, counts);
- nobody else changed it since: a person's edit, another chat's
  `secret_save` or secret question, a restored version or a rename all count;
- nothing outside this chat used it since: another chat (child chats
  included) resolving or reading it, a Site, a shared service connection, a
  person's own reference or a person revealing the value on the item's page;
- no reference to it was stored for later use: saving one in a credential
  profile (this chat's or the workspace's), a schedule or event trigger
  (also, best effort, when a failed edit restores its previous version), or an app sync
  counts. These match by item id or by any name in the reference, so they
  can make a same-named item archive-only too, never the other way round.
  Just before erasing, the erase also reads the references to the item that
  this workspace stored in those places since it was created (deleted
  schedules excepted), so ones saved by an earlier Opengeni release, for
  example during a rolling update or after a rollback, count too. If that
  read fails or takes too long, the item is archived.
  References written into hand-off text (messages, goals, task notes,
  Knowledge, Skills, artifacts, Site files) are not uses until something
  resolves them;
- it is not archived. Archive first and the item can no longer be erased
  here; the result says "… is already archived" and a person can delete it
  permanently.

The result says which happened: `{ "erased": true, "note": … }` or
`{ "archived": true, "restoreHint": … }`, whose hint begins "… was archived,
not erased:" when erase was asked for and refused. A use racing an erase
either loses its value (refused as `not_found`) or turns the erase into an
archive; a person's edit, move, copy or archive that waited for an erase
finds the item gone (`vault_item_not_found`) and writes nothing. Items saved
before this rule (migration 2060) are only ever archived. People keep the two
steps: archive, then delete permanently from the archived items.

Connected vaults never erase, with or without `erase`. In 1Password and
Bitwarden (or Vaultwarden), `secret_delete` uses the provider's own Archive,
or Trash where Bitwarden's Archive is unavailable; Proton Pass moves items to
Trash; Keeper has no removal Opengeni can undo, so it refuses. A person
restores those items in the provider. Secret questions always save into
hosted vaults.

## Providers

**1Password.** Install a service-account token with
`POST /v1/workspaces/:workspaceId/connections/1password/install`, then link
vaults with `POST /v1/workspaces/:workspaceId/vaults/link` (read-only or
read-write) or create a managed vault with
`POST /v1/workspaces/:workspaceId/connections/:connectionId/managed-vaults`.

- Managed creation checks the exact local link policy before creating upstream:
  name conflicts, quota and authority refusals leave no upstream vault. The
  preflight reserves nothing, so a racing change may still refuse the link.
  If creation succeeded but a later step fails, the error carries
  `details.created: true`, `connectionId`, `externalVaultId`, and `linked`
  (true, false for a known refusal, null when the link outcome is uncertain),
  plus `vaultId` when known. Link that existing vault under an available name,
  or refresh its existing link; do not create it again. A failed optional group
  grant still links the created vault and reports `groupGrantConfirmed: false`;
  check sharing in 1Password. Neither failure triggers automatic retries or
  upstream deletion. If the create itself has an unknown outcome, inspect the
  provider vault list first; a lost response cannot guarantee exactly-once creation.
- A connection belongs to one person (Only me), the workspace or the
  organization, and the vaults linked through it carry the same owner. In the
  web app, Settings › Secrets lists each connection under 1Password; its page
  links more vaults, replaces the token and disconnects it.
- `GET /connections/1password/service-accounts` lists the connections the
  caller can see (never their tokens), with `canManage` when the caller could
  have installed them.
- `PUT /connections/:connectionId/1password/token` checks a new token and
  stores it on the same connection, so linked vaults keep their links and sync
  again. A token for a different 1Password account is refused with
  `provider_conflict`.
- `DELETE /connections/:connectionId/1password` unlinks the vaults linked
  through the connection that this workspace reaches, and revokes it. Nothing
  is deleted in 1Password. `DELETE /connections/:connectionId` does the same
  for a 1Password connection when the caller may also manage its vaults, and
  otherwise only revokes it. Removing an organization's connection needs
  organization administration on both. If a vault is linked at the same moment,
  the call answers 409 and changes nothing; send it again.
- Opengeni mirrors item metadata, including a username display hint when the
  provider already has it in its inventory. This hint is encrypted with the
  existing vault envelope key, bounded to 1,024 characters (empty or longer hints are
  omitted), and cleared when the provider stops reporting it. Old providers
  may omit it. Passwords and other field values are fetched live and cached per
  attempt for at most 60 seconds, with at most 50 provider reads per attempt.
- Edits in a read-write linked vault are written to 1Password first, then the
  mirror refreshes. A changed item returns `provider_conflict`.
- Items added or changed straight in 1Password show up without pressing Sync:
  agent search and opening the vault in the app refresh a linked vault's mirror
  when it is more than 10 minutes old, and a reference that finds nothing
  refreshes mirrors more than 2 minutes old and looks again. A refresh costs one
  `vaults.list` call and lists items only when the vault changed; a vault that
  failed to sync is retried at most once per period, and a rate limit is waited
  out.
- Concurrent refreshes compare the cache epoch captured before provider I/O.
  Mirror and status/freshness settle together; a late result cannot overwrite
  another completed refresh, even an unchanged check or a failure. The first
  settlement wins without comparing opaque provider versions. A superseded
  refresh does not retry automatically; subsequent checks use the settled state.
- A personal (Only me) connection's token is used for its owner in every
  workspace their Only-me vaults reach, and an organization connection serves
  its organization vaults in every workspace they are available in, whichever
  workspace the token was added in.
- A per-connection budget follows the plan tier (Family 1,000, Teams 5,000,
  Business 50,000 reads a day). Rate limits set the vault's sync status to
  `rate_limited` with a retry time; expired tokens show `auth_expired`.
- The SDK lives in `packages/vaults-onepassword` and is only loaded by the API
  and worker. Their images keep `@1password/sdk` as an installed package
  rather than bundling it, because its core loads a WASM file from beside its
  own module.
- Copying between hosted and linked vaults is supported when the destination
  can create the item type. Moving additionally requires recoverable removal
  at the source. Provider field-history restoration is not offered, and file
  fields are written only where the provider stores files. Provider removal
  never means permanent deletion.
  Moves are not atomic across providers; see the [source-version check and
  recovery guidance](external-vaults.md#moving-and-copying).
- A connected vault's archived items stay in its mirror, marked archived, and
  are listed with `includeArchived=true` (`1` and `yes` work too). Which
  items count as archived is the provider's: shared by everyone in 1Password,
  per person in Bitwarden (see
  [Bitwarden and Vaultwarden](external-vaults.md#bitwarden-and-vaultwarden)).

**Host provider (embedders).** Products that embed Opengeni can supply a
`vaultProvider` implementing `VaultProvider` from `@opengeni/vaults`; link its
vaults with `provider: "host"`. This replaces the removed `sandboxSecrets` port.
See [embedding.md](embedding.md).

**Additional providers and remote hosts.** Proton Pass, Keeper Secrets Manager,
Bitwarden Password Manager (including Vaultwarden), and generic
remote vaults use the same native ownership, references and discovery. Their
write capabilities differ; a connected vault is not automatically fully
editable. See [external-vaults.md](external-vaults.md) for setup, the supported
operations, freshness, and the distinction from renewable run credentials.

**Remote vaults (signed protocol).** A password manager can also be served
from the customer's own server over `opengeni.vault.v1`: Opengeni signs each
request (`OpenGeni-Signature` over the exact body) with the connection's
secret, and the server signs its response with a key derived from the same
secret. Embedders build the server with `createExternalVaultReceiver` from
`@opengeni/sdk/external-vault-receiver` (server-only). It checks the
signature, request age and replay, then calls the host's `authorize` to map
Opengeni's account, workspace and user to its own tenant and user on every
request; a valid signature alone authorizes nothing. Writes are claimed in a
caller-owned durable store under their idempotency key and never retried; an
uncertain write returns `provider_outcome_unknown`. Listings carry metadata
only, in bounded pages from one snapshot. The ask card saves answers
into Opengeni-hosted vaults, or for Only me into the connected vault the
person chose for new secrets.

For local development, `OPENGENI_ONEPASSWORD_FAKE_TOKENS=1` enables the
in-memory fake provider tokens `ops_fake_healthy` and `ops_fake_sync_error`.
Managed runtimes refuse to start with it set.

## Removing secrets from stored history

A secret that already reached a session's stored history (pasted into a
message, printed by a command, or resolved into a hand-off before references
were kept) stays there until it is removed. A workspace admin, or the owner of
a Personal workspace, removes it with
`POST /v1/workspaces/:workspaceId/secret-redactions`:

```json
{
  "sessionIds": ["…"],
  "includeDescendants": true,
  "match": { "reference": "Vault/Item/field" },
  "dryRun": true
}
```

- `match` is either a vault reference, written with or without its braces,
  or built-in patterns:
  `{ "patterns": [{ "kind": "url_password", "hosts": ["db.example.com"] }, { "kind": "github_token" }] }`.
  `url_password` finds the password in `scheme://user:password@host` URLs, for
  every host or only the hosts named; `github_token` finds GitHub token
  shapes, including one inside a longer URL password. Both use the scrub's own matcher
  (`packages/core/src/domain/session-secret-redaction-matchers.ts`), so a
  reference finds its value as written, trimmed, JSON-escaped,
  percent-encoded and base64.
- A reference's value is read in memory for matching only. It is never
  returned, logged or written to the audit event. The caller needs
  `workspace:admin`; a reference also needs permission to use that item
  (`secrets:use`, which workspace owners and admins hold unless a grant with
  explicit permissions leaves it out). A value shorter than 8 characters (not
  counting surrounding whitespace) answers 422, so a
  run can never rewrite everything; so does a value holding `[redacted: …]`
  text, since that part may be a kept marker.
  Every named session (and descendant) must be one the caller may change; one
  that is not answers 404.
- Each match becomes `[redacted: <reference or kind>]`, for example
  `[redacted: secret:Vault/Item/field]` or `[redacted: url_password]`. The
  marker names the reference without its braces, so it can never resolve back
  into the value. Everything else in the text stays exact.
- `dryRun: true` counts without changing anything. Running the same request
  again is safe: markers are never matched, so the second run finds nothing.
  A later run with another reference never rewrites a marker an earlier run
  wrote, even when its value appears in that marker's label. Text that only
  looks like a marker (a label the scrub never writes) is searched like any
  text; text typed exactly like a reference marker
  (`[redacted: secret:Vault/Item/field]`) is kept as is, like a real one.
  Run patterns before references for the same sessions: once a URL's
  username is replaced, `url_password` no longer recognizes that URL.
- The response has counts only, per table and per session (`rowsMatched`,
  `rowsChanged`, `matches`), the places still `pending` (below) and any
  `failures` by table and error code. A failure never stops the run; run it
  again to retry. `mirror_row_unreadable` means a search-mirror row still could
  not be decoded after the run rebuilt it from its event, so it could not be
  checked. `cell_not_rewritten` means a matched copy is still stored (it
  changed under the run, a check refused the edit, or something still refers
  to a matched content blob). For `archive_manifest_changed`, retry the scrub:
  the chat may have returned to live storage while the scrub was running.
- A session with a turn in progress is skipped (failure `session_active`):
  the turn could write the text again from memory. So is a session being
  moved to long-term storage (`session_archiving`): its export could keep the
  old copy. A dry run still counts both. Run again once it is idle or
  archived. Every write also takes the session's ordinary writer lock and
  rechecks this. Before the archive pass, every session listed as live is
  read again: one archived during the run has its archive scrubbed too, and
  one still being moved is reported as `session_archiving`.
- An applied scrub releases earlier restore copies of the selected chats for
  cleanup, even if the current chat no longer contains a match. These copies
  are not in the current manifest. A dry run leaves them alone. Independent
  backups need their own [recovery procedure](backups.md#archived-chats-need-object-storage).
  During rollout, repeat any scrub handled by an older API after the recovery
  window migration: older APIs do not release copies of a now-live chat.
- Answers of finished code calls that were
  [moved to object storage](session-storage-lifecycle.md#answers-of-finished-code-calls)
  are rewritten there, and counted as `code_call_answer_files`.
- [Old technical events](session-storage-lifecycle.md#old-technical-events) in object
  storage are rewritten the same way, and counted as `technical_event_files`.
- [Old model history](session-storage-lifecycle.md#old-model-history) in object storage
  is rewritten the same way, and counted as `model_history_files`.
- [Old tool calls](session-storage-lifecycle.md#old-tool-calls) in object storage
  are rewritten the same way, and counted as `tool_call_files`.
- [Old command output](session-storage-lifecycle.md#old-command-output) in object
  storage is rewritten the same way, and counted as `command_output_files`.
- With versioning or soft delete on, object storage keeps the old copy of every
  file the scrub rewrites. Rotate the credential, then
  [remove the old copies](backups.md#remove-old-copies-now).
- An audit event (`session.secret_history.redacted`, or
  `session.secret_history.counted` for a dry run) records the match label,
  sessions and totals, and is written even when the run stops part way
  (`outcome: "failed"`).

What is rewritten: every stored copy in the chosen sessions: the session row
(title, first message, instructions, metadata), turns (prompts, model context
and the frozen goal), timeline events and the message search mirror, model
history, pending tool calls, realtime entries and projections, model-request
snapshots and the content blobs they point to, code-mode calls, background
commands, machine inputs (scheduled ones included) and their outbox,
human-input requests, run states, command receipts, unsent composer drafts,
connector action reviews, feedback comments and context, session list
snapshots, goals and goal revisions, task notes, MCP operation results, host
export payloads and the history repair audit, and, for a session in
long-term storage, its archive bundle and transcript
(docs/session-storage-lifecycle.md, "Removing secrets from the archive").
Each table is read in bounded pages, one transaction per page, under the
caller's row-level security; a cell is rewritten only while it still holds
what was read, so a concurrent writer is never overwritten. JSON keys are
never rewritten, only string values. Content blobs are content-addressed: a
model request is redacted whole (a secret can straddle two body chunks), then
re-encoded into new blobs, and every old blob nothing refers to any more is
deleted, along with any other unreferenced blob of the session created at
least ten minutes ago (a chunk a failed earlier run left behind may hold part
of a split secret). Those deletions count in the blobs' `rowsChanged` only,
so it can be higher than `rowsMatched`. The search mirror is rebuilt from the
scrubbed events, and its `rowsChanged` counts the rows rebuilt. The patterns
scan a very large cell in windows cut at whitespace or quotes, so a long cell
is searched whole.

Goal text, goal revisions, a turn's frozen goal, task notes, the search
mirror, machine inputs, content blobs (and so the model-request snapshots
that keep their content in them), MCP results, host export payloads, the
repair audit and the archive manifest are written only through two owner
routines (1091). The cell writer re-reads each cell, checks it belongs to the
named session, and accepts only text that is the old text with spans
replaced by `[redacted: …]` markers; goal text keeps its length limit. The
guards on immutable records (goals, frozen goals, settled MCP results,
scheduled occurrences, archived sessions) let only that writer through, by a
capability row it holds for its own transaction. Their runtime grant follows
one release later, as for every new private routine
(docs/migrations-expand-contract.md); until then the response lists those
places in `pending` and still counts what it can read. Run the request again
once they are granted.

Not covered, by design or for now:

- Other sessions that copied the text: a fork or a session that received it
  in a message is its own session; name it too. `includeDescendants` follows
  child sessions up to 64 levels deep.
- Document inspection receipts stay immutable; they hold artifact
  observations, not conversation text.
- Inbox items and phone push records keep their own copies of a reply's
  first lines, a question's prompt and choices, an approval's title, a
  paused goal's reason and the agent's notifications; push records also
  copy the chat's title. The scrub does not rewrite them. Push records are
  deleted a week after they are delivered or given up on.
- Opengeni's Slack inbox keeps the text of incoming Slack messages, and a
  message the agent posts as the Opengeni Slack bot is saved with its text
  before it is sent and kept until the chat or the Slack connection is
  deleted.
- An MCP operation's `receipt_digest` is not recomputed after its result is
  rewritten, so re-settling that exact operation later reports a conflict
  instead of replaying.
- Files, artifacts, recordings, screenshots, Knowledge, workspace files,
  sandbox disks, provider-side stored responses, and logs or telemetry
  outside Opengeni's database and archive. Rotate a credential that reached
  any of these, or a model provider.

This scrub is the one way Opengeni removes a secret from stored history; new
copies are kept out by references and delivery, not by rewriting content
([Agent-visible content](#agent-visible-content)).

## HTTP API

All routes are under `/v1/workspaces/:workspaceId`.

| Route | Purpose |
|---|---|
| `GET, POST /vaults`; `GET, PATCH, DELETE /vaults/:vaultId` | Vaults |
| `GET /organization-vaults` | Every organization vault, wherever it works, for account administrators (`account:admin` and `secrets:list`). `complete` is always `true`; servers before migration 1272 could list only the ones that work in this workspace and sent `false` |
| `GET, POST /vaults/:vaultId/items`; `GET, PATCH, DELETE /vaults/:vaultId/items/:itemId` | Items |
| `POST /vaults/:vaultId/items/:itemId/restore`, `/move` | Restore an archived item; move or copy |
| `POST …/fields/:fieldId/reveal`; `GET …/fields/:fieldId/versions`; `POST …/fields/:fieldId/restore` | Plaintext, history, version restore |
| `GET, PUT /vaults/:vaultId/items/:itemId/approval`; `POST …/approval/grants/:grantId/revoke` | "Ask me each time" marks and the approvals in force |
| `PUT /sessions/:sessionId/vault-policy`; `GET /sessions/:sessionId/secrets` | Session policy and the secrets a session has used |
| `GET, PUT /credential-profile` | The workspace [credential profile](#credential-profiles): `{profile}`; `PUT` takes `{entries, gitHelper?}` and needs `secrets:write` plus `workspace:admin` (or owning the Personal workspace) |
| `GET, PUT /sessions/:sessionId/credential-profile` | A chat's own profile and its effective profile `{profile, effective}`; `PUT` needs `sessions:control` and `secrets:write` |
| `POST /connections/1password/install`; `GET /connections/1password/service-accounts`; `GET /connections/:connectionId/provider-vaults` | 1Password connections |
| `PUT /connections/:connectionId/1password/token`; `DELETE /connections/:connectionId/1password` | Replace a 1Password token; disconnect (unlinks its vaults) |
| `POST /vaults/link`; `POST /vaults/:vaultId/sync` | Provider vaults |
| `GET, POST /vault-providers/connections` | Unified connection metadata; install a first-wave provider |
| `PUT /vault-providers/connections/:connectionId/credentials` | Reconnect without changing linked vault identities |
| `POST /vault-providers/connections/:connectionId/verify` | Finish pending setup using saved credentials, without replaying a bootstrap token |
| `DELETE /vault-providers/connections/:connectionId` | Unlink locally and revoke stored access; never delete upstream items |
| `POST /secret-redactions` | Remove a secret from chosen sessions' stored history (admin or Personal owner; counts only) |

Errors use `{error, message, details?}` with the codes in `VaultErrorCode`
(`packages/contracts/src/vaults.ts`).
A writable connected vault that cannot do one particular thing (an item type,
a file, a one-time password) answers `vault_operation_unsupported` (422) with
the `operation` in `details`; `vault_read_only` (403) means it takes no writes
at all. A query the item listing cannot read answers `validation_failed`
naming each bad parameter in `details.issues`.

## Migrating from Variable Sets

Migration `0739_vaults.sql` (maintenance mode) runs in one transaction:

1. Every active Variable Set becomes a vault with the same ID and owner, and
   every variable becomes an `api_key` item with the same ID and
   byte-identical ciphertext. Names that are not valid vault names are cleaned
   up and keep the old name as an alias, so `{{secret:OLD_NAME}}` still works.
   The copy checks itself and aborts on any mismatch.
2. Protected-fill site authentication is removed (only provider-managed
   site-auth connections remain).
3. Variable values are deleted, and variable names are scrubbed from persisted
   sandbox env in session envelopes and lease resume state.

The old set tables are inert: nothing reads or writes them, and a later
contract migration drops them. The Variable Set routes, request and response
fields, SDK methods and settings page are gone, and the retired
`variable-sets:*` and `environments:*` permissions were rewritten to the
matching `secrets:*` permissions.

Anything that read a set's variables from the environment must now reference
them explicitly.
