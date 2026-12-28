# Usage allowances

Usage allowances let a product set a workspace spending ceiling and optional
member ceilings without building its own model-usage meter. They govern actual
Opengeni credit debits, not tokens, estimated provider expense, or purchased
seat counts. The organization's credit balance and ordinary execution
authority remain separate requirements.

Allowances are separate from [task usage limits](session-usage-limits.md),
which stop one task (a root session and its descendants) at an
API-equivalent model-usage amount whatever funds it. A task stopped by its own
limit is never reported as allowance or credit exhaustion.

Start with [product integration](product-integration.md) for organization keys,
tenant-to-workspace mapping, and explicit external-member onboarding. Typed
SDK details live in the [SDK reference](../packages/sdk/README.md); the
allowance schemas live in `packages/contracts/src/usage-allowances.ts`.
Storage/counter lifecycle: `packages/db/src/usage-allowances.ts`; HTTP authority:
`apps/api/src/routes/usage-allowances.ts`.

Accounting reads frozen, content-free attribution receipts for accepted turns,
scheduled runs, and paid Knowledge queries. Source lifecycle triggers copy only
the exact tenant, source identity, and initiating human. They grant no session
access and do not rewrite existing session/usage visibility policies.

## Rollout and activation

`OPENGENI_USAGE_ALLOWANCES_ENABLED` defaults to `true`. It gates creation
and changes of allowance configuration, grants, non-null member rules and the
per-person Personal workspace limit, not reading or enforcing policies already
persisted. Setting it to `false` is an operator opt-out: those producer writes
then return HTTP 409. Authorized exact-version clear and `rule: null` recovery
writes remain available; neither operation bypasses its normal authority or
version checks.

It started as a rollout gate (apply migrations 0552–0554, upgrade every API,
control worker and turn worker, then enable producers). That precondition now
always holds: a release only runs on a database that has applied the whole
0000–0977 migration baseline, which includes 0552–0554, so no
pre-allowance consumer can still be running beside it.

The flag is not a budget-enforcement kill switch. Setting it back to false
must not make persisted policies invisible or let older consumers execute
accepted work without their allowance checks. Retain the compatible readers
and use an authorized versioned clear/rule change for policy recovery.
Migration rollout compatibility does not by itself authorize early activation.
All new allowance tables (including attribution, clear-replay and video
allocation receipts) live in `opengeni_private`, with no direct runtime grants.
The public data-schema lifecycle functions use explicit private-table references
and a pinned `pg_catalog, <data schema>, pg_temp` path. Older consumers retain
their exact table inventory; regression coverage runs the complete pre-allowance
readiness inspector/evaluator and role provisioner against the new schema.
The capability stamp remains bound to backend, transaction, data schema and
tenant even though its storage is private.

