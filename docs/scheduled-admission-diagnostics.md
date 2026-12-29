# Scheduled admission diagnostics

Connection-account selection refusals are terminal failed scheduled-run receipts
under the same producer identity. `admissionDiagnostic` contains typed reasons
and selected account identifiers, not credentials or accepted execution. These
rows cannot acquire a session or execution snapshot or become runnable.
Reconnection affects a new occurrence, not an already-refused occurrence.

Migration `0534_scheduled_admission_diagnostics.sql` adds this diagnostic-only
path; ordinary accepted-run checks stay unchanged. Its trigger replacements
require the scheduled authority and owner triggers from migrations 0275 and 0478.
Historical migration fixtures that deliberately withhold those prerequisites
must replay this migration after them, just like an ordered production upgrade.

The person's own GitHub account is refused the same way, with server
`github:personal`, no connection id and the reason `account_inactive` (no active
account of theirs matches the schedule's repositories) or
`selection_unavailable` (what they chose no longer covers what the schedule
uses). Admission reads this from the database, never from GitHub, so an outage
there doesn't refuse a run.

The worker records a refusal only for the exact active task revision and digest.
An existing receipt wins concurrent delivery: refused occurrences remain refused,
and accepted occurrences retain their existing recovery path. A diagnostic row
does not create a session, consume an execution grant, or authorize mutation replay.

The diagnostic schema accepts only bounded server identifiers, selected connection
UUIDs, and enumerated reasons. It does not copy raw exception text or inspect
accounts outside the caller's authorized inventory. An unavailable account cannot
always be distinguished from an invisible one; the receipt preserves that boundary.

## Admission refusals

Every other occurrence the scheduler refuses before accepting execution is a
run receipt too (migration `0539_scheduled_admission_refusals.sql`, rolling),
never an activity retried to exhaustion with no run and never a silently
dropped occurrence. The run carries `admissionRefusal`
(`{ "version": 1, "reason", "retryable" }`) with `error` equal to `reason`:

| Reason | Retryable | Run status | Meaning |
| --- | --- | --- | --- |
| `scheduled_authority_unavailable` | no | `failed` | The frozen owner/causal-human authority cannot be proven (owner without revision authority, user-scoped personal resource or xAI without a causal human, disagreeing humans, source schedule without its owner). |
| `machine_target_unavailable` | no | `failed` | The Connected Machine target or its enrollment is gone, or a self-hosted task names no machine. |
| `variable_set_unavailable` | no | `failed` | Legacy only: a task created before the vault migration still names a Variable Set that is no longer visible to its authority. Clear the task's set (vaults need no attachment). |
| `rig_version_unavailable` | no | `failed` | The Sandbox Environment has no active version. |
| `scheduled_target_chat_unavailable` | no | `failed` | The schedule's owner can't use the chat it runs in: it is another person's Only me chat, or its Sandbox Environment is gone or out of the owner's reach. The receipt doesn't say which, and names nothing about the chat (migration `2310_scheduled_target_chat_unavailable_refusal.sql`, rolling). |
| `machine_enrollment_inactive` | yes | `skipped` | The machine's enrollment is not active right now. |
| `scheduled_slack_authority_unavailable` | no | `failed` | The schedule's Slack bot was revoked, needs to be reconnected, or isn't available to the workspace. Reconnecting the same bot fixes it (migration `2314_scheduled_slack_authority_unavailable_refusal.sql`, rolling). |
| `scheduled_model_unavailable` | no | `failed` | The model the task or its chat names is not available. |
| `scheduled_model_unavailable` | yes | `skipped` | The task names no model and no model provider is ready to use. |
| `insufficient_credits`, `monthly_model_cost_limit`, `monthly_agent_run_limit` | yes | `skipped` | Billing admission refused this occurrence. |

A terminal refusal repeats for every occurrence until the task or the resource
it names changes. A retryable one skips only this occurrence; a later
occurrence (or a manual trigger) is admitted normally once the condition
clears. The receipt is keyed by the occurrence's producer identity, so a
redelivered activity replays it and an occurrence never gets two runs. It
carries no accepted execution, session, or raw exception text (the worker only
logs the detail). A paused or deleted task still refuses without a run, since
no occurrence is due.

If dispatch of a scheduled or event occurrence exhausts Temporal's existing
retries before a run was recorded, the fire workflow writes an immutable failed
receipt with `scheduled_dispatch_exhausted` and then fails as before. It never
copies the exception or retries dispatch again. A receipt already committed for
that producer wins. Later occurrences can still run; an automation with an owner
gets an inbox notice on the first such failure in an episode, without pausing it.

## Blocked schedules

A schedule never stays stuck without its owner knowing. The API's scheduled-task
lifecycle pump reviews each schedule's newest settled scheduled run once
(migration `0792_scheduled_task_blocker_reviews.sql`, rolling; manual runs and
runs from before the last edit or resume do not count):

- When no later run can start until a person acts, the schedule pauses itself
  in the same pass (Temporal follows through the schedule outbox) and its owner
  gets one inbox/phone notice naming the schedule, the reason and what would
  unblock it. That covers a pinned connected account or the owner's own GitHub
  account that can no longer be used (`admissionDiagnostic`), any non-retryable refusal above, a paused chat
  (`scheduled_session_paused`), a chat that ended or no longer exists
  (`session_cancelled` outside new-chat-per-run mode,
  `scheduled_target_session_unavailable`), an unavailable model that the task
  or its chat names, an agent
  that was deleted or became Only me where the run isn't its owner's Only me
  chat (`scheduled_agent_unavailable`, on a fresh start or a recovered run),
  and an owner
  whose saved access no longer holds: the database admission or claim fence
  refused the run because the organization membership revision the task
  revision was saved under changed (`scheduled_run_authority_proof_rejected`,
  `scheduled_causal_membership_changed`). Saving the schedule again approves it
  with the owner's current access. An owner who left the workspace or the
  organization can never save it again, so the notice and the schedule's
  Automations page also say that someone else can set it up as theirs or
  delete it. The confirmations for suspending a member, removing them from the
  organization and removing them from a workspace say that schedules they own
  stop running.
  `scheduled_target_chat_unavailable` and
  `scheduled_slack_authority_unavailable` are the exceptions: the worker tells
  the owner as it records the run, and the schedule stays on.
- When three runs in a row failed because the organization needs a verified
  card (turn failure code `sandbox_card_required`, never the message text) and
  the organization has used up its card-free sandbox time, the automation
  pauses itself, whether a schedule or an event starts it. The one notice asks
  for a card and then a resume. The used-up time is read when the automation
  is about to pause; if it can't be read, or a card was verified meanwhile, the
  automation stays on. A success or any other outcome starts the count again,
  and so does a resume. Nothing resumes by itself, and events that arrive while
  it is paused are not handled later.
- When runs fail or are skipped for a reason that may clear by itself (a busy
  chat, a paused workspace, a retryable refusal, a failed turn), the owner is
  told once and the schedule keeps running. Only a schedule that runs at least
  hourly waits for three such runs in a row; a daily, weekly or one-time
  schedule, and a schedule's last run before its end, tell at the first one.

Each pass reviews up to 32 schedules, the ones reviewed longest ago first, and
leaves out the runs the review itself ignores (`chain_limit`,
`duplicate_agent_run`, `owner_only_event`). A schedule listed again therefore
goes to the back, and schedules whose newest run is not a blocker can never
keep a blocked schedule from being reviewed (migration
`2054_scheduled_task_blocker_inventory_fair.sql`, rolling).

An organization membership's authorization revision advances only when
something about the member's access changes (a different role, suspension,
reactivation, offboarding, narrowed workspace permissions). Setting a member's
role to the role they already hold leaves it alone (migration
`0995_membership_same_role_keeps_authority.sql`), so it no longer stops every
schedule they saved.

