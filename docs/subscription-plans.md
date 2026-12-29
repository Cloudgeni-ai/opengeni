# Subscription backend

`OPENGENI_SUBSCRIPTION_PLANS_ENABLED` defaults to false. While disabled, the
new subscription endpoints return 404, subscription webhook receipts remain
unprocessed for replay, and no maintenance enrollment/grant job runs. Existing
top-ups remain enabled independently. Migrations enroll nobody, change no
machine-time pricing and configure no Stripe prices. Organizations with no
plan row retain uncapped seats and their existing credit behavior. Activation
enrolls all organizations in Free, including embedded organizations; only actual
verified-signup eligibility-receipt holders receive monthly Free credit. Enterprise is
operator-assigned only.

Free is a trial: eligible accounts receive $10 monthly app credit. Pro is the
entry paid plan ($100/month in production). Pro, Max and Enterprise include connected AI
subscriptions with no inference or platform fee, subject to the provider's
own limits. Free, absent and past-due plans cannot use them. Connected
subscriptions are for app use, not API/SDK or embedded-product requests;
API use spends credits, never plan credit. Own provider API keys are separate:
their fee follows `OPENGENI_BYOK_PLATFORM_FEE_BPS`, which is paused at `0` in
production and staging. At zero, own keys need no paid credit for a fee.
See [billing-origin.md](billing-origin.md) for admission and legacy terms.

Migration 0797 is **maintenance**, despite adding only new structures: the
preceding binary's closed readiness contract rejects unknown RLS tables and
their runtime SELECT privileges. A rolling deployment would require an earlier
compatibility-binary release. Drain the old API/workers before migrating and
start only the updated binary afterward; do not weaken FORCE RLS to hide this.

## Runtime catalog

`bun run plans:catalog -- --show` reads the current catalog. To change it, use
`--file <catalog.json> --operator <name> --reason <reason>` with
`OPENGENI_MIGRATIONS_DATABASE_URL` or `OPENGENI_DATABASE_ADMIN_URL` pointing to
the migration owner. The runtime role has read-only access and cannot call
`set_subscription_plan_catalog(jsonb, text, text)`. Revisions are immutable,
audited, serialized, and effective without process caches or a redeploy.
Existing keys cannot be removed; existing period grants retain their amount.

Each array entry has `key`, `label`, nullable `stripePriceId`, nullable
`monthlyPriceMicros`, `monthlyCreditMicros`, nullable `seatLimit` (unlimited),
and `freeCredit`. Optional `legacyStripePriceIds` lists up to 100 previous Stripe
prices for the same key (omitted means none). Current and legacy price IDs must
be unique throughout the catalog, including within an entry; both the operator
CLI schema and the database setter reject ambiguous mappings. All monetary
values are USD micro-units (1 USD = 1,000,000).
Migration defaults: Free $0/$10 credit/5 seats, Pro $20/$200/10, Max $200/$2,000/unlimited,
Enterprise manual price/0 automatic credit/unlimited. Stripe IDs start null, so
paid plans are not purchasable until an operator applies a catalog with Stripe
prices. The production catalog is Free $0/$10/3 seats, Pro $100/$100/5 seats,
Max $300/$500/10 seats and Enterprise unlimited (seat limits since 24 November
2026; prices since 17 December 2026, matching opengeni.ai). The earlier Pro $20
and Max $100 Stripe prices are legacy aliases, so subscribers who joined before
then keep paying them, and the Billing page shows them that price
(`subscribedMonthlyPriceMicros`). Apply catalog changes with `plans:catalog`
rather than relying on the migration defaults.

### Changing a plan's price or monthly credit

1. Apply migration `0801_subscription_plan_legacy_prices.sql` and finish rolling
   out compatible API/workers/operator tooling before writing the new optional
   field. Old catalog revisions remain valid and are not rewritten, but old
   binaries' strict parsers do not understand entries containing the new field.
2. Create the new active monthly USD, per-unit Stripe Price. Read the full current
   catalog with `plans:catalog -- --show` and retain every existing plan key.
