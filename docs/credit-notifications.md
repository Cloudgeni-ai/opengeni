# Organization credit notifications

The control worker evaluates organization credit alerts through the existing
maintenance cadence. The API drains their email receipts using the existing
managed-email transport. Neither path charges money, changes pricing, or changes
the BYOK fee. UI rendering and automatic top-up orchestration are separate work.
The standalone API starts the delivery pump after binding its server, then drains
the in-flight pass before closing its database. Merely composing `createApp` does
not start this organization-wide scan; embedding hosts own background jobs.

## Balance and spend rules

- Default low threshold: **$10**, in USD micro-units (10,000,000). Configurable
  per organization, inclusive at the threshold. Zero disables a positive low
  warning but not the exhausted warning.
- The balance is `generalAvailableCreditMicros(await getBillingBalance(...))`:
  the canonical app-general availability, including available unrestricted plan
  allowance, excluding held general credit and pending plan expiry. The canonical
  debt split preserves app plan funding that API/own-key-fee debt cannot consume.
  This is not a raw ledger sum or an API-only spending limit.
- Model-scoped promotions and scoped Free-plan funding are **separate**. Zero
  general availability does not say every model/tool has stopped. Every email
  makes that distinction. Accounts without a positive unrestricted top-up, grant,
  operator grant or plan grant stay silent for balance alerts.
- A first eligible observation below the threshold counts as a crossing. Each
  condition rearms after an observed recovery above its boundary. A jump straight
  to zero emits only `exhausted`; a subsequent zero after a low warning emits the
  exhausted warning. Settings changes apply at the next sample, without discarding
  crossing state.
- Unusual spend: gross settled negative usage in the last hour is at least $20
  **and** at least twice the busiest hour of the preceding seven days, excluding
  the current hour. The busiest hour is the most spent in any 60 minutes of that
  week (a running one-hour sum over its spend entries), not a clock-aligned hour,
  so a burst split across two clock hours still counts whole. It is compared
  with the busiest hour rather than the average one: idle nights and weekends
  pull an average far below an ordinary working hour, and the earlier average
  rule ($10 and 5 times the average hour) alerted on routine heavy use. At least
  24 hours of preceding ledger history is required (25 hours including the
  current hour). Funding, plan expiry, refunds, and dispute holds/releases are
  excluded, even if negative. Refunds do not cancel the fact that usage occurred.
  This is an explainable spending alert, not fraud detection.
- Organizations are sampled in turns (see below), so samples can be many minutes
  apart, while a runaway stays unusual only until it becomes the week's busiest
  hour (about an hour and a half). Each sample therefore judges every hour that
  ended since the previous sample (at most an hour back), including the moment
  an old peak leaves its week, and the hour ending now, each against the
  busiest hour of the seven days before it (ending where that hour begins).
  Judged hours end at a whole millisecond, the precision of the usage link.
  The notice reports the latest unusual one and is dated at that hour's end:
  `lastHourSpendMicros` is that hour, `baselineHourlySpendMicros` the busiest
  hour before it, and the email's top spending and the inbox's usage link show
  exactly that hour. An hour judged late also needs 24 hours of history before
  it began, and must end after the cooldown.
- Unusual spend sends once per sustained incident. It must recover below the rule
  and at least 24 hours must pass since the last notice before another can send.
  A new incident that is still unusual when the cooldown ends is reported then.
  One that started during the cooldown usually isn't, because by then it has
  become the week's busiest hour.
- Organization owners and admins can turn the unusual-spend alert off per
  organization, with the same organization-administration authority as other
  organization settings (an API key or agent acting for them needs
  `account:admin`; keys granted `billing:manage` can too). The low-balance
  threshold still needs `billing:manage`, so admins can't change it
  (`unusual_spend_alerts_enabled`, migration
  `1900_billing_unusual_spend_alert_switch.sql`). It is on by default, including
  for organizations whose settings row predates the switch. While it is off no
  `unusual_spend` notice is created and the hour is not read; low-balance,
  exhausted, top-up and cap notices are unaffected. Turning it back on during an
  unusual hour reports that hour at the next sample (subject to the 24-hour
  cooldown). A notice created before the switch was turned off is still
  delivered.
