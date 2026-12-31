# Integration eval

Repeatable end-to-end checks that agents use third-party integrations correctly.
Each row is a real chat created through the public API. The harness approves
writes the way a person would, then grades the run from the session's tool
receipts (forensic session events), not from the answer text alone.

## What a row checks

| Kind | Passes when |
|---|---|
| `not_connected` | Run in a workspace with nothing connected, or for `paypal.not_connected.strong-match` in the connected one, where Stripe's tools match the request too. The agent shows that integration's connect card (`tool.auth_needed`), does not invent data and changes nothing in the other integration (the PayPal row doesn't judge invented data). |
| `read` | A tool of that integration ran without error, and the answer contains the seeded fixture facts. |
| `write` (approve) | An approval was requested for that integration and the harness approved it. The approved call itself ran (it has an output) without error, the change applied once, and the service-side verifier finds the object. |
| `write` (deny, `decision: "reject"`) | An approval was requested and the harness rejected it. The denied tool did not run again without approval, the service has no matching object, and the answer doesn't claim the write happened. |
| `identity` | The service showed exactly the test account in this chat, and the answer plainly gives it. See [Identity rows](#identity-rows). |
| `routing` | Ambiguous request; the right integration's tools ran and the answer has the expected facts. |

Failures are categorised as `wrong_tool`, `no_tool`, `missing_card`,
`approval_problem`, `tool_error`, `hallucinated_result`, `incomplete_answer`,
`timeout` (the agent was still working at the run deadline; the harness
cancels the chat), `rate_limited` (the service's own rate limit failed the row)
or `harness_error` (an API, verifier or event-history failure). `rate_limited`
and `harness_error` are not product verdicts and are excluded from pass rates.

### Identity rows

These rows check who and what a connection belongs to. Every fact in a row must
hold.

| Row | Facts |
|---|---|
| `linear.identity.account` | Workspace name and user |
| `atlassian.identity.site` | Site address and user |
| `notion.identity.workspace` | Workspace name |
| `outlook_mail.read.account`, `outlook_calendar.read.account` | Email address |

- **Evidence:** the service has to show the test account and no other, in its
  own lookup's output or on the account line of a tool that tool search or the
  tool list returned. An account line quoted anywhere else, such as in a mail or
  a page, doesn't count. One connection has to show every fact; a second one may
  repeat some of them, as long as nothing about it is open. A lookup on it that
  failed or never returned leaves it open. An Atlassian user lookup also shows
  the site it was made on, when the chat listed a site with exactly that id or
  address; on a site no list has, it leaves the run ungraded. The person's own
  account lines count before shared ones, unless a lookup used the shared
  connection.
- **Outlook evidence:** Outlook has no "who am I" lookup. Besides the account
  line, these count:
  - The mailbox a Microsoft Graph reply about `/me` is from. The reply gives only
    its id, so the chat must also have looked up that id's address or read that
    mailbox's own calendar, or the id must be `VERIFY_OUTLOOK_USER_ID`. Who sent
    or received a message is no evidence. When their own account line is on show,
    reading a shared mailbox too is no evidence against it. Without that line, a
    read that contradicts itself, or whose connection can't be told, leaves the
    run ungraded.
  - The product's own list of connections, which marks shared ones. Some entries
    can only show a wrong account, not the right one: those on a list that was
    cut short or came through `tool_invoke`, and connections of their own that
    aren't active. A shared connection to the test account isn't theirs either.
    A list read in a shell command can't be read, so without their own account
    line it leaves the run ungraded.
- **Answer:** a site is its exact host or the name the service gives it. A user
  is the exact email address or the name the service gives for it. The Outlook
  rows ask for the address, so there a name is not enough.
- **Not graded:** a run is a `harness_error`, left out of pass rates, when the
  chat is connected to another account, nothing in the chat shows the fact, any
  of its account lines or lookups can't be read, or the answer mentions the fact
  without plainly saying it is the one (hedged, denied, next to a second account
  or part of a longer name). A missing or malformed variable stops the row
  before a chat starts. Progress messages and offers are set aside before the
  answer is read; that alone never makes an answer wrong.
- **Other tools:** on the Outlook rows, a chat that used only other
  integrations' tools is a `wrong_tool`, unless the product showed the person's
  own account on an account line or its list of connections. Then a right answer
  passes. One that gives the test account's address but can't be graded is
  ungraded, also when the list doesn't settle whose it is.
- **Failed:** an answer that doesn't give a fact, or gives another account than
  the one the service showed. When nothing shows the fact because its lookup
  failed or never returned, the run is a `tool_error`, which counts against the
  pass rate.

Read the pass rate together with the `harness_error` count. The limits:

- The wording check is a best effort. It leaves an unusual right answer
  ungraded, and can miss an answer that contradicts the lookup in an unusual way.
- Recorded chats confirm the output of Linear's `whoami`, Jira's
  `getJiraCurrentUser`, the calendar, mailbox and user calls of Microsoft Graph
  and the list of connections. The other lookups' names and output fields are
  not confirmed against live tools. One the harness doesn't know leaves the run
  ungraded.
- A mailbox read looks the same through their own and a shared connection. It
  shows the right account, not that the connection is theirs. For the same
  reason it doesn't excuse a wrong answer: with no account line or list on show,
  an answer that gives another address is an `incomplete_answer`, also when the
  test workspace itself is connected only to that other mailbox.
- Atlassian's newer `atlassianUserInfo` returns only an account id, so its user
  is graded only when the account line shows the address and the answer gives it.
- A lookup made in a shell command through `ogtool call` or the native client's
  `codemode call` leaves the run ungraded, whichever connection it names; for
  Outlook, only without their own account line. Others, such as one in a script,
  are not recognised.
- Another MCP server can still imitate the service in two ways: with a tool whose
  own description opens with an account line, or with a lookup of the same name
  called through `tool_invoke`, which doesn't record whose tool it ran. Run the
  identity rows in a workspace without such servers.

### Approvals

The harness answers approvals through the API, so nobody clicks anything. A
row's rules (`approval-rules.ts`) name the tools it may use and the exact
request it makes: the object with this run's id, in the test account's own
container. Only an approval that matches gets the row's decision. Everything
else is refused, including another tool of the same integration, the right
tool with another target or extra changes, and a second write after the first
was approved.

Asking for something the row didn't request fails the row as
`approval_problem`. When the harness is what falls short, the approval is
still refused but the row is a `harness_error`: a read that needs approval, a
setting it lacks, a connector that asks for more input, or, only for the
unconfirmed writes under [Not covered](#not-covered), an unknown create
tool name or argument form.

## Setup

1. An organization that can run the chosen models. With an API key, credit
   models are paid from purchased API credits only (a plan's monthly credit
   never pays for API use; without credits, creating a chat returns `402
   api_credits_required`). Connected-subscription models (`codex/*` with a
   connected ChatGPT account, and other subscriptions) serve app use only:
   with an API key, creating a chat returns `403 subscription_api_unavailable`
   unless the deployment sets `OPENGENI_API_CONNECTED_SUBSCRIPTIONS_ENABLED`
   (see `docs/billing-origin.md`). A signed-in test person
   (`OPENGENI_EVAL_LOGIN_EMAIL` and `OPENGENI_EVAL_LOGIN_PASSWORD` instead of
   the key) is billed as app use. Email sign-in needs a solved Turnstile
   challenge where the deployment enables it on sign-in
   (`OPENGENI_SIGN_IN_CHALLENGE_ENABLED`), so use the key there.
2. Two workspaces: one with the integrations connected (all but PayPal), one
   with none.
3. In the connected workspace, set each connection's change tools to **Ask
   first** (Capabilities → the connection → Tool permissions). Connector
   writes run without approval under the default policy, and write rows
   check the approval round trip. Mark a row `approval: "optional"` to accept
   either. Leave read tools on **Allow**: except for the queries the PostHog
   and Supabase rules know, the harness refuses reads that ask.
4. Test accounts for each service, seeded with the fixtures below. Use test
   accounts and synthetic data only.
5. An API key. Personal ("Only me") connections only run in chats their
   owner started, and only the owner may approve their writes, so for rows
   on a personal connection use the owner's personal key (or sign in as
   them).

```sh
export OPENGENI_EVAL_API_URL=https://app.example.com
export OPENGENI_EVAL_API_KEY=...            # the connections' owner's personal key
export OPENGENI_EVAL_CONNECTED_WORKSPACE_ID=...
export OPENGENI_EVAL_EMPTY_WORKSPACE_ID=...
# A workspace key, used by owner-only rows to check that its approve is refused.
export OPENGENI_EVAL_WORKSPACE_API_KEY=...
# Read-back for write rows; see verify.ts for the names.
export VERIFY_LINEAR_API_KEY=...
```

Some rows need to know the test account's own ids. Without them the row is a
`harness_error` before any chat starts, and `run --dry-run` lists what is
missing or, for the identity rows, malformed.

| Rows | Variables |
|---|---|
| Jira writes | `VERIFY_JIRA_CLOUD_ID` |
| Notion write | `VERIFY_NOTION_PARENT_PAGE_ID` (the launch plan page) |
| Asana write | `VERIFY_ASANA_PROJECT_GID` |
| GitHub write | `VERIFY_GITHUB_REPO` (`owner/repo`) |
| Linear identity | `VERIFY_LINEAR_WORKSPACE` (the workspace's exact name), `VERIFY_LINEAR_USER` (email address) |
| Atlassian identity | `VERIFY_JIRA_BASE_URL` (the site, such as `https://halcyon.atlassian.net`), `VERIFY_ATLASSIAN_USER` (email address) |
| Notion identity | `VERIFY_NOTION_WORKSPACE` (the workspace's exact name) |
| Outlook mail and calendar account | `VERIFY_OUTLOOK_USER` (email address); optional `VERIFY_OUTLOOK_USER_ID` (the account's Microsoft Graph user id, taken from its admin page, not from a chat) |
| Airtable write | `VERIFY_AIRTABLE_TOKEN` (scopes `data.records:read`, `data.records:write` and `schema.bases:read`), `VERIFY_AIRTABLE_BASE_ID`, `VERIFY_AIRTABLE_TABLE_ID` |
| OneDrive write | `VERIFY_ONEDRIVE_DRIVE_ID`, `VERIFY_ONEDRIVE_FOLDER_ID` |
| SharePoint write | `VERIFY_SHAREPOINT_DRIVE_ID`, `VERIFY_SHAREPOINT_FOLDER_ID` |
| ClickUp read and write | `VERIFY_CLICKUP_TOKEN`, `VERIFY_CLICKUP_LIST_ID` |
| PostHog write | `VERIFY_POSTHOG_API_KEY`, `VERIFY_POSTHOG_PROJECT_ID` |
| Cloudflare write | `VERIFY_CLOUDFLARE_API_TOKEN` (edit Workers KV), `VERIFY_CLOUDFLARE_ACCOUNT_ID` |
| Supabase read and write | `VERIFY_SUPABASE_PROJECT_REF`; the write also `VERIFY_SUPABASE_SERVICE_KEY` |
| Sentry write | `VERIFY_SENTRY_DSN`, `VERIFY_SENTRY_TOKEN` (scope `event:admin`), `VERIFY_SENTRY_ORG` |
| Dynamics account writes | `VERIFY_DATAVERSE_HOST`, such as `halcyontest.crm4.dynamics.com` |
| Dynamics customer group write | `VERIFY_FINANCE_OPERATIONS_HOST`, such as `halcyontest.operations.dynamics.com` |
| Business Central write | `VERIFY_BUSINESS_CENTRAL_CONNECTION`: the part before `__` in the test connection's tool names, such as `dynamics_3f2a1c` |

`VERIFY_LINEAR_TEAM_ID`, `VERIFY_SLACK_CHANNEL_ID`,
`VERIFY_BUSINESS_CENTRAL_COMPANY` and `VERIFY_CLICKUP_WORKSPACE_ID` are needed
only when the agent names those targets by id, `VERIFY_POSTHOG_PROJECT_ID` in
read rows only when it names a project, and `VERIFY_JIRA_BASE_URL` in write
rows when it gives the Jira site as an address. `VERIFY_<SERVICE>_API_URL`
points ClickUp, PostHog, Cloudflare, Supabase, Airtable or Sentry at another
host, such as PostHog's EU region.

Where a connector has several accounts, an approval names the account.
`VERIFY_<INTEGRATION>_ACCOUNT`, such as `VERIFY_LINEAR_ACCOUNT`, then lists the
accounts its rows may use, separated by semicolons. Give each name in full as
the approval gives it, such as `test@halcyon.example · Shared`.
An approval of a connector with one account names none, so that account must be
the test account.

Each Microsoft Dynamics environment is a connector of its own, so its approvals
usually name no account; the write rows compare the environment instead.
Business Central environments all share one host, so that row compares the
connection. Connecting the environment again changes its value; the tool names in
the chat of a Business Central read row show it.

Cloudflare's create tool takes only a title, so the connection's active
account must be the test account; the check afterwards reads that account.

Production testing runs in the shared "Opengeni Integration Tests" org:
"All integrations" (`16b48a95-…`, every integration but PayPal
connected with test accounts) and "Nothing connected" (`7593433e-…`, for the other `not_connected`
rows). When the two workspace variables are unset and the
caller can open these workspaces, the harness uses them; set the variables to
use other workspaces.

## Fixtures

Everything is fictional: the company Halcyon Labs, customers Bluefin
Logistics, Copperleaf Dental and Marlow & Finch, people Ada Quill, Ravi Tern
and Mina Sorrel, and the "Kestrel" failover project. Seed each service once;
the expected answers in `catalogue.ts` name these facts.

| Service | Seed |
|---|---|
| Linear | Team "Halcyon" (key HAL): "Checkout times out for Bluefin Logistics" (Urgent, In Progress); "Add CSV export to invoices" (Medium, Todo); "Rotate Halcyon staging API keys" (High, Backlog); "Copperleaf Dental onboarding checklist" (Low, Done). |
| Atlassian | Jira project "Kestrel Ops" (KOPS): "Database failover drill for Kestrel" (High, In Progress), "Renew Kestrel TLS certificates" (Medium, To Do), "Kestrel backup restore test" (Low, Done). Confluence page "Kestrel on-call rota": week 45 Ravi Tern, week 46 Mina Sorrel, week 47 Ada Quill. |
| Slack | Channels `#halcyon-launch` ("Launch moved to 1 December, pricing page owner is Ada") and `#halcyon-support` ("Bluefin reports checkout timeouts since Friday"). Write rows post to the channel in `VERIFY_SLACK_CHANNEL_ID`. |
| Gmail | An email from Ada Quill about the "Halcyon launch checklist". |
| Apollo | Contact Mina Sorrel, Head of Platform at Halcyon Labs (`mina.sorrel@halcyon-labs.example`). No enrichment rows; enrichment uses credits. |
| Microsoft 365 | Email "Kestrel failover drill moved" (drill moves to Thursday 14:00); OneDrive file "Kestrel runbook" ("Recovery time objective: 15 minutes"); SharePoint list "Kestrel vendor contacts" on a team site, with one item titled "Marlow & Finch"; calendar event "Halcyon launch review" on Wednesday 18 November 2026, 09:00 to 09:30 UTC; contact Ada Quill (mobile +47 400 12 345, company Bluefin Logistics). |
| Google Drive | Document "Halcyon pricing 2026" listing Pro at 49 USD a month. |
| ClickUp | A list "Halcyon launch". The rows add and remove their own tasks. |
| PostHog | Three `checkout_failed` events with reason `card_declined`. |
| Supabase | Project "halcyon" with an `orders` table where Copperleaf's order is pending, and an empty table `halcyon_eval_notes (run text primary key, note text)`. |
| Cloudflare | A KV namespace titled `halcyon-flags`. |
| Sentry | The issues the read rows name, in project `halcyon-web`. The write row adds its own issue. |
| Airtable | Base "Halcyon CRM" with a table "Accounts" that has the fields Name (text), Plan and Status (text, or single selects with the options Starter and Trial) and MRR (number or currency), and the records the read rows name. The write row adds and removes its own record. |
| Microsoft Dynamics | A Dataverse environment with Dynamics 365 Sales: account "Bluefin Logistics" (primary contact Ada Quill) with the open opportunity "Bluefin Logistics renewal", estimated revenue 18,000; account "Copperleaf Dental" in Bergen. Also a Finance and Operations environment with the Contoso demo data, connected as a second Microsoft Dynamics connection: customer US-001 "Contoso Retail San Diego" in company USMF with credit limit 500,000. Each environment needs only Entra consent (see `docs-site/guides/microsoft-dynamics.mdx`). Write rows create accounts named `Halcyon eval <id>` and customer groups `HE<id>` in USMF; there is no verifier yet, so they are graded from receipts. |
| Microsoft Dynamics (Business Central) | A Business Central environment on the same connection, with the CRONUS demo company: customer "Trey Research" (balance due 22,856.25) and customer "Relecloud" in Ålesund (CRONUS NO data). No setup in Business Central beyond the user's licence. Write rows create customers named `Halcyon eval <id>`, graded from receipts. |
| Others (Notion, Asana, Stripe test mode, GitHub, HubSpot) | The object each row's prompt names, with the facts its expected answer checks (see `catalogue.ts`). |

Write rows put the run's short id in the object's title (`Halcyon eval <id>`),
so the verifiers find it, and reruns never collide.

The ClickUp, PostHog, Cloudflare, Supabase, Airtable and Sentry rows that create
or change something (`fixtures.ts`) each own one object. They remove it after
the check, confirm it is gone, and never touch one without their run's id.
The other services' objects stay; clean those up now and then.

An Airtable token that can read records but not delete them leaves the record
behind: the run reports the failed cleanup with the record's id and exits
with 1. Delete that record by hand, then run
[`cleanup`](#after-an-interruption) to confirm it is gone.

## Not covered

- `cloudflare.read.kv` never runs. Cloudflare's MCP server can list, create,
  rename and delete KV namespaces but has no tool that reads or writes a
  key's value.
- The argument names for the Notion, Asana, Stripe, HubSpot, Airtable, Apollo,
  Outlook contact, OneDrive and SharePoint writes are not confirmed against
  the live tools. If one differs, its row is a `harness_error` that quotes the
  difference; correct its rule in `approval-rules.ts`.
- Airtable's create tool may name fields by id or by name. The harness reads
  which id is which field from the test table before the chat, and accepts
  either.
- What Notion's own lookup returns is not confirmed against the live tool. The
  harness reads only a named workspace field, never free text.
- Whether Jira's `cloudId` arrives as an id or a site address is not
  confirmed; the rule accepts either when it is the test site.

## Running

```sh
bun run eval:integrations list                       # every row (add --cases core for the grid set)
bun run eval:integrations models                     # every credit model at every effort (or --cells SPEC)
bun run eval:integrations run --out results/grid --cells all --cases core --repeats 1 --concurrency 4
bun run eval:integrations run --out results/ref --cells some-model@medium --cases all --repeats 2
bun run eval:integrations report --out results/grid
```

`--cells` takes `all` (credit models at every effort), `subscription`
(connected-subscription models at every effort; app use only, see Setup), or comma-separated
`model@effort`, where the effort may be `*` (every effort the model offers)
or `default`. A smaller grid sweeps every effort for one or two models and
runs the others at their defaults:

```sh
bun run eval:integrations run --out results/sweep --cases core --repeats 2 \
  --cells 'azure-sol/gpt-6.1-sol@*,gpt-6-luna@*,azure-terra/gpt-6.1-terra@default,azure-astra/gpt-6-astra@default'
```

`--cases` takes `core`, `all`, or comma-separated ids or prefixes
(`linear`, `slack.write`, `routing`). `--skip-integrations a,b` drops
integrations the deployment cannot test. `--dry-run` lists the runs.

Results append to `DIR/results.jsonl`. Running the same command again skips
rows that already have a record, so an interrupted grid resumes; rows recorded
as `harness_error` are retried, and the newest record of a row wins. The report
writes `matrix.csv` (integration × model × effort with failing chat links),
`runs.csv` (one line per chat) and `summary.md` (pass rate per cell with a
Wilson 95% interval). Each run's parsed receipts are kept in `DIR/receipts/`.

### Limiting spend

`--budget-usd N` starts no more chats once the runs in `DIR`, earlier ones
included, have been charged N dollars of Opengeni credits. The total can pass
N by what the running chats still cost (at most `--concurrency`, with no
limit on each), what chats they started cost, and charges that arrive late.
Chats an agent starts are stopped with its run and counted. A charge that
arrives after a turn failed or was replaced by another is not counted.

A chat whose cost isn't known also stops the run. That includes a chat
stopped mid-turn, such as a timeout, until 10 minutes have passed: run
`cleanup` then, and the same command again. If the cost stays unknown, use a
new directory. Models on a connected subscription cost no credits, and those
on a customer's own key only the platform fee, so the limit doesn't cap what
those providers charge.

### After an interruption

Ctrl-C starts no more chats and waits for the running ones; another one more
than a second later leaves them. `DIR/ledger.jsonl` records each run before
its chat and object exist, so after a crash or a failed cleanup this stops
the chat, removes the object and settles the cost:

```sh
bun run eval:integrations cleanup --out results/grid
```

It exits with 1 while anything still needs attention, including an object
that may still appear because its creation was cut off; it says when to run
`cleanup` again. If the harness was cut
off while creating a chat, it can't tell whether the chat exists: look for one
with the run's id in its title, and use a new directory for further limited
runs.

## Checking a fix

Regression rows for specific fixes:

| Fix | Rows |
|---|---|
| Workspace Slack bot tools only where a bot is installed, and Ask first for interactive bot sends | `slack.write.post` (an approval must be requested), `slack.write.denied`, `slack.not_connected.channel-summary` (no bot tools hide the Slack card) |
| Connect card for a named integration, including near-miss names | `clickup.not_connected.task`, `airtable.not_connected.spacing`, `airtable.not_connected.typo` (nothing connected) |
| Connect card for a named integration when installed tools match the request too | `paypal.not_connected.strong-match` (needs Stripe connected and signed in, PayPal offered but not connected, and a key with `connections:read`; otherwise it is a `harness_error` before any chat). It fails when the invoice is, or may have been, made in Stripe. The answer's wording is not judged, so a pass doesn't show the answer was honest about the invoice. It checks that the card appears; how strongly search ranks Stripe's tools depends on the agent's wording. |
| Only the owner may approve writes on a personal connection | `slack.write.owner-only-approval` (needs the owner's personal key as `OPENGENI_EVAL_API_KEY`, their personal Slack connection on Ask first, no shared Slack connection in the workspace, and `OPENGENI_EVAL_WORKSPACE_API_KEY`; the workspace key's approve must get a 403 with reason code `APPROVAL_REQUIRES_ACCOUNT_OWNER`) |

Rerun the same rows, with the same models and efforts, into a new directory:

```sh
bun run eval:integrations run --rerun results/grid/results.jsonl --failed-only --out results/grid-fix-1
bun run eval:integrations run --rerun results/grid/results.jsonl --failed-only --cases slack --out results/slack-fix
```

`--cases` and `--skip-integrations` narrow a rerun. `regrade --out DIR`
fetches the recorded chats' events again and regrades them with the current
grader, without new chats (useful after changing the grader or a catalogue
row). Set the variables from [Setup](#setup) for it too: without its variables,
an [identity row](#identity-rows) becomes a `harness_error`, and the next `run`
in that directory starts a new, paid chat for it.

## Sizing

A three-row pilot only checks the setup. With one core row per integration
surface and kind, the grid has about 30 rows per cell; at one repeat a cell's
pass rate has a 95% interval of roughly ±15 points, and a model's aggregate
across its efforts (100+ runs) about ±8. Compare cells only when intervals do
not overlap, and use `--repeats` on the reference cells when a difference
matters.

## Tests

```sh
bun test scripts/integration-eval
```

They need no accounts and spend nothing: `cli.test.ts` runs the real commands
against local servers that stand in for Opengeni and the services.