3. For that plan, move the former `stripePriceId` into `legacyStripePriceIds`,
   preserving earlier aliases, then set `stripePriceId` to the new ID and
   `monthlyPriceMicros` to its amount. Change `monthlyCreditMicros` if desired.
   For example, a $20 Pro price replaced by $30 becomes
   `"stripePriceId": "price_pro_30", "legacyStripePriceIds": ["price_pro_20"],
   "monthlyPriceMicros": 30000000`. Apply the complete catalog using the
   owner-only setter command above with an operator and reason.
4. Existing subscriptions stay on their old Stripe price and billed amount;
   webhooks resolve those explicit aliases to the same plan even if the old
   price is inactive or differs from today's amount. This does **not** migrate
   customer prices in Stripe. New checkout, upgrades and future downgrade phases
   use only the current price; a downgrade's existing phase retains its old price.
   Upgrade/downgrade direction follows the plans' current catalog prices.
5. Existing grant receipts retain their original amount and catalog revision.
   The next paid period receives the credit defined by the then-current catalog,
   including for subscribers paying an older price. Duplicate/late invoices do
   not re-grant old periods. Keep aliases while any subscription or scheduled
   phase can still reference them; never reuse a price ID for a different plan
   key. If rolling back to a previous current price, retain the displaced price
   as an alias too. Unknown prices and current-price amount mismatches still fail.

## Promotion codes

Plan checkout accepts one promotion code, typed in the console's Subscribe dialog
or sent as `promotionCode` on `POST /v1/billing/subscription/checkout`. The API
applies it up front; Stripe's own code field stays off because it cannot be limited
to the right coupons.

A coupon works on a plan only when its Stripe **Apply to specific products** list
names that plan's product, so create plan coupons that way. Unrestricted coupons are
refused because a plan pays out more credit than it costs: a credit coupon covering
the first month's full price would otherwise buy a month of Max, with its plan credit,
for nothing. The reverse is
also refused, by Stripe: a coupon restricted to a plan product cannot apply to a credit
top-up. Stripe still enforces first-purchase, customer and redemption limits.

A discount changes the price only. Each paid invoice, including a $0 one, funds the
plan's full monthly credit, so a coupon's **duration** decides how many discounted
periods carry that credit. Upgrades go through the ordinary upgrade flow and take no
new code.

## Database and worker contract

`managed_accounts.id` is the organization identity; physical columns continue
the existing `account_id` convention.

- `opengeni_private.subscription_plan_catalog_revisions`: `revision`, `catalog`,
  `operator`, `reason`, `database_role`, `changed_at`.
- `organization_plans`: `account_id` primary key, `plan_key`, `status`, unique
  nullable `stripe_subscription_id`, nullable `current_period_start/end`,
  `cancel_at_period_end`, `created_at`, `updated_at`.
- `plan_credit_periods`: `id`, `account_id`, `plan_key`, `catalog_revision`,
  `stripe_subscription_id`, `period_start/end`, `granted_micros`, `opening_debt_micros`, `grant_entry_id`,
  unique `idempotency_key`, `granted_at`, `expired_at`, `expiry_entry_id`,
  `usage_at_expiry_micros`. There is at most one unexpired period per account;
  ended unexpired periods have a maintenance discovery index.

The two account tables have FORCE RLS and runtime SELECT only. Public-schema
SECURITY DEFINER entry points check the exact current account GUC; wrappers
from `@opengeni/db` establish it. SQL signatures (timestamps are `timestamptz`):

```sql
upsert_organization_plan(uuid, text, text, text, timestamptz, timestamptz, boolean) -> jsonb
grant_plan_credit_period(uuid, text, timestamptz, timestamptz, text DEFAULT NULL) -> jsonb
expire_plan_credit_period(uuid, uuid, boolean DEFAULT false) -> jsonb
expire_ended_plan_credit_periods(uuid) -> integer
begin_plan_credit_settlement(uuid) -> timestamptz
replace_plan_credit_period(uuid, text, timestamptz, timestamptz, text DEFAULT NULL) -> jsonb
free_plan_credit_eligible(uuid) -> boolean
organization_plan_seats_used(uuid) -> integer
read_organization_plan_balance(uuid, timestamptz DEFAULT NULL) -> jsonb
```