- The sample reads the oldest ledger entry and the hours since the previous
  sample through the `(account_id, created_at)` ledger index. It searches for
  funding only until funding is first seen (the `funded` latch); an account
  that is never funded, for example one paying only bring-your-own-key fees,
  is still searched every sample, as before. The week is read only when one of
  those hours could be unusual and a notice could follow (alert on, a day of
  history, at least $20, at least twice the hour before them, and not in the
  cooldown without an open incident). Even then, unless an incident is
  already open, it is first scanned newest hour first and stops at an hour
  over half the biggest new one, which rules them all out; only a real spike
  reads the whole week.

Each deployment replica walks a keyset page of 50 organizations per minute.
The account/credit fences plus persisted sample time make concurrent evaluations
converge; each organization is sampled no more than once per minute. Large
inventories take multiple ticks for a full sweep. Crossings/recoveries entirely
between samples are not observed. There is no new ledger hot-path trigger.

## Receipts, recipients and delivery

Migration `1241_billing_credit_notifications.sql` adds:

- `billing_credit_alert_settings`: configuration and durable crossing state.
- `billing_credit_notifications`: organization-scoped stable operation receipt
  and immutable-by-application kind/details; an event ID is the receipt ID.
- `billing_credit_notification_deliveries`: one recipient inbox/email obligation
  per receipt, with claim UUID, lease, immutable email payload, provider namespace,
  retry deadline, status and acknowledgement.
- `billing_credit_notification_recipients`: read-only runtime projection of
  current active human organization owners/admins. An **invoker** membership
  trigger maintains it inside the existing membership lifecycle transaction.
  Backfill `1242_billing_credit_recipients_backfill.sql` uses the migration owner's
  existing lifecycle read, not a new runtime SECURITY DEFINER capability. It runs
  before the new writers start, in committed batches of at most 500 memberships;
  row locks serialize it with role changes and revocation. FORCE RLS and account
  scope apply to all four tables.
  The projection explicitly revokes inherited runtime DML, including on databases
  whose migration owner already has provisioned default privileges.

Enqueue resolves recipients at the original operation, not on replay. Ordinary
members, external actors, workspace-only admins and organization API keys are not
email recipients. Email requires a verified real address; passkey-only people
still receive an inbox projection. Removed/suspended/demoted recipients immediately
lose the inbox projection, and claims recheck live membership and email. Dispatch
holds the existing organization membership fence through dispatch admission and
up to five seconds waiting for the provider; revocation committed before that
fence prevents sending. The timeout bounds waiting, not transport lifetime: an
already-started send can finish afterward. No workspace or chat
authority is inferred. Each message has one **Manage billing** action, using the
recipient's same-organization Personal workspace when available.

Claims commit **before** external I/O. Concurrent senders claim disjoint rows.
Retries use `billing-credit:<delivery UUID>` and the exact frozen payload and
provider namespace. A lost reply, timeout, crash or lost database acknowledgement
does not manufacture a success or a fresh key. Stale claim acknowledgements cannot
settle a newer claim. Failed/unknown sends retry after five minutes, within the
provider's declared retention (capped at 24 hours, with a 30-second safety margin).
The deadline is rechecked immediately before retry dispatch, not just when claimed.
Expired ambiguity stays durably recorded and is **not automatically resent**.
Changed provider namespace, sender or email suppresses replay. A provider without
idempotency retention receives at most the initial attempt. Exactly-once refers
to durable logical receipts and provider-keyed delivery; guaranteed email arrival
after an indefinitely unknown external outcome is not possible. Operators must
reconcile expired failures against provider evidence, never clear/rekey blindly.

## API, SDK and top-up integration

- `GET /v1/billing/alerts?accountId=<uuid>` requires existing `billing:read`.
  It returns `{ accountId, lowBalanceThresholdMicros, unusualSpendAlertsEnabled }`.
  Servers from before the switch omit `unusualSpendAlertsEnabled`; clients treat
  that as on and the web app hides the switch.
