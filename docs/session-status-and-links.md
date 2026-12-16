# Session status, Linked items and report-back

Owner doc for a chat's status line (Working, Waiting on a person, Done,
Failed), its Linked items and their live status, and waking a chat when a
linked pull request merges. The code is the authority:
`packages/contracts/src/session-links.ts`,
`packages/core/src/domain/session-links.ts`,
`apps/api/src/mcp/session-coordination-tools.ts`,
`apps/api/src/integrations/session-link-status.ts`,
`apps/api/src/routes/session-links.ts` and
`packages/react/src/app/components/session/linked-panel.tsx`.

Everything here is general: it works for any agent and any kind of work. There
are no fixed stages and no knowledge of deploy pipelines.

The agent tools `set_waiting_on`, `session_links_add` and
`session_links_remove` belong to the agent's Goals capability and need
`sessions:control`; agents without Goals still show waits from questions and
approvals, and pull requests they open are still linked.

## Status

The chat header and the session list show one status:

| Status | When |
| --- | --- |
| Working | A turn is running. |
| Waiting on <person> | The chat waits on someone (below). "Waiting on you" when it is the viewer. |
| Done | Idle with nothing pending. |
| Failed | The last turn failed. |

Queued, recovering, paused, limit and archived states keep their existing labels.

`Session.waitingOn` (`{ source, person, subjectId, reason, since }`, null when
nobody is waited on) is derived on read:

- `source: "input"`: the chat has an open approval or question
  (`requires_action`). The person is the one the turn works for
  (`initiatingHumanSubjectId`). `reason` says what the pause asks, from its
  card: the first undecided approval's display title (or its tool name as
  words) with its connector and account, plus "(+N more)", or the newest
  question's first prompt (`packages/db/src/session-input-wait-reason.ts`).
  A later pause of the same turn that names its remaining approvals without
  display keeps the title the call first showed. It clears when they answer,
  approve or the turn moves on, exactly as `requires_action` does
  (see [human-input.md](human-input.md)).
- `source: "agent"`: the agent called `set_waiting_on` with a person (a
  workspace member, matched by name or email, or any free-text name) and a
  short reason. It shows only while the chat is idle after the turn that set
  it; the next turn (a reply, an automation, a wake) clears it on its own, and
  the agent can clear it early with `set_waiting_on` and no person.

Changes publish `session.waiting_on.changed`, so open chats refresh at once.

## Linked items

The Linked tab in the chat's side panel lists what the chat works on: issues,
pull requests, Slack threads, App records and any URL (at most 30).
In the app, the chat's GitHub pull request gets its own **PR** tab (below)
and Linked, in the dock's menu, lists the rest, including other pull
requests; it appears only when something else is linked.

- The agent adds items with `session_links_add` (`url`, optional `title`) and
  removes them with `session_links_remove`. People with `sessions:control`
  can remove items from the panel, and the HTTP API
  (`GET/POST /v1/workspaces/:ws/sessions/:id/links`,
  `DELETE .../links/:linkId`) does both.
- A pull request the chat opens through the GitHub tools is added by itself,
  and so is one it opens with `gh` (or another client) in the sandbox through
  Your GitHub: the sandbox's GitHub gateway sees GitHub accept the create
  (`POST /repos/:owner/:repo/pulls`, or the `createPullRequest` GraphQL
  mutation) and links the returned pull request (`addedBy: "automatic"`).
  Linking is best effort and never changes what GitHub returned.
- Adding a URL that is already linked updates its title instead of adding it
  twice. Changes publish `session.links.changed`.

Each item shows its live status where the deployment can read it, re-read when
the list changes and every minute while the chat is open (cached for 30
seconds on the server; an explicit refresh re-reads an item at most every 5
seconds):

| Item | Live status |
| --- | --- |
| GitHub pull request | Open, draft, merged or closed; checks (passing, failing, running); review (approved, changes requested, review requested). |
| GitHub issue | Open or done. |
| Linear issue | Its state (open, done or closed, with the state's name), assignee and title. |
| Slack thread | Its title or first message, the number of replies and when the last reply came. |
| Anything else | Title only. |

GitHub status is read through the workspace's GitHub App installation for the
repository's owner, and only for repositories the workspace chose for that
installation; that choice is checked on every read. Where the app can't read
the repository (or the workspace has no GitHub app), it is read as the viewer
through their own GitHub connection (Your GitHub,
[personal-github.md](personal-github.md)), only for repositories they allowed
Opengeni to use, and cached for that viewer alone: someone else opening the
chat sees it only through their own connection. An item the deployment
cannot read shows its title only; reading never fails the list.

Linear issues and Slack threads are read as the viewer, through the viewer's
own Linear or Slack connection (`get_issue`, `slack_read_thread`), or one the
workspace shares; never through another person's own connection. The read
goes through the same tool gateway as the viewer's own calls, so the
connection's tool permissions apply (a tool set to Ask first or Block isn't
read). Status is cached per viewer for two minutes (an explicit refresh
re-reads it); each read stops after 6 seconds, and one that found nothing is
tried again after 10 seconds. A viewer without a
connection sees the title and a quiet **Connect Linear** or **Connect Slack**
link (`connect` on the link, `{ name, capabilityId }`), only where the
workspace offers that connector. Only signed-in people read live status this
way; service and API-key callers get titles for these links.