Debits and policy mutations advance an expired active window transactionally.
Switching from monthly to nonrenewing preserves settled usage in the current
window; it does not revive a stale window or reset its usage to zero.
The additive DB `getWorkspaceAllowanceState` helper returns `{ version, config }`,
including the tombstone revision when `config` is null. Existing nullable
`getWorkspaceAllowance` remains compatible. A clear with an `operationId`
replays its exact committed revision while that tombstone remains current,
bound to actor and expected version. A superseded clear replay conflicts and
cannot clear a subsequent configuration.
See [client/server compatibility](architecture.md#310-clientserver-compatibility-policy).

## PostgreSQL verification

The database suites use the existing shared fixture and its non-superuser
application/owner roles. Docker remains the default. To use an already-running
native PostgreSQL with `pgcrypto` and `vector` available, follow the shared
fixture's `OPENGENI_TEST_PG_NATIVE=1` contract in `packages/testing/src/shared-pg.ts`
(see `docs/rules/testing.md`); it builds a fingerprinted template and creates an isolated
database for each test file.

## Units and enforcement

Every amount named `includedCredits`, `credits`, `limit`, `used`, `remaining`,
or `grantsRemaining` is an integer USD micro: **1 USD = 1,000,000 micros**.
Usage responses say so in `unit: "usd_micros"` (absent from older servers,
same unit).
Use nonnegative safe integers for configured amounts; a grant must be positive.
Never pass floating-point dollars or reinterpret a credit as one token. Shares
and threshold fractions are ordinary dimensionless numbers.

Allowances are ceilings, not reservations or a second prepaid wallet:

- Actual settled credit debits consume allowance. A positive allowance does not
  purchase credits, increase the organization's balance, or bypass billing.
- Admission checks the workspace ceiling and the initiating member's ceiling
  before costly work. Model-call cost is recorded afterward; existing prepaid
  media billing retains its own debit/refund lifecycle.
- The model producer waits for response settlement and admission before its next
  paid request. Delegated Send/Steer refuses fresh work before acceptance or
  interruption; an exact committed replay remains recoverable after exhaustion.
- One call can overshoot. Parallel admitted calls can overshoot together;
  there is no aggregate overshoot bound of one call. Already incurred cost is
  not reversed. The next admission is refused once the applicable ceiling is
  exhausted.
- By default, externally funded work, including connected subscriptions and
  BYOK calls without an Opengeni credit debit, does not consume this
  allowance. Zero Opengeni credit charge does not imply zero upstream expense.
  Set `unbilledUsage: "list_price"` to count that work too (see below).
- Exhaustion does not revoke membership or read access. Preserve conversation
  history and other authorized read/export paths.

Use `fraction` to display consumption in a product. Do not estimate enforcement
from a progress bar, token count, or a provider-price comparison.

## Configuration and authority

```ts
const allowance = await og.setWorkspaceAllowance(workspaceId, {
  includedCredits: 100_000_000, // $100 of Opengeni credit debits
  period: "monthly",
  anchorDay: 1,
  memberDefault: "equal_share",
  thresholds: { workspace: [0.8, 1], member: [0.8, 1] },
  expectedVersion: 0, // initial creation only
});
```

The configuration is:

```ts
{
  includedCredits: number;
  period: "monthly" | "none";
  anchorDay?: number; // integer 1..31, UTC
  memberDefault?: "none" | "equal_share" | { share: number } | { credits: number };
  thresholds?: { workspace?: number[]; member?: number[] };
  unbilledUsage?: "ignore" | "list_price";
}
```

Monthly boundaries use UTC, not a member's or scheduled task's time zone.
`anchorDay` is clamped independently to each month's last day: day 31 means
February 28 or 29, then March 31. `"none"` has no recurring reset.
Changing the anchor does not clear active-window usage: the current accounting
key/bounds remain until its boundary, after which the new anchor applies.
Switching to `"none"` retains the active key and accumulated usage but removes
the reset time; switching back to `"monthly"` retains that usage and sets the
next monthly boundary. Always use the returned window and `resetsAt`, not a
newly computed window from the latest config alone.
Omitted `anchorDay` uses day 1; omitted `memberDefault` uses `"none"`.
Omitted workspace/member threshold lists default to `[0.8, 1]`; configured
thresholds must be greater than zero and at most one, with at most 16 values
per list.

### A limit per person for Personal workspaces

A Personal workspace belongs to one person, so the organization limits it
per person rather than per workspace: one organization setting caps what each
person spends from the organization's credits in their own Personal workspace
each calendar month (UTC). Null, the default, means no limit.

```ts
await og.updateOrganizationPrivacySettings(organizationId, {
  personalWorkspaceMonthlyCredits: 50_000_000, // $50 a person a month; null removes it
});
```

It sits with the organization's other Personal workspace choices, so the same
owners, admins and administration-capable organization keys change it; agents
never do, even with full access.
Like a workspace budget, a deployment that sets
`OPENGENI_USAGE_ALLOWANCES_ENABLED=false` refuses new limits; removing one
always works.

- It applies to a Personal workspace with no budget of its own, and acts as
  that workspace's monthly budget: reads (`/usage`, `/usage/me`) report it as
  the workspace limit with `resetsAt` at the next month, and admission refuses
  with the usual `allowance_exhausted` (`scope: "workspace"`) once it is spent.
- It meters the calendar-month counters every workspace keeps, so turning it
  on mid-month counts what the month has already spent.
- Work paid by the person's own model plans or keys spends no credits, so
  by default it never counts and never stops. Set
  `personalWorkspaceUnbilledUsage: "list_price"` to count it too (see below).
- It applies to the running month only. A past month reads without a limit:
  the organization keeps no history of the setting.
- There are no threshold notifications for it; the person sees it on their
  Usage page and in the composer's near/at-limit notice.

### Counting usage that spends no credits

`unbilledUsage` decides how model calls that debit no Opengeni credits count:
calls on a connected subscription, workspace- or organization-owned provider
keys, and models the deployment pays for (for example Amazon Bedrock) on
deployments that run without credit billing. The same rule applies whatever
pays for the call.

- `"ignore"` (the default) keeps the allowance credit-only, as described above.
- `"list_price"` counts each such call at its configured list-price estimate,
  in the same USD micros, and admits those turns against the workspace and
  member ceilings exactly like credit-funded turns. Use this when your product
  sells usage to its own customers while the model calls run on your own
  subscription or keys.

On a deployment without credit billing, live voice the deployment pays for
counts the same way: every started minute at the voice model's configured price
per minute, without margin, for the workspace and the person who owns the call.
Time in which two connections of one call overlap counts once.
Once either allowance is used up, new calls are refused and a running one ends.
A voice model without a configured price is not counted.

A call without a configured list price for its model is not counted; check
that every model your workspace can select has list pricing before relying on
the ceiling. An organization owner or admin can price a model the deployment
runs but leaves unpriced; see
[What the deployment's own unpriced models cost](model-providers.md#what-the-deployments-own-unpriced-models-cost). Credit-funded calls are always counted from their actual debit,
so one call is never counted twice.

A shared workspace sets `unbilledUsage` on its budget. A Personal workspace
without a budget of its own follows its organization:

```ts
await og.updateOrganizationPrivacySettings(organizationId, {
  personalWorkspaceUnbilledUsage: "list_price", // "ignore", the default, counts only credits
});
```

With `"list_price"`, Personal workspaces count that usage toward the per-person
limit, and their usage reads (`/usage`, `/usage/me`, the console's Usage page
and the composer's notice) include it. Usage reads report the rule in effect as
`unbilledUsage`. The same people and keys as the limit change it, agents never
do, and `OPENGENI_USAGE_ALLOWANCES_ENABLED=false` refuses turning it on. A
change does not recount calls already counted. Unlike a budget's own switch, it
also applies to calls still waiting to be counted when it is made, normally the
last second or so of usage. In the console, both switches are labeled "Count usage
not paid with credits": on a shared workspace's budget page, and for Personal
workspaces under Organization settings → Billing.

| Operation | Required authority |
| --- | --- |
| Read workspace configuration | A person who can start chats in the workspace (a person's session holding `sessions:create`), workspace administration, verified human `account:admin`, or organization-key read authority |
| Read the full usage/member page | Operational workspace access plus workspace administration, `account:admin`, or organization-key read authority |
| Set or clear workspace configuration; add workspace grants | Full-access organization API key with literal `api_keys:manage`, or verified human `account:admin` |
| Set an existing member's split | Verified human workspace administrator or full-access organization key; `account:admin` alone is insufficient |
| Read `/usage/me` | The authenticated member; external products assert their verified user through `asUser` |

Reading the configuration shows a member the budget and how members share
it, never anyone else's usage. The person's own delegated apps acting for them
can read it too. Agents, services and other session-bound tokens can't, even
when they carry `sessions:create`. Neither can anyone using Opengeni through
another product: a product's user (`external_user:`) in an embedded chat or
Site, or anyone acting through an organization key (asUser), so the product's
key gains no read it lacks. In a chat, app actions offer this read to members
acting as themselves, and not to people in an embedded chat.
Viewers (`workspace:read` only) still see just their own usage through
`/usage/me`.

A workspace administrator cannot raise the workspace budget, clear it, or add
grants merely by being an administrator. A workspace-scoped key is not a
full-access organization key. Agent attempts cannot perform **any** allowance
write, even when their workspace grant contains administrator permissions.
Agent attempts are also refused all allowance API reads.
Keep all plan changes and top-ups in authenticated product-backend/admin flows.
Verified human organization budget administrators may read/configure a
same-organization shared workspace's budget without membership in that target.
This grants no operational workspace access, full usage roster, or member-split
authority. Workspace API keys and service principals cannot administer member
splits by carrying a workspace-admin-shaped grant.

The root `OpenGeniClient` exposes:

| SDK method | HTTP operation beneath `/v1/workspaces/:workspaceId` | Result |
| --- | --- | --- |
| `getWorkspaceAllowance(workspaceId)` | `GET /allowance` | Config plus version, or `null` |
| `setWorkspaceAllowance(workspaceId, request)` | `PUT /allowance` | Config plus version |
| `clearWorkspaceAllowance(workspaceId, request)` | `DELETE /allowance` | `{ version }` for the cleared lifecycle |
| `grantWorkspaceCredits(workspaceId, request)` | `POST /allowance/grants` | `{ operationId, credits, remaining, expiresAt }` |
| `setMemberAllowance(workspaceId, member, request)` | `PUT /members/:subjectId/allowance` or `/members/external/:source/:externalId/allowance` | `{ subjectId, rule, version }` |
| `getUsage(workspaceId, query?, options?)` | `GET /usage` | Paginated usage envelope |
| `getMyUsage(workspaceId, query?, options?)` | `GET /usage/me` | Usage envelope with own member row only |

Use the root SDK against the product proxy for `getMyUsage`; allowance
administration is not part of the narrower native browser-client surface.
All suffixes also have external-tenant mirrors beneath
`/v1/workspaces/external/:workspaceSource/:workspaceExternalId`, resolving an
existing exact organization identity for the organization service or `asUser`
caller. They do not provision a workspace or bypass operation authority.

Workspace and member writes use compare-and-set:

- `expectedVersion: 0` creates an initial row.
- Every subsequent change or clear names the exact current version, including
  writing `rule: null`.
- Store the returned version. On conflict, refresh the current state and
  reconcile the requested change; never substitute a guessed newer version.
- Clear removes the configured ceiling; it is not a refund, a counter reset,
  or an operation that erases grants and prior accounting.

Clear requires a positive exact version and returns the next lifecycle version.
Store that receipt for later configuration even though the config read becomes
`null`; `0` must not be used to reset the version history.
For example, creation returns version 1, clearing it returns version 2, and
recreation with `expectedVersion: 2` returns version 3. Clear or recreation
with version zero is rejected.

## Member rules are ceilings, not allocations

Set an existing member by its canonical subject ID or external identity:

```ts
const member = { source: "acme-app", externalId: user.id };
const updated = await og.setMemberAllowance(workspaceId, member, {
  rule: { share: 0.25 },
  expectedVersion: 0, // first explicit override for this member
});
// Later, use updated.version, not 0.
await og.setMemberAllowance(workspaceId, member, {
  rule: null,
  expectedVersion: updated.version,
});
```

External identity is `{ source, externalId }`; membership must already exist.
Setting an allowance never onboards or restores a member.

| Rule | Meaning |
| --- | --- |
| `{ share: 0.25 }` | Member ceiling scales with the period's workspace pool |
| `{ credits: 20_000_000 }` | Fixed $20 member ceiling |
| `null` | Remove the override and use `memberDefault` |
| Default `"none"` | No separate member ceiling; the workspace ceiling still applies |
| Default `"equal_share"` | Equal shares for eligible current human members |
| Default `{ share }` or `{ credits }` | That rule for each member without an override |

The share base is the **period's pool, the workspace ceiling: included
credits plus grants consumed in the selected period plus remaining unexpired
grants**. Usage counts the whole period, so its ceiling does too: spending a
grant credit keeps it in both the usage and the ceiling instead of shrinking
every member's share. A share-based member ceiling is therefore
`floor(workspace.limit * share)`, and an equal share is
`floor(workspace.limit / eligible members)`. It stays steady through the
period. A grant raises it, grant expiry lowers it, and a new period starts it
again from what is left. It is not a reserved allocation or the total amount
ever granted. A fixed-credit member ceiling does not grow automatically on
top-up.

Shares above `1` and sums above `1` are valid. A share of `1.5` is a member
ceiling, not permission to spend beyond the workspace ceiling. The workspace
still limits aggregate consumption. No member owns an unused slice, and
oversubscribing member ceilings does not create more credits.
An equal-share denominator can change when membership changes. If the product
needs stable per-seat values, use fixed-credit overrides instead.
Eligibility follows active organization membership and workspace membership,
or the canonical Personal-workspace owner pointer. Admitted active external
identities count as humans; API keys and services do not count as seats.
These rules do not broaden the product's organization-workspace provisioning
model or grant Personal workspace access to an organization service key.

## Recipe: a per-seat plan with equal split

Suppose a product includes $20 of Opengeni credit usage per paid seat, with
five seats in one customer workspace. The product owns the paid-seat count and
billing; Opengeni owns the settled usage:

```ts
const usdMicrosPerSeat = 20_000_000;
const includedCredits = paidSeats * usdMicrosPerSeat;
if (!Number.isSafeInteger(includedCredits)) throw new Error("Plan amount is too large");

const allowance = await og.setWorkspaceAllowance(workspaceId, {
  includedCredits,
  period: "monthly",
  anchorDay: 1,
  memberDefault: "equal_share",
  expectedVersion: savedAllowanceVersion ?? 0,
});
// Persist allowance.version with the product's plan state.
```

Five eligible members initially get equal ceilings against the $100 pool.
If paid seats and the Opengeni roster differ, the split follows the roster,
not the paid-seat count. Decide which users are admitted before applying the
recipe; an `asUser` request through a key with `members:manage` adds a missing
member on first use (see [product integration](product-integration.md)).
On a seat-plan change, update the included amount with the saved version.
Do not treat a mid-period config update as a fresh usage period.

For a strict $20-per-user product rule regardless of roster size, use
`memberDefault: { credits: usdMicrosPerSeat }`. This deliberately does not
redistribute unused ceilings or automatically expand them on a grant.

## Recipe: administrator sliders

Build the roster and current rule/version view on a product backend using
`getUsage`. Have an authorized administrator choose relative weights, then
turn those weights into member shares:

```ts
const totalWeight = selectedMembers.reduce((sum, member) => sum + member.weight, 0);
if (!(totalWeight > 0)) throw new Error("Choose at least one positive weight");

for (const member of selectedMembers) {
  await og.setMemberAllowance(workspaceId, member.subjectId, {
    rule: { share: member.weight / totalWeight },
    expectedVersion: member.version,
  });
}
```

Normalization is a product policy, not an API requirement. The API allows
oversubscription. Validate finite nonnegative weights in the backend.
These are separate member writes, not an atomic roster-wide rebalance;
refresh/reconcile conflicts and show partially applied results accurately.
Members absent from the selection keep their existing override or fallback.
Use `rule: null` with the current version to restore the default.

Never forward administrator writes through the conversation proxy or let a
browser choose organization credentials. The backend must authenticate the
administrator and resolve the workspace and member targets.

## Recipe: custom shares and a top-up

A product can let one heavy user consume up to 80% of the pool, two others
up to 40% each, or even assign a share above one. Those overlapping ceilings
are useful when utilization varies; they do not guarantee any user capacity.

For a top-up, persist one product operation ID before making the grant:

```ts
const request = {
  operationId: storedTopUpOperationId,
  credits: 50_000_000, // $50
  expiresAt: null, // no expiry; or an ISO timestamp with an offset
};
const grant = await og.grantWorkspaceCredits(workspaceId, request);
```

Reuse the **same operation ID and exact request** after an uncertain response.
A new ID grants again; the same ID with a different payload conflicts.
Operation IDs are opaque nonblank text, at most 256 UTF-8 bytes.
Omitted `expiresAt` and `null` mean no expiry. Store the returned receipt
alongside the product top-up operation. A payment or invoice belongs to the
product's own billing workflow; an allowance grant is not a Stripe charge or
an organization-credit purchase.

Settled debits consume available included capacity first, then unexpired grants
in earliest-expiry order (nonexpiring grants last). Only the portion actually
covered by a grant reduces its balance; overshoot is still recorded as usage.
Unused unexpired grants are not renewed or erased at a monthly reset.

Unexpired grant capacity counts toward the period's pool, together with grant
credits already consumed in the period. Expired capacity does not count.
Share-based rules follow that pool; fixed-credit rules need a separate
versioned adjustment if the product intends to raise them too.
Show an updated usage read rather than adding the grant amount to a cached
progress bar.

## Recipe: one monthly team budget

For a team sharing $500 monthly with no separate user caps:

```ts
await og.setWorkspaceAllowance(workspaceId, {
  includedCredits: 500_000_000,
  period: "monthly",
  anchorDay: 15,
  memberDefault: "none",
  expectedVersion: savedAllowanceVersion ?? 0,
});
```

Everyone draws against the same workspace ceiling. It resets on the UTC
15th, not at midnight in the team's locale. Choose `"equal_share"` or custom
member rules only if the product also wants user ceilings.
For a nonrenewing project budget, use `period: "none"`; the UI must not promise
a future monthly reset.

## Usage reads, history, and resets

Full usage:

```ts
const page = await og.getUsage(workspaceId, {
  period: "current", // default; or "2026-09"
  limit: 100, // 1..200
  cursor: savedCursor, // omit for the first page
});
```

`GET /v1/workspaces/:workspaceId/usage?period=current|YYYY-MM&limit=&cursor=`
returns:

```ts
{
  unit: "usd_micros",
  period: { start: string | null, end: string | null },
  workspace: {
    limit: number | null, used: number, remaining: number | null,
    fraction: number | null, includedCredits: number, grantsRemaining: number,
    status: "ok" | "warning" | "exhausted", resetsAt: string | null
  },
  members: [{
    subjectId: string,
    externalIdentity: { source: string, externalId: string } | null,
    rule: { share: number } | { credits: number } | null,
    version: number,
    limit: number | null, used: number, remaining: number | null,
    fraction: number | null,
    status: "ok" | "warning" | "exhausted", resetsAt: string | null
  }],
  nextCursor: string | null
}
```

Follow `nextCursor` until `null` to build an administrator roster. Keep the
same period while traversing and treat the cursor as opaque.
`rule` is the member override; `null` means fallback, not necessarily unlimited.
Use the computed `limit` and `fraction`, not the override alone.
An unbounded ceiling has nullable `limit`, `remaining`, and `fraction`.
The current projection clamps `remaining` to zero, but does not clamp a
positive-limit `fraction` to one: post-call settlement can expose overshoot.
Use `status` for admission/display state; a zero limit reports `fraction: 1`
and `"exhausted"` even when no usage has been recorded.

`period: "YYYY-MM"` selects a historical allowance window; use its returned
`start`/`end`, particularly with a non-first-day anchor, rather than inventing
calendar bounds. `period` is the window the counters cover: without a
configured budget, usage still counts per calendar month (UTC), so the current
read returns that month. It is null for a nonrenewing budget's open end, and
for a past month with no recorded history. Reads do not execute model work.
Configuration/usage GETs and admission checks have no persisted read-side
effects: they do not create snapshots, counters, notifications, or rollover
jobs. The ordinary API dispatch maintenance loop owns that lifecycle.
For a recorded completed period, the read combines its counters with the
last recorded period configuration, member rules/versions, equal-share
denominator, and grant inventory. Grant expiry is evaluated at that period's
end. Later top-ups must not inflate the historical period. The current named
period remains a live projection; a month with no recorded policy snapshot
is not evidence of a past configured budget.
Member-row discovery and external identity presentation can still reflect
current records, so this is not a per-turn invoice or a complete immutable
historical roster. `YYYY-MM` names the month containing the window's anchor,
not the month of every call in that window. An initially nonrenewing budget
uses one lifetime window. Switching an existing budget to nonrenewing keeps
its existing accounting key; it does not mint a new empty lifetime bucket.
Missing recorded historical policy means unconfigured limits/no fabricated
grant history, not a reconstructed as-of budget.
At a monthly boundary the recurring included allowance renews and a new usage
window begins; settled prior-period usage remains readable. Grant expiry is
separate from the monthly boundary, and a reset is not a refund or a purchase.
Use `resetsAt` from the response. `null` means no reset time is promised.
Settlement time chooses the window and eligible grant pool, not a caller's
backdated event timestamp. A call settling after a boundary is charged to the
new window. Activation does not replay old ledger rows into these counters;
do not promise complete allowance history from before the feature was enabled.

## Checking balances against the ledger

Usage is queued when it settles and folded into the balances about a second
later (reads add what still waits, so limits hold meanwhile). Once an hour a
control worker recomputes every workspace's balance from the credit ledger
(`check_usage_allowance_balances_v1`, migration 2148) and compares:

- what the counters hold from credit debits plus the queued debits, with the
  workspace's ledger debits minus its refunded video debits;
- the credit taken from the workspace's grants, with the credit its counters
  say came from grants.

The ledger is never summed from the start. Each workspace keeps where it stood
an hour before its last check, and a check adds only the ledger rows since
then, so its cost follows new usage and not the size of the ledger. The check
is read-only for balances: it never repairs one.

Limits of the check:

- Balances are older than the check, so a workspace that existed when it first
  ran starts from its balance at that moment. An error from before is not
  found. Workspaces created later are compared from their first debit.
- It checks workspace totals across all periods. It does not check which
  period or member usage was counted for, because the ledger does not say.
- Usage counted at list price has no ledger entry. The counters keep it apart
  (`unbilled_used`), and the check leaves it out.
- A ledger row whose transaction stays open for more than an hour before it
  commits shows as drift.

The control workers export:

| Metric | Meaning |
| --- | --- |
| `opengeni_usage_allowance_drifted_workspaces` | Workspaces whose balance was wrong when last checked |
| `opengeni_usage_allowance_drift_micros` | How far they are off in all, in USD micros |
| `opengeni_usage_allowance_balance_round_age_seconds` | Time since every balance was last checked |
| `opengeni_usage_allowance_oldest_pending_seconds` | Age of the oldest usage not folded yet |
| `opengeni_usage_allowance_fold_duration_seconds` | Duration of one fold pass (histogram) |

The first four are the same on every control worker, so aggregate them with
`max`. They appear once a release grants the check to the runtime role: the
release that adds it withholds the grant, because the release before it would
refuse to start with a routine it does not know. Until then only the fold
duration is exported.

A round counts as done only when it checked every organization. One that
cannot be checked, now or ever, therefore makes the round age grow until
`OpenGeniUsageAllowanceCheckStalled` fires after three hours. The database log
names it (`usage allowance balance check of organization … failed`).

When `OpenGeniUsageAllowanceDrift` fires, the control worker's log names each
workspace the first time it goes wrong. Read its row in
`opengeni_private.usage_allowance_balance_checks`: `used_drift` is counted
minus expected, so a negative value means usage is missing from the balance
and a positive one that it was counted twice, some time between the previous
check and `drifted_since`. Correct the period's row in
`workspace_allowance_counters` (and the member's, if known) by that amount;
the next check then clears the drift by itself. To accept a balance as it is
instead, delete the workspace's row in `usage_allowance_balance_checks`: the
next check of a workspace older than the check starts over from its balance.

## Recipe: a fraction-only browser meter

The packaged [session proxy](product-integration.md#default-integration-the-full-conversation)
forwards `GET /v1/workspaces/:workspaceId/usage/me` like every workspace route.
It resolves the authenticated product user on every request, pins the workspace,
and forwards through `asUser`; there is no service-key fallback or subject
selector. Full roster reads, configuration, grants, and member mutations need
permissions an ordinary member does not hold; a product that never offers them
can also close them with `refuse`.

```ts
// Backend: the usual product-authenticated conversation proxy.
const handler = createSessionProxyHandler(og, {
  resolve: async (request) => {
    const me = await authenticate(request);
    return me
      ? { workspaceId: me.openGeniWorkspaceId, user: me.id, source: "acme-app" }
      : new Response("Unauthorized", { status: 401 });
  },
  authorizeMutation: verifyCsrf,
});

// Browser: no Opengeni key. Use the root SDK client against the proxy.
const client = new OpenGeniClient({ baseUrl: "/api/opengeni" });
const usage = await client.getMyUsage(workspaceId, { period: "current" });
const own = usage.members[0];
const meter = own?.fraction == null
  ? { label: "No individual limit", progress: null }
  : {
      label: `${Math.round(own.fraction * 100)}% used`,
      progress: Math.min(1, own.fraction),
    };
```

Clamp only the visual bar, not the source value or overshoot label. Show
workspace exhaustion separately: an unbounded member can still be blocked by
the workspace ceiling. Refresh after a turn settles and on relevant product
notifications. `/usage/me` uses the same response envelope, but includes only
the authenticated subject's member row, never another member's identity or
usage. It still returns workspace aggregate amounts.

“Fraction-only” is a **presentation** choice: the standard API/proxy response
contains raw USD micros too. If the product requires monetary amounts never to
reach the browser, add an authenticated same-origin product projection that
calls `og.asUser(me.id, { source }).getMyUsage(...)` server-side and returns
only the approved fraction/status/reset fields. Do not claim the packaged
proxy redacts amounts.

## React components and the console

`@opengeni/react/usage` is a focused subpath (kept out of the package root and
the session entry) for people-facing usage:

| Export | What it does |
| --- | --- |
| `useUsage({ client?, workspaceId?, period?, refreshKey? })` | Reads `/usage/me` through `client.getMyUsage` or any client with `requestJson`; returns the response and `summarizeUsage` output |
| `summarizeUsage(response, subjectId?)` | `unlimited`/`ok`/`warning`/`exhausted` plus the binding ceiling: an exhausted workspace binds first, otherwise the ceiling with less room left |
| `<UsageMeter>` / `<UsageMeterView>` | Share-only meter (`"38% left"`); `formatAmount` opts in to amounts or plan multiples; `density="compact" \| "hero"` |
| `<UsageLimitNotice>` | Silent while comfortable; a dismissible near-limit line, then a non-dismissible at-limit line naming who can raise it and when it resets; `labels` and `action` customize it |
| `<UsageMemberList>` | Admin roster with a share-of-budget slider (keyboard and pointer), optional fixed amounts, and a visible oversubscription summary; `onChangeRule` saves through your backend |

The session timeline renders `allowance_exhausted` as a structured "usage
limit reached" row. Reword it with `allowanceExhaustedLabels` or replace it
with `renderAllowanceExhausted` on `MessageTimeline` and `SessionConversation`;
the typed refusal carries the canonical sentence, never upstream prose.

Browser code without the root client uses `@opengeni/sdk/usage-allowances`:
the same reads and administration as free functions over `requestJson`
(`getMyUsage`, `getUsage`, `getAllUsage`, `getWorkspaceAllowanceState`,
`setWorkspaceAllowance`, `clearWorkspaceAllowance`, `grantWorkspaceCredits`,
`setMemberAllowance`). They call the same routes as the root client's methods.

The Opengeni console shows budgets in dollars, the unit of the credit balance
they draw on: owners set a shared workspace's monthly budget under
Organization settings → Billing (a budgets list and one page per
workspace), workspace admins set member limits under Workspace settings →
Usage, everyone sees their own limit there and in the account menu, and the
composer shows the near/at-limit notice. Personal workspaces have no budget of
their own; owners and admins can set a monthly limit per person for them on
the same Billing page.

## Attribution and background work

The initiating human is frozen at accepted-work boundaries, not inferred from
the current viewer or session creator:

- Direct external-user work uses the canonical subject established by
  `asUser(authenticatedUser, { source })`.
- Service work with no verified initiating member consumes only the workspace
  ceiling; it does not borrow the creator's or an administrator's member cap.
- A schedule accepted for a member retains its frozen initiating member;
  generated occurrences must not change payer attribution to whoever later
  views or edits the session.
- Child work and goal continuations inherit their causal initiating member.
  They do not gain a fresh member pool merely by creating a new session or
  physical attempt.
- Recovery preserves accepted attribution. Editing session metadata, an
  external end-user label, or an MCP `_meta` field cannot select a different
  allowance subject.

This applies to non-model debits too:

- Paid Knowledge queries use the exact turn's frozen human or a verified
  direct human request; key/service requests remain workspace-only.
- Paid indexing retains the revision/job's enqueue attribution, including a
  scheduled source's accepted causal human. A new direct upload records its
  verified request attribution before asynchronous work begins.
- Warm-compute charges retain attribution frozen at the cold-to-warming
  lease epoch. Heartbeats, reapers, and final-stop settlement reuse it;
  the observer or latest session creator is never a replacement payer.
- Legacy paid work with unknown attribution can be deferred/refused with an
  attribution-unavailable outcome rather than silently charged as service
  work. Do not claim every old job or lease can be resumed automatically.
- Managed video preserves its existing prepaid debit lifecycle, with exact
  initiating-turn attribution; it is not a new allowance reservation API.
  A matching refund reverses the original recorded workspace/member usage,
  included-credit consumption, and exact grant allocations once, in the
  original period. It does not transfer that usage into a later month or
  restore another member's allocation. Restored expired grants remain
  unusable in current admission. A legacy debit with no allocation receipt
  cannot have an allowance reversal fabricated from usage totals.

Native image/model credit charges use ordinary model accounting. Externally
funded adapters without a negative Opengeni ledger entry and transcription
without a ledger debit do not consume allowance.

Keep schedule time zones separate from allowance UTC boundaries. See
[run lifecycle](run-lifecycle.md), [scheduled task access](scheduled-task-access.md),
and [workspace integrations](workspace-integrations.md) for the surrounding
execution and informational MCP identity contracts.

## Errors and event handling

The typed SDK error `OpenGeniAllowanceExhaustedError` has
`code: "allowance_exhausted"`, `scope: "workspace" | "member"`,
`resetsAt: string | null`, and an optional `subjectId`. It is not an automatic
transport retry. Show the affected scope and offer an authorized plan change,
grant, or reset/recheck path; a fixed member ceiling may still block work after
a workspace top-up.

Worker admission can refuse previously accepted work asynchronously. A
successful Send or session-create response is not proof that a model call ran.
Read durable session state/events to distinguish allowance admission failure
from provider-capacity waits, organization-credit exhaustion, and ordinary
authorization failures. Do not resend an accepted prompt merely because the
next call was refused.

The worker emits session `usage.exhausted` with the typed refusal, completes
the turn segment with `segmentLimit: "budget_exhausted"`, leaves the session
idle and resumable, and pauses an active goal with the refusal rationale.
It preserves conversation/run state for later work instead of declaring a
provider failure. An authorized grant or monthly reset changes capacity, not
the user's pause/goal intent; resume the desired work explicitly.

Configuration/member version conflicts and changed grant replays return HTTP
409; missing targets return 404 and unauthorized operations 403. Invalid
request bodies/queries return 400. Distinguish these from
`allowance_exhausted`, and retain request/correlation information when available.
Never replay a mutation automatically after an unknown transport outcome.

The public workspace webhook types include:

- `usage.threshold_reached`
- `usage.exhausted`
- `usage.period_reset`

Their envelope is workspace-scoped: `{ id, type, workspaceId, occurredAt,
data }`. `sessionId` and `turnId` may be omitted or `null`, and `sequence` is
optional, not a session replay cursor. `data.scope` distinguishes
workspace/member when present; `data.subjectId` may be nullable and
`data.period` may be an anchor-month string or a `{ start, end }` window.
Do not invent a session ID or a session-wide ordering guarantee for these
notifications.
Treat each as an invalidation and perform a fresh authorized usage read.
Verify signatures with `verifyWebhookEvent`, deduplicate by event `id`, and
allow unordered, at-least-once delivery using the existing
[workspace webhook protocol](workspace-integrations.md#webhooks).

Periodic allowance maintenance evaluates threshold/exhaustion notices from
settled counters, current policy, membership, and grant expiry. It runs in the
existing API workspace-webhook dispatch loop, independently of inference,
usage GETs, pending deliveries, and webhook-secret availability. Notices are
deduplicated by workspace, period, member/scope, and threshold. The exhaustion
threshold `1` is evaluated even
if omitted from custom warning lists; it can produce both `usage.exhausted`
and a `usage.threshold_reached` signal with separate event IDs. Do not assume
one notice per model call, or a second warning after a grant lowers the
fraction and it crosses the same threshold again in that period.

The bounded maintenance sweep handles idle rollover and expired grants without
a user opening the product. It processes up to 20 due workspaces and 100
members per workspace page by default, normally scheduling the next sweep
after one minute and continued member pages sooner. `usage.period_reset`
follows observation/closure of the prior window, not a callback guaranteed
at the exact UTC boundary. Large backlogs or unavailable API dispatchers can
delay it. Usage GETs, including historical reads, never enqueue resets.

Notification receipt/outbox enqueue is transactional within maintenance.
Failures record a maintenance error and schedule retry; they are not silently
treated as completed warning evaluation and do not roll back an earlier
authoritative debit. Once enqueued, delivery uses the normal durable webhook
outbox. Keep API dispatchers running even when workspaces are idle.
Subscribing after a threshold has already been observed does not promise
historical notification replay. A usage read remains the source for the
current meter; verify deployed dispatch and emission separately from the type
list.

## Integration checks

Before shipping a product plan:

- Confirm the installed SDK and deployment expose the allowance methods and
  agree on USD-micro units.
- Verify CAS conflict handling, an exact replayed grant, external-member
  targeting, and `null` fallback.
- Check UTC month-end anchoring, grant expiry, historical reads, and an
  unbounded/nonrenewing response.
- Exercise one-call and parallel-call overshoot; preserve read access and show
  the correct exhausted scope.
- Verify service, scheduled, child, continuation, and externally funded
  attribution with actual settled debits.
- Check that the proxy rejects full usage and every allowance mutation, that
  `/usage/me` cannot select another subject, and that any fraction-only
  projection strips raw amounts if required.
- Verify actual webhook emission separately from subscription/type support.

Do not substitute these allowance counters for a product invoice or promise a
hard prepaid reservation guarantee.