- `PUT /v1/billing/alerts` requires `billing:manage`, with
  `{ accountId, lowBalanceThresholdMicros?, unusualSpendAlertsEnabled? }`, and
  changes only the settings it names: a client that sends only the threshold
  (as every client before the switch did) leaves the switch as it is. It
  returns the current settings.
- `GET /v1/billing/notifications?accountId=<uuid>` returns
  `{ notifications: BillingCreditNotification[] }`, newest 100 for the current
  authorized human recipient. `POST /v1/billing/notifications/:notificationId/read`
  (same account query) marks that person's notice read.
- `GET /v1/billing/credit-spend?accountId=<uuid>&from=<YYYY-MM-DD>&to=<YYYY-MM-DD>[&hourEndingAt=<ISO>]`
  requires `billing:read` and returns `BillingCreditDailySpend`: credits spent per
  UTC day (at most 31 days, inclusive) and, with `hourEndingAt`, in the hour that
  ends then. It counts exactly what the spending notices count (every debit but
  accounting movements, media included) and splits out `nonModelMicros`. One
  account's bounded window, read through `(account_id, created_at)`.
  Each day and the hour add `sources: [{ source, spendMicros, workerMicros }]`
  (order interactive, schedule, app, other; only sources with spend; amounts add
  up to `spendMicros`). The source is the debit's `spend_source`, the root
  origin of the work: interactive (a person in web, Slack or voice), schedule
  (scheduled tasks, automations, event triggers), app (API keys, SDK/embedding
  hosts, MCP clients, Sites and Site platform usage), other (Opengeni's own
  work, spend without a chat, unknown origin, and debits not yet backfilled).
  A worker (child session) counts under its root's source: from its turn's
  causal chain, else the chain its session was created with, the latest
  scheduled or automation turn (each run starts a new request, even when it
  keeps its creator's chain), else the first turn; else its root session's
  first turn; `workerMicros` is that part. The source is how work
  entered, not the funding origin (`usage_origin`), so `app` is not Billing's
  API usage, nor Insights' per-turn `source` (where workers are `agent`). A
  model call an agent makes through the API counts like the turn that made it
  (`agentTurnId` and `agentSessionId` on the debit); such calls settled before
  this release backfill as other. A chat deleted with its whole tree keeps only
  the funding origin and person recorded at deletion (app, interactive or
  other). Stamped by the database on insert (migration 1881, immutable); older
  debits are classified by the post-release backfill 1883.
- Usage notices (`unusual_spend`, `low_balance`, `exhausted`) open the
  organization usage view `?section=insights&view=credits` ("See usage"); a
  spike adds `&at=<UTC instant>` so the view lists the hour before it. Manage
  billing stays a quiet second action, and emails list both links.
- `POST /v1/billing/notifications/:notificationId/dismiss` (same account query,
  `billing:read`) dismisses that notice and every earlier notice of the same
  kind for that person, plus the earlier notices it ended (credits added end a
  failed top-up or low credits; a low, non-zero balance ends used-up credits;
  used-up credits end low credits), so they never return
  (`dismissed_at` on their delivery row, migration
  `1930_billing_notice_dismissal.sql`), and marks them read. Dismissed notices
  leave the listing above and the inbox; a later notice of that kind still
  arrives. Other recipients and email delivery are unaffected.
- Existing `GET /v1/inbox` adds optional `billingNotifications`; these are not
  fabricated chat items. Workspace-filtered reads omit organization notices.
  Existing chat unread/needs-you counts keep their historical meaning.
- The web Inbox shows only notices that are still current
  (`currentBillingNotices` in `@opengeni/react`): a spending spike and credits
  added for 24 hours; low credits and a reached top-up limit for 7 days;
  a failed top-up and used-up credits until a later notice ends them. A notice
  a later one ended (as listed for dismissal above) stops showing at once. The
  listing APIs and email are unchanged; nothing is deleted.
- `GET /v1/inbox` also leaves out notices whose state the server knows is over.
  Used-up and low credits show only for the current incident: while the
  organization's latest per-minute balance check still finds it so (a manual
  purchase, plan refill or grant creates no notice of its own), and only the
  newest crossing, unless a later notice ended it. A failed top-up stops
  showing once a later credit purchase went through.
  `GET /v1/billing/notifications` still lists every undismissed notice.