## Report back when a pull request merges

`session_links_add` accepts `wakeWhen: "merged"` (the linked pull request is
merged) or `wakeWhen: "release_published"` (its repository publishes a
release). It creates a one-time event automation on this chat through the same
path as `scheduled_tasks_create` (see
[design/automations-and-events.md](design/automations-and-events.md)), with
conditions on the repository (GitHub's own spelling of `owner/name`), the pull
request number and `merged = true`. Merges made through Opengeni's own GitHub
App count too. Asking again for the same wake reuses the pending automation,
and a pull request that is already merged or closed gets no wake
(`wakeNotSet` says to report back now).

When the event arrives the chat wakes with a short prompt asking it to report
back where the work started and finish any planned follow-up. If the chat
started in a Slack thread, a one-time event automation's wake (such as these)
reopens the thread delivery from the wake, so the woken answer posts back in
that thread (only the woken run's messages, not what happened in the chat
meanwhile). If the thread is still delivering an earlier answer, it stays
open after that answer for the woken one, then settles as usual. Recurring event automations into the chat
leave the thread alone.

`wakeWhen` needs automations with event triggers in the chat (otherwise the
tool refuses it) and either the workspace's GitHub app able to read the
repository, with a GitHub event source the chat's owner can use (a workspace
has at most one, so the wake uses it), or the chat's person's own GitHub
connection able to read it. In that second case (also when the app reads the
repository but the workspace has no GitHub event source) the wake uses their
"GitHub (your connection)" event source (kind `github_personal`, private to
them, added on first use; migrations `1533` to `1536`): it reads the pull
request, and the repository's releases, with their connection every two
minutes while the automation waits, and fires once for a merge or release
from shortly before the wake was set up on (so up to two minutes after it
happens). It reads the 25 newest pull requests and 10 newest repositories its
automations name; a repository that fails to read is retried without holding
up the others. Otherwise,
or for a link that is not a GitHub pull request, the link is added and the
result says why no wake was set (`wakeNotSet`).

## Workbench

When the chat has a linked GitHub pull request, the side panel opens a **PR**
tab with the essentials: the title, one line with its state, repository and
number, branches and checks, one action (**Merge**, or **View on GitHub**) and
a menu for Description, Discussion, Commits, Checks and removing the link. The
body is its Changes. It reads
`GET /v1/workspaces/:ws/sessions/:id/links/:linkId/pull-request`
(`sessions:read`, `?fresh=true` to re-read) through the workspace GitHub App,
then the viewer's own GitHub, like the live status. `pullRequest` is null
where neither can read it, and the tab then shows the link only; a failed
GitHub read answers 502 and the tab offers Retry. Lists are one GitHub page
(100) each, and patch text is capped per pull request.
**Merge** asks the agent to merge it with its own GitHub tools, so the
connection's Can use and approval settings apply; it shows only to people who
can message the chat.

The Changes tab draws one collapsible header per file (unified or split
diff); this applies to every embedder of the workbench. When the chat has an open linked pull request it shows **View on
GitHub**; when there are changes but no open pull request and the viewer can
message the chat it shows **Open PR**, which asks the agent to open one with
its own GitHub tools and permissions. Embedders control both with the
`pullRequest` and `onOpenPullRequest` props
([embedding-workbench.md](embedding-workbench.md)).

## Self-hosted limits

- Live GitHub status and merge wakes use the GitHub app
  ([github-app.md](github-app.md)) installed on the repository's owner, with
  its webhooks reaching the deployment. Without it they use the viewer's (for
  a wake, the chat's person's) own GitHub connection, which needs Your GitHub
  configured (`OPENGENI_GITHUB_PERSONAL_OAUTH_ENABLED` and its OAuth app,
  [personal-github.md](personal-github.md)) and the repository allowed in it.
  With neither, items show titles only and `wakeWhen` adds the link without a
  wake (`wakeNotSet`). A wake through the person's connection polls, so it
  can fire up to two minutes late, and stops if they disconnect (its
  automation is blocked with a reconnect reason).
- Live Linear and Slack status needs the Linear and Slack connectors in the
  deployment's catalog and the viewer connected to them. A Slack MCP server
  whose results don't include the thread's messages leaves the thread
  title-only. App records show their title only.
- A pull request opened with `gh` in the sandbox is added automatically only
  when it goes through Your GitHub; one opened with another token (for
  example a token the sandbox brings itself) is not, and the agent adds it
  with `session_links_add`.