`upsertOrganizationPlan(db, { accountId, planKey, status, stripeSubscriptionId?,
currentPeriodStart?, currentPeriodEnd?, cancelAtPeriodEnd? })` writes plan state.
Identical state preserves `updated_at`. It does not issue or expire credit.
Statuses are `active`, `trialing`, `past_due`, `canceled`, `unpaid`, `paused`,
`incomplete`, `incomplete_expired`.

`grantPlanCreditPeriod(db, { accountId, planKey, periodStart, periodEnd,
stripeSubscriptionId? })` requires matching active/trialing plan state and exact
period bounds. Paid grants require a subscription identity. The caller must
only invoke them after payment; these functions do not verify a Stripe invoice.
The key is `plan-credit:stripe:<subscription>:<period-start-epoch>:<plan-key>`; Free uses
`plan-credit:free:<account>:<UTC YYYY-MM>`. Duplicate calls return the original
receipt, even after state/catalog changes; different terms for the same key
fail with `23505`. Normal renewal expires an ended old period first. Overlap
requires the explicit replacement function. Late already-ended grants expire
inside the same transaction rather than reviving an allowance.

`expirePlanCreditPeriod(db, { accountId, periodId, force? })` defaults to only
ended periods. `force: true` permits the upgrade/cancellation operator path.
Expiry writes one receipt even when the amount is zero. Subsequent calls return
the frozen receipt and never recompute usage or remove a later top-up.

`replacePlanCreditPeriod` takes the same input as `grantPlanCreditPeriod`.
It expires the old period and grants the full new amount atomically. Retries
check the grant receipt before expiring anything, so a duplicated upgrade
cannot expire its own or a successor period. A failed new grant rolls the
expiry back. A paid replacement cannot move behind an open paid period. An
open Free period is different: its anniversary can start while checkout events
are delayed or an unpaid subscription is reactivated. Paid funding replaces
that Free allowance even if the paid anchor is earlier; receipt replay still
cannot refill or expire a successor. It also works
even when Stripe retains the same integer-second anchor: a different plan has
a distinct receipt at that anchor, but repeating that plan/anchor never refills.
This refines the design's subscription/start-only key to reconcile paid
same-second upgrades safely. Use this path
for **every** plan transition, including Free to Pro/Max: unused Free monthly
credit must never stack on top of the paid allowance. The separately issued
signup promotion is not monthly plan credit and remains available.

For a paid renewal or upgrade, update state then grant/replace **in one outer
`withRlsContext` transaction using its `tx` handle**. This keeps membership/org
locking before credit-account locking. Stripe delivery order is the caller's
responsibility: re-read the subscription before synchronization. A downgrade
or cancellation schedules state changes at period end; do not replace credit
early. The Stripe store implements this ordering and re-fetches current provider
state inside the organization fence, rather than trusting event arrival order.

All mutations return period/state JSON using the table's snake_case names.
Wrappers also export `PlanCreditPeriod`, `PlanCreditPeriodInput`, and
`OrganizationPlanStateInput`. `readSubscriptionPlanCatalog` returns
`{ revision, plans }`; `getOrganizationPlanBalance` reads the plan projection.

## Credit accounting

New ledger types are `plan_credit_grant` and `plan_credit_expiry`. Both have
`workspace_id = NULL`. Pro/Max grants and legacy Free grants have
`eligible_model_ids = NULL` and remain general credit. Starting with migration
0844, new positive Free monthly grants carry the signup/free-credit model scope.
Expiries therefore do not increment workspace allowance
debit counters. Since 0845, the signup receipt trigger records eligibility without money.
Recurring plan funding deliberately does not fire the signup/coupon/manual
`credits.granted` acquisition/lifecycle triggers of migration 0566.

### Scoped Free periods (0844 onward)