- The web Inbox shows these to the current organization's authorized
  owner/admin as ordinary inbox rows, with repeats of one kind collapsed into
  one row (the latest copy and date, and a count). A failed top-up or used-up
  credits (blocking) sit at the top of Needs you while the person can act on
  them there (purchase prompts shown, a same-organization billing destination).
  Every other notice sits in a Billing section last, below replies. Rows are
  read once shown, like an agent's note. A usage notice opens its usage view
  ("See usage", also the row itself) with Manage billing as a quiet second
  action; other notices open billing, after validating an accessible
  same-organization destination. Every row has an always-visible dismiss
  button (no hover needed, touch-sized on phones); dismissing a row dismisses
  its latest notice, which covers the earlier repeats. Each row adds one to the
  rail's attention badge while unread, or while it sits in Needs you; chat
  counts are unchanged. The workspace-only view omits billing, and
  identity/credential/grant changes retire the old inbox cache and its pending
  responses.
- SDK: `getBillingAlertSettings`, `updateBillingAlertSettings`,
  `listBillingCreditNotifications`, `markBillingCreditNotificationRead`,
  `getBillingCreditDailySpend`, `dismissBillingCreditNotification`.
- Contracts are root-exported and available at
  `@opengeni/contracts/billing-credit-notifications`; the credit spend read's
  schemas are at `@opengeni/contracts/billing-credit-spend`, so pages that only
  show notices don't load them. The SDK exports the types.

`enqueueBillingCreditNotification(dbOrTx, { accountId, operationKey, kind, details })`
is exported from `@opengeni/db` and `@opengeni/core` and returns the durable UUID.
It accepts an outer transaction so a top-up result and its notification can commit
together. Caller-owned stable keys must describe one logical operation, e.g.
`topup:<operation UUID>:success`, never a new UUID/timestamp on retry. Reusing a key
with different kind/details fails. Kinds are `low_balance`, `exhausted`,
`unusual_spend`, `topup_success`, `topup_failed`, `cap_reached`. Details require
`availableBalanceMicros`, with optional `amountMicros`,
`lowBalanceThresholdMicros`, `lastHourSpendMicros`, `baselineHourlySpendMicros`.
All amounts use USD micro-units; no card/provider-error payload is accepted.
For `unusual_spend`, `baselineHourlySpendMicros` is the hour the last hour was
compared with: the busiest hour of the previous seven days (notices from before
the busiest-hour rule hold the average hour). The email shows it as the busiest
hour. Details stay strict and unchanged in shape, so older servers still read
new notices.

A `topup_failed` notice carries `pauseReason` (`refund` or `dispute`) when no
payment failed and a refund or dispute turned automatic top-up off. It is read
from the operation key, so stored details keep their shape; clients that don't
know it show the ordinary failed top-up text. The inbox shows it until an owner
saves the top-up settings again; a later purchase doesn't hide it.

Events have names `billing.credits.<kind>` and the same stable ID/details as the
notification. They are retained and exposed through the billing-authorized
notification/inbox APIs only. PR #6661's **This workspace** feed is not an
organization-billing authority: workspace admins can lack billing access, and
automation delivery freezes event content. Therefore these events are deliberately
not offered in `WORKSPACE_WEBHOOK_EVENT_TYPES` or workspace automation feeds.
An organization-authorized source with delivery-time revocation is separate work;
copying billing data into workspace events is not a compatible integration.

## Rollout and checks

This is additive/rolling: no new runtime-callable definer, and the previous pinned
binary's real PostgreSQL inspector/evaluator must accept the resulting schema.
The restricted-role tests run all migrations with a non-superuser owner in a
non-public schema and verify tenant isolation, recipient writes, concurrent
crossings/claims, recovery, expiry, ambiguous sends, and live revocation.
Live staging email/UI verification requires this backend to be released there;
merging alone does not deploy it.