Every occurrence settles. A Pause of the target chat or of the workspace
refuses the occurrence under every overlap policy, not only `skip`: queued
behind the Pause it could neither run nor settle, so no review would ever see
it. A run that would start a new chat checks the workspace Pause before
creating one. A paused chat is the schedule's own blocker (it pauses itself);
a paused workspace (`scheduled_workspace_paused`) is not, so the schedule keeps
its place and runs again once the workspace is resumed.

Retiring an exhausted schedule waits for the review of its newest scheduled
run, so a failed last run is still told. A notice already sent stays with the
retired schedule and is withdrawn when a person resumes or deletes it.

The notice is a `session.notification.posted` event with key
`schedule-<task id>` on the blocked run's chat, else the chat the schedule runs
in, else its most recent run's chat. It is withdrawn when a later run succeeds or
a person resumes, pauses or deletes the schedule. `GET /scheduled-tasks` and
`GET /scheduled-tasks/:id` return the current `blocker` (`state` `paused` or
`notified`, `reason`, `message`, `runId`, `since`), and the schedule page shows it.

A run also fails when a tool server its chat needs refuses access (HTTP 401 or
403) before the model starts. A server the customer attached gives that turn
the code `mcp_server_access_refused`, so the notice says so; the turn isn't
retried, and the schedule keeps running. When that server's URL holds a
credential, the turn has the same code but no server text.