Free uses the same **live policy** as signup: `signupModelIds`, falling back to
`defaultModelIds`. The grant stores the issuance list as a fallback; policy changes
affect existing scoped balances on their next read/admission, and admitted calls
can settle under their original policy revision. With no runtime policy, the
actual signup receipt's stored scope supplies the bootstrap list. If neither
exists, new Free funding fails with `55000` until the operator configures the
free-credit policy; it never silently grants general credit. Zero-value grants
have no funding to scope. Pro, Max and Enterprise behavior is unchanged.

Free monthly funding is allocated explicitly through `credit_debit_allocations`
**before** other eligible promotions, then general credit/top-ups. Uncovered model
usage (including Claude when absent from the policy), non-model resources and
voice do not consume this allowance or count it as spendable. The separate signup
voice benefit is unchanged. General debt, top-up reversals and disputes never
consume scoped allowance; top-ups still repay general debt first.

Remaining Free allowance is the grant minus its usage allocations. Expiry removes
that exact remainder and allocates the expiry debit to that grant. Lock-free
balance reads exclude pending-expiry Free grants from promotional/spendable totals
before maintenance writes the receipt. Early replacement on Free→Pro/Max expires
the Free remainder, never the signup promotion; replay cannot refill it. Video
refunds remain general funds because scoped Free funding never paid for video.

This is a maintenance migration: drain old API and workers, migrate, then start
the matching readers/writers. **Do not rewrite existing in-period grants**. Their
NULL scope and accounting remain unchanged until their normal expiry/replacement;
the next new Free monthly grant gets scoped. No production backfill, policy edit,
signup-trial removal or Free-eligibility change is part of 0844; the following
0845 migration replaces new signup bonuses with zero-value eligibility receipts.

### General periods (paid and legacy unrestricted Free)

Remaining allowance is granted minus opening general-credit debt absorbed by
the grant and net settled usage, floored at zero. `opening_debt_micros` records
that already-consumed funding, so a later purchased top-up cannot be mistaken
for unspent plan credit at expiry.
Usage excludes `credit_topup`, `grant`, `manual_credit_grant`,
`plan_credit_grant`, `plan_credit_expiry`, `credit_refund`,
`credit_dispute_hold`, `credit_dispute_release`. Every other type counts;
positive `video_generation_refund` reduces usage only when its original debit
(same account/source identity) belongs to the same period. A reversal of a
pre-plan or older-period debit returns general credit, never inflating the new
period's refundable allowance. For refunds of an expired period's video debits,
a ledger trigger computes the cumulative increase in unspent allowance from
the frozen net usage and all late refunds, subtracting prior refund-expiry
receipts. It uses the same fungible accounting as normal expiry, including
interleaved reversals, rather than attributing funding to individual debits.
That increase expires immediately with workspace-less `plan_credit_expiry`
receipts. Purchased portions survive. Video
admission is prepaid, so video debits cannot create the opening debt repaid by
a later grant. Promotional allocations are
subtracted. Monthly plan credit pays **first** for app use, before any other funding (API
use pays from credits only and is not counted as period usage; see
[billing-origin.md](billing-origin.md)); only
usage beyond the remaining monthly allowance allocates eligible promotional
grants, then other general credit/top-ups. This overrides the original design's
promotional-first order following Bendik's updated product decision. A single
request can exhaust the plan and allocate only its excess to promotions. When
pre-existing general debt has already absorbed the allowance, prepaid
admission cannot recreate it by repeatedly preserving promotional balances.
Both prepaid and post-use allocation cap the monthly budget at positive general
funds; a funding reversal or dispute hold cannot preserve covering promotional
credit by making usage charge an allowance no longer backed by general funds.
All ledger helper writers and both video debit/refund paths share the account
advisory lock and settle ended periods before new ledger writes, independently
of maintenance timing. `beginPlanCreditSettlement` captures one server timestamp
after that lock; expiry selection, plan allocation and ledger `created_at` all
use that same timestamp, even when driver latency crosses the boundary before
the INSERT. Provider/backdated `occurred_at` and transaction-start defaults do
not determine funding. Usage is
bounded by actual grant time and period end/early expiry. No charge settled
before the grant is retroactively paid by it; no queued charge can enter an
already-expired period because its transaction began earlier.

