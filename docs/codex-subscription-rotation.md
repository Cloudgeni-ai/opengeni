# Codex subscription rotation (superseded)

Since maintenance migration `0689_subscription_core_codex_cutover.sql`, Codex
(ChatGPT subscription) accounts run on the shared subscription core. The legacy
selector, leases, refresh and failover path is removed in M3 PR 4, and the
per-organization cutover switch is no longer read. Its historical text remains in git history. The reset-redemption ledger remains
a live core fence.

| Topic | Now |
| --- | --- |
| Requirements | [Subscription accounts contract](subscription-accounts.md) |
| Placement, leases, refresh, waits, Apps and operations | [Subscription core design](design/subscription-core-2026-10-07.md) |
| Legacy migration and mapping | [Design, PR 3](design/subscription-core-2026-10-07.md#pr-3-the-drained-codex-cutover) |
| Deployment and fix-forward | [Deployment](deployment.md#codex-on-the-shared-subscription-core-0689) |
| Entry-point inventory | [Inventory](subscription-accounts-inventory.md) |

Legacy account ids remain aliases of their canonical connections; routes, SDK
methods and events retain their shapes (SUB-COMPAT-02).

## Included allowance and extra credits

Codex chat, compaction, session titles and chat-owned image generation check
included allowance immediately before each provider request in
`agent-turn/codex-credit-policy.ts`, independently of account selection. The
default protects extra credits. The check reads no usage endpoint. It uses the
usage every earlier response in the turn reported (HTTP headers, or the
WebSocket rate-limit event): once any reported window is fully used and not yet
reset, the next dispatch is refused. Every reported window counts, whether or
not its duration identifies it, so weekly-only plans are protected without
inventing a five-hour cap. Unknown usage admits the request. Accounts the shared
core already knows are exhausted are not leased to a turn in the first place.

Observed exhaustion is a local admission refusal, not a fabricated HTTP error.
Core placement checkpoints durable progress before switching the same turn.
Manual pins, rotation policy and capacity waits still apply. Local observations
do not consume the provider-refusal budget. Resets are never redeemed automatically.
Each account's **Use extra credits** switch defaults off. Automatic routing
prefers included allowance across eligible accounts before opted-in credits,
including when a primary or warm account is exhausted. Manual pins and
primary-only selection follow that account's credit policy. A live consent and
accepted-pool check precedes credit dispatch, so revocation applies to the next
request. Real provider refusals still block the account. Pausing, reconnecting
and token refresh preserve consent.

This is request-boundary protection, not a provider-enforced monetary cap:
an individual request can cross a limit, provider reporting can lag, and
concurrent clients can consume allowance after a check. Voice and external-client
requests have their own admission paths.

Account usage details display the provider's extra-credit balance without
inventing a currency or converting missing data to zero. This balance is
separate from earned usage-limit resets. Organization administrators can inspect
live usage through `GET /v1/organizations/:organizationId/codex/accounts/:accountId/usage`,
including paused accounts and accounts assigned to no workspace. This read uses
organization administration authority, not a workspace's inference pool. It may
refresh the account's bearer under the existing credential lock and generation
fence, but does not alter routing quota, credit consent, or workspace access.
Usage is fetched when the account page opens and on manual refresh; failed reads
show the last saved quota and an unknown credit balance.

## Organization pause

Organization administrators can pause new chats and schedules without removing
the connection, workspace access, primary choice, health or running leases.
`PATCH /v1/organizations/:organizationId/codex/accounts/:accountId/allocator`
requires same-origin human administration and the current allocator version.
Same-state requests are idempotent; conflicting stale writes return 409. Core
policy mutations and capacity wakes commit atomically. Pause does not cancel an
accepted running turn.

## Same-turn capacity recovery

No eligible capacity normally parks the same turn on `subscription_capacity_waiters`.
If a recorded model entitlement refusal is the only blocker on every usable
candidate, the turn fails instead, naming the requested model and asking the
person to choose another model or connect a subscription that includes it.
Quota resets, reconnects and unclassified cooldowns retain their wait paths.
The same wait reason reaches the chat and its inbox notification or parent agent.
The inbox notification names a time only for a real reset (a usage window or
rate limit an account reported), never the time of the next check; a wait only
a person can end, such as a model the workspace does not allow, says what to
change instead of a time. It is updated in place only when its reason,
explanation or named reset changes, not at every check. A named reset that
still lies ahead stands when a check finds none (an account's reset is named
only while its model list offers the turn's model, so it can vanish and
return between checks); it changes once it passes, binds later or the reason
changes.
A worker's parent agent and the chat's timeline follow the same reset rule as
the person: a real reset still ahead, none for a wait only a person can end,
never a recheck time. The parent gets a new notice only when the wait starts,
what its notice says the wait is about changes, or the reset becomes known,
binds later or passes without capacity; the timeline also gets a waiting
event when the raw reason changes. A long wait therefore does not wake the
parent at every check. A worker blocked on something only a person can end
(a model the workspace does not allow, a lost sign-in, work whose account
access was not carried) tells its parent that, with the action that ends it.
A plan-refusal retry is a new entitlement probe, not a quota reset. New model
cooldowns retain the refusal cause alongside the deadline so a model-specific
rate limit keeps its reset time. An older cooldown without a recorded cause
keeps its deadline but does not claim a plan restriction. A missing usage
reading alone does not exclude an account.
Workflow activity and signal names (`getCodexCapacityWait`,
`reconcileCodexCapacityWait`, `codexCapacityChanged`) remain stable. The reference
carries waiter id, generation, next check and wake revision, so pre-cutover
histories reconcile afterwards. Outbox-backed wakes re-place the accepted turn.
OpenAI can reset a limit before the reset it reported, so a parked turn never
sleeps until a stored reset: the waiter rechecks on the bounded backoff (1
minute doubling to 15) and each reconcile first re-reads `/wham/usage` for the
exhausted connections the turn can use whose last reading is 30 minutes old
(each worker attempts one workspace or owner at most every 5 minutes). A
reading below the limit replaces the stored windows and wakes the waiters; it
ends a refusal's stored deadline only when it also confirms the account may
serve (not `allowed: false`, no spent feature limit).
For a stalled waiter check `next_check_at`, `wake_revision`,
and `observed_wake_revision`; see the
[wait design](design/subscription-core-2026-10-07.md#pr-2a-codex-chat-waits-wakes-re-placement-and-health-dormant).

## Historical maintenance cutovers

Databases older than 0689 still upgrade through 0403, 0422 and 0492. Each needs
drained processes and `OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES` listing
every old and new runtime login. Include both the retiring and replacement roles during
rotation; embedded callers pass the same list through
`MigrationRuntimeOptions.applicationDatabaseRoles`. Missing/malformed lists or
live listed sessions fail with SQLSTATE `55000` before changes.