The text says in plain words what stopped the run and what to do, from the
refusal or the failed turn's recorded code (`turn_failure`); only a failure
without a wording points to the run. For an event run it also says that the
event isn't tried again. Every API process delivers pending notices, so a
notice is taken and its event written in one transaction: it is posted once,
and one whose text changed meanwhile waits for its own delivery. An agent's or
schedule's notice reaches the phones of a person who has agent notifications
on for that phone; the inbox item is there either way.

### Owner notices

An automation whose runs were all refused before their chats started (a pull
request reviewer refused on its first run) has no chat for the notice. Its
owner is told instead by a chat-less inbox notice linking to the automation
(migration `1562_scheduled_task_blocker_inbox_notices.sql`): one per blocked
episode, resolved when the review clears, a chat notice takes over, or the
automation is deleted. A trigger on `scheduled_task_blocker_reviews` opens it
through `opengeni_private.sync_scheduled_task_blocker_inbox_notice_v1`, whose
runtime EXECUTE was withheld for one release (rolling safety) and is granted
by `1571_scheduled_task_blocker_inbox_notices_grant.sql`.

### Refused pull request runs

When a GitHub pull request event (a pull request, its review, review comment
or comment) starts a run that is refused or fails before its chat starts, the
worker also says so on that pull request: one short comment through the
workspace's GitHub App naming the automation (only when it and its chat are
shared and within its owner's reach, quoted as code so it can't mention or
link), why in plain words (billing causes only as "a usage limit"), and that
its owner can see why in Opengeni
(`apps/worker/src/scheduled-refusal-pr-comments.ts`). The pull request is
trusted only as an event run's repositories are: the allowlist must offer its
repository through one of the workspace's installations and GitHub must
resolve its name to the same id. Test events never comment. A hidden marker
on the App's comments keeps it to one comment per pull request and cause
within 24 hours, and a transaction advisory lock per pull request and cause
keeps concurrent refusals from both posting. It is best effort: dispatch
doesn't wait for it, and it never changes the run. A run whose dispatch
activity fails outright, rather than being refused, doesn't comment.

Agents cover what the platform cannot see, a run that starts but cannot do its
job: each new scheduled occurrence tells the agent to try to fix a blocker,
otherwise notify the owner once under the same `schedule-<task id>` key, and
pause the schedule when no later occurrence can succeed. Already delivered
occurrences keep their original text.