Expiry removes the smaller of remaining allowance and positive **general**
balance. This deliberately refines the design's total-balance wording: totals
include unspent model-scoped promotions, which must not be expired to cover
pre-existing general-credit debt. Separately purchased top-ups never have their
own expiry and survive plan expiry. Running use can still overdraw general
credit; new top-ups repay debt first.

## Free eligibility and seats

`freePlanCreditEligible` requires the organization's actual canonical signup
receipt: `type = grant`, `source_type = verified_signup_trial`, and idempotency
key `verified-signup-trial:v1:<canonical human id>`. Migration 0845 changes new
receipts to **zero micros**, retaining the original issuer path and identity key
without a separate signup bonus. Legacy positive trial receipts remain eligible;
already-issued trial balances are neither changed nor expired by this migration.
The historical source type is retained for compatibility, not a promise of money.

The existing self-service setup receipt is one per verified human, under its
canonical lock. Setup retries cannot issue another witness; additional organizations,
invited users and unverified people cannot obtain one. There is **no backfill**:
old completed setups with no trial receipt remain ineligible, even on replay.

### Signup cutoff (1119)

An owner can additionally set a signup cutoff with
`opengeni_private.set_free_credit_signup_cutoff(timestamptz, text, text, bigint)`
(revision-fenced, audited, owner-only; see
[signup abuse protection](signup-abuse-protection.md#free-credit-signup-cutoff)).
While it is set, `free_plan_credit_eligible` and the Free branch of
`list_subscription_plan_maintenance_accounts` also require the receipt owner's
`auth_users.created_at` to be at or after the cutoff. Every Free issuance path
(the sweep, `grant_plan_credit_period` and `replace_plan_credit_period`, which
delegates to it) goes through that check. Exact replays of an existing receipt
still return it, and existing periods stay spendable until their normal expiry.
A `NULL` cutoff or no revision means no cutoff.

Set the cutoff **before** re-enabling Free in the catalog. To roll back, turn
Free off in the catalog; that does not remove issued periods. Clearing the cutoff is
not a rollback: while Free is on it funds every older eligible owner on the next
sweep. If the signup challenge is disabled, the cutoff alone no longer implies a
CAPTCHA.

The old `OPENGENI_VERIFIED_SIGNUP_TRIAL_CREDITS_ENABLED` environment flag and
`set_verified_signup_trial_credits_enabled` runtime switch no longer gate this
non-monetary witness and cannot restore a bonus. No production config edit is
required to stop signup money after 0845. Keep subscription plans enabled and
configure the free-credit model policy for monthly funding; disabling the legacy
bonus flag is optional and does not disable eligibility. Old switch readings are
historical compatibility telemetry, not the state of monthly funding.

0845 is rolling and changes no historical rows. The preceding scoped-credit
0844 migration still requires its documented maintenance rollout. The enabled
subscription maintenance worker issues the first monthly grant on its next pass
(normally within 60 seconds), and renews at the existing UTC anniversary. The
welcome describes monthly funding only after the billing snapshot confirms it;
it never invents a signup bonus while waiting. Future configured credit amounts
come from the plan catalog rather than hardcoded welcome copy.

Seats count active/provisioning `user:` subjects plus pending, unexpired
invitations, except people at a [seat-exempt email domain](#seat-exempt-email-domains-1895). A bound invitation reserves the same seat as its matching member,
not a second seat during acceptance. `external_user:` and service subjects do
not count. Triggers cover inserts, reactivations and invitation creation/renewal
under the existing `organization-membership:<account>` advisory lock. Existing
over-limit people remain; new additions fail. Previously reserved invitations
may still be accepted without increasing seat usage. Writes that take no new
seat are never refused, even over the limit: binding or re-targeting a pending
invitation that already holds a seat, and an `ON CONFLICT DO NOTHING` insert
for someone with an active or provisioning row (migration 1125). Sign-in
binding isolates each organization: if one organization's binding fails for
any reason, its invitations stay pending and unbound (the next sign-in retries),
the database logs the WARNING "organization invitation binding skipped" with
the organization and SQLSTATE, and the person keeps every other organization.
Unlimited and no-row organizations are uncapped.

### Seat-exempt email domains (1923)

The operator of a deployment can name email domains whose people use no seat in
any organization, for example its own support staff who join a customer's
organization. The list is empty by default, and then nothing changes.

A person is exempt while their own sign-in email is verified and its domain is
on the list (the exact domain; subdomains are separate entries). A pending
invitation is exempt when the person it is bound to is exempt or, while it is
unbound, when its address is at a listed domain. Binding an exempt invitation to
someone who is not exempt needs a free seat like any new invitation. Exempt
people are left out of `seatsUsed` everywhere: the billing snapshot, the people
page and the `P0S01` DETAIL. They still appear in the member list.

Exemption is read live. Taking a domain off the list, or a person changing their
email, makes them count again; as after a downgrade, nobody loses access and new
people are refused until the organization is under its limit. List only domains
whose mailboxes you control: anyone who can verify an address at a listed domain
is free in every organization.

```sh
bun run plans:catalog -- --seat-exempt-domains-history
bun run plans:catalog -- --seat-exempt-domains example.com,example.org \
  --revision 0 --operator <operator-id> --reason 'Support staff do not use customer seats'
bun run plans:catalog -- --seat-exempt-domains none \
  --revision <current-revision> --operator <operator-id> --reason 'Remove the seat exemption'
```

`opengeni_private.set_seat_exempt_email_domains(text[], text, text, bigint)`
compares the expected revision with the current one (0 before the first write)
and fails with `40001` when it changed. Every write appends a row to
`opengeni_private.seat_exempt_email_domain_revisions` with the normalized list,
operator, reason (6-1000 bytes) and database role. It takes effect at once, with
no process cache or redeploy. Runtime roles can neither read the table nor call
the setter; use the migration-owner URL as for the catalog.

SQLSTATE `P0S01` maps through `rethrowMembershipError` and the common error
middleware to HTTP 402 using `ErrorEnvelope`:
`{ error: { status: 402, code: "seat_limit_reached", message, retryable: false,
requestId, details: { seatLimit?, seatsUsed?, upgradePlan?, upgradePlanLabel?,
action?: { type: "upgrade", href: "/billing" }, askOwner? } } }`. `seatLimit` and `seatsUsed`
come from the trigger's DETAIL when it parses.
The refusal names one fix: the cheapest self-service plan above the current one
with room for one more person, else Enterprise (`seatUpgradePlan` in
`@opengeni/contracts/seat-upgrade`). The message is "Upgrade to Pro to add more
people." (or Max) or "Talk to us about Enterprise to add more people.". It is
"Organization seat limit reached. Upgrade your plan to add people." when
subscription plans are off, billing is not Stripe, the catalog read fails, the
DETAIL is missing or malformed, or no plan adds the seat.
A caller without `billing:manage` in the organization (an admin who can invite)
gets "Ask an organization owner to upgrade to Pro." (or Max; "Ask an
organization owner about Enterprise."; "Ask an organization owner to upgrade
the plan to add people." without a named plan), `details.askOwner: true` and no
`action`. If the caller's permissions can't be read, the upgrade copy stays.
A current plan whose price is unknown is only pointed at Enterprise.
Accepting an invitation never needs a new seat; if it is ever refused, the
invitee gets "This organization is full. Ask an organization owner to upgrade."
with `details.askOwner: true`.
The SDK exposes `code`, `details.action` and the request reference on
`OpenGeniApiError`; this is a known, non-retryable refusal, not an unknown outcome.
The people UI also recognizes the historical flat refusal and a generic 402
when the verified plan's seat usage is at its limit. The invite page shows the
notice "Your plan's seat limit is reached" as soon as the plan is full and after
a refusal. The plan named has room for everyone in the form (the server's plan
is the fallback without a catalog). People who manage billing get one button
that names it ("Upgrade to Pro", or "Talk to us about Enterprise"); everyone else is told to ask an organization
owner to upgrade to it, also when restoring someone is refused. Other failures
in the same batch are shown beside the notice. The seat count is re-read from
the server whenever members or invitations change, keeping the previous plan
until the read answers.

## Billing/UI contract

`BillingBalance.plan` is optional/nullable. It is null for unenrolled accounts;
otherwise it contains `key`, `label`, `status`, `creditGrantedMicros`,
`creditRemainingMicros`, `creditPendingExpiryMicros`, nullable `periodResetAt`, nullable `seatLimit`,
`seatsUsed`, `cancelAtPeriodEnd`, optional `creditScoped`. This last field describes
the granted period, not just current plan state (which can advance before invoice
payment). Scoped monthly balances also appear in `promotionalCredits` with
`planCredit: true`, the current covered models, and no voice benefit. This supplies
catalog `creditFunding: "promotional"`, the picker’s **Free credits** hint and the
uncovered-model free-credit-gap message without separate client eligibility logic.
Billing displays the monthly amount once and does not subtract scoped allowance
from general credit. Existing balance/general/promotional fields
exclude an ended, unavailable allowance even before its physical expiry row
is written; `creditPendingExpiryMicros` shows that ledger/projection difference.
Reads remain lock-free. The next ledger writer settles it under the account
lock before admitting or recording fresh funding/usage, so late post-use
charges cannot spend it or hide debt. The existing billing routes return this shared
snapshot, and the SDK re-exports `BillingPlanBalance`, `SubscriptionPlan`, and
`SubscriptionPlanCatalog` alongside `BillingBalance`.

Own subscriptions (Codex, Claude, SuperGrok) need a plan that includes them
(`planIncludesOwnSubscriptions`); Send is refused otherwise. So that people
hear it before Send, `GET /v1/workspaces/:id/model-catalog` returns
`ownSubscriptionPlan: { key, label, monthlyPriceMicros }` and the same
`requiredPlan` on each own-subscription model while the organization's plan
doesn't include them. The plan named is the cheapest self-service plan with a
price that does (`ownSubscriptionUpgradePlan` in
`@opengeni/contracts/billing-origin`), read from the runtime catalog. Both
fields are absent when plans are off, the account is legacy, the plan already
includes them (also while its payment has lapsed: upgrading isn't the fix, and
Send still says why), the catalog sells no such plan, or the catalog can't be
read. An organization without a plan row is named the plan, as admission
refuses it too. Connect pages and
onboarding then say "Using your own subscription needs Pro ($100/month).", the
picker labels those models "Needs Pro" and keeps them selectable, and the new
chat page shows a notice before Send when one is chosen. That notice has one
action: "Upgrade to Pro" for people who manage billing, otherwise "Ask an
organization owner to upgrade to Pro." When one is connected but not chosen,
the same notice shows once and can be dismissed for that organization on that
device.

New endpoints use the existing selected-organization permissions and require
Stripe billing plus the deployment switch:

| Endpoint | Request → response |
| --- | --- |
| GET `/v1/billing/subscription/plans` | Optional `accountId` query → `BillingSubscriptionCatalog` |
| POST `/v1/billing/subscription/checkout` | `CreateSubscriptionCheckoutRequest` → `CreateSubscriptionCheckoutResponse` |
| POST `/v1/billing/subscription/upgrade` | `ChangeBillingSubscriptionRequest` → `BillingSubscriptionChange` |
| POST `/v1/billing/subscription/change` | `ChangeBillingSubscriptionRequest` → `BillingSubscriptionChange` |
| POST `/v1/billing/subscription/cancel` | `CancelBillingSubscriptionRequest` → `BillingSubscriptionChange` |
| POST `/v1/billing/subscription/portal` | `CreateBillingPortalRequest` → `CreateBillingPortalResponse` |

Checkout/change requests require `planKey` and a UUID `idempotencyKey`;
cancellation requires the UUID. `accountId` is optional. Checkout also accepts
optional `successUrl`/`cancelUrl`. Reuse a UUID for retries of the same action,
not for a different action. The catalog returns `accountId`, `revision`, plans
with `selfService` availability and the current balance `plan`. Checkout returns
`checkoutSessionId` and `url`; changes return `subscriptionId`, `planKey`,
`effectiveAt` and `cancelAtPeriodEnd`. SDK methods mirror these routes.

Subscription Checkout reuses the serialized Stripe customer and automatic tax.
Organization metadata lives on the subscription, not a PaymentIntent, so
subscription payments do not enter existing top-up refund/dispute handlers.
`customer.subscription.created/updated/deleted`, `invoice.paid` and
`invoice.payment_failed` re-fetch current Stripe state. Only a paid invoice
whose line matches the current item, price and period can grant/replace credit.
Stripe v22 periods come from subscription items; invoice subscription identity
comes from `invoice.parent.subscription_details.subscription`.

Upgrade uses `billing_cycle_anchor=now`, `proration_behavior=always_invoice`
and `payment_behavior=error_if_incomplete`, then synchronizes the paid invoice.
Downgrade uses a period-end schedule; cancellation sets `cancel_at_period_end`.
An initial `incomplete` subscription leaves existing Free credit and seats
unchanged. Terminal/unpaid events expire only funding belonging to that Stripe
subscription, never an unconsumed Free allowance from before checkout.
Duplicate subscriptions are marked, canceled and their duplicate-period paid
charges refunded idempotently. Historical legitimate invoices are excluded.
Stripe products/prices, webhook activation and period-end portal configuration
are operator prerequisites; ordinary subscription refunds/disputes are manual.

## Durable mutation retries

Mutation retries use the durable journal described in
[Stripe subscription operation receipts](billing-subscription-operations.md).
`billing_subscription_operations` has composite primary key
`(account_id, operation_key)` and fields `kind`, `request`, `intent`, nullable
`result`, `created_at`, nullable `completed_at`. The original target/parameters
commit before provider mutation. Completed results are immutable; conflicting
UUID reuse is rejected. Pending outcomes require retrying the same UUID, rather
than issuing another action that could overwrite recovery metadata. SQL seams:

```sql
begin_billing_subscription_operation(uuid, uuid, text, jsonb, jsonb) -> jsonb
complete_billing_subscription_operation(uuid, uuid, jsonb) -> jsonb
```

Corresponding DB exports are `beginBillingSubscriptionOperation`,
`completeBillingSubscriptionOperation`, `getBillingSubscriptionOperation` and
`assertBillingSubscriptionOperationRoot`. Use the existing Stripe service rather
than wrapping it in an outer transaction: its two phases must independently
commit the intent and then the result. Receipt migration 0796 is also maintenance.

## Maintenance

When enabled, `subscription-plan-maintenance` runs at startup and every 60
seconds. Each pass handles 50 account IDs (validated maximum 100), expires ended
periods and enrolls missing Free state. Only actual trial recipients get grants.
Free periods follow the organization's original creation day/time in UTC,
clamping short months without drift (January 31 → February 28 → March 31).
Only the current period is granted; there is no catch-up/backfill. The original
Free receipt prevents regranting after a paid→Free transition in the same interval.
Ended canceled/unpaid/incomplete_expired Pro/Max state may return to Free;
active/retrying paid plans, unended paid periods and Enterprise are preserved.

`@opengeni/db` exports `listSubscriptionPlanMaintenanceAccounts(db, limit?)`,
`subscriptionPlanMaintenanceDue(db)` and `maintainSubscriptionPlans(db,
{batchSize?, onError?})`. The result reports `examinedAccounts`, `expiredPeriods`,
`enrolledFreeAccounts`, `grantedFreePeriods` and `failedAccounts`. Each account
uses its own transaction, organization fence before credit lock. Repeated or
concurrent passes converge on immutable grant/expiry receipts. Discovery uses
an explicitly inventoried, owner-bound read-only RLS capability:

```sql
opengeni_private.list_subscription_plan_maintenance_accounts(integer) -> SETOF record(account_id uuid)
opengeni_private.subscription_plan_free_anniversary(timestamptz, timestamptz)
  -> TABLE(period_start timestamptz, period_end timestamptz)
```

The per-account helpers are trusted backend primitives; the deployment switch
is enforced at the API and worker scheduling boundaries, not by database env
configuration. Migration 0798 adds the inventory capability after maintenance
migration 0797; deploy both together with the compatible binary.
