# Signup and promotional-credit abuse protection

These controls separate human signup verification from eligibility for free funding.
They do not classify every automated user as abusive: legitimate agents, paid
funding, and customer model credentials retain their existing authority.

## Signup challenge

The managed browser signup boundary supports Cloudflare Turnstile. Enable it with
`OPENGENI_SIGNUP_CHALLENGE_ENABLED=true`, a site key, a secret key, and explicit
comma-separated `OPENGENI_SIGNUP_CHALLENGE_HOSTNAMES`. The stock console receives
only the public site key. Test keys are rejected outside local/test environments.
Self-hosted installations default to disabled. Managed deployment artifact generation
preserves all four settings in the private runtime Secret and reports missing
keys/hostnames when enabled; the secret key never enters generated Helm values.

`apps/api/src/auth/signup-challenge.ts` verifies tokens with Siteverify before
password hashing or new-user creation. The response must match the `signup`
action, an exact configured hostname, and a fresh timestamp. Verification has a
five-second timeout and fails closed. Cloudflare enforces single use. Neither
client-supplied verification flags nor a direct Better Auth API call bypass the
user-create backstop.

OAuth signup carries the successful challenge through server-owned login state,
bound to its provider and an expiry. Continue with Google or GitHub signs in or
creates the account from either tab and from the add-account window, so every
click first runs the challenge invisibly (`execution: "execute"`,
`appearance: "interaction-only"`); the widget appears inline only when Cloudflare
asks for interaction, and the login continues once it is solved. The click skips
the challenge while new accounts are paused. A social start whose token fails
verification, or a click whose challenge fails, still starts the login without
proof: an existing user signs in, and a new user is refused at the callback with
`signup_challenge_required`. Consuming a token on an existing-user sign-in is
harmless: it was minted for that click, and the proof only matters when the
callback creates a user. Email sign-up keeps its visible widget. This is
distinct from organization invitations.

With `OPENGENI_SIGN_IN_CHALLENGE_ENABLED=true` (default `false`; takes effect
only while the signup challenge is on), email sign-in
(`POST /v1/auth/sign-in/email`) requires the same challenge, against credential
stuffing. The client config then reports `signInChallengeRequired: true` and the
Sign in tab shows the same
visible widget and sends its token as `signupChallengeToken`, verified by the
same Siteverify path (same `signup` action, hostnames and freshness) before
Better Auth checks the password. Refusals use sign-up's error shape and codes
(`SIGNUP_CHALLENGE_REQUIRED`, `SIGNUP_CHALLENGE_FAILED`, retryable
`SIGNUP_CHALLENGE_UNAVAILABLE`), so a nonexistent email and a wrong password
look the same to a script. Passkey, Google and GitHub sign-in, and the
session-set login window (`/v1/auth/session-set/transactions/email-password`),
are separate routes and unaffected. There is no exemption: scripts that sign in
with an email and password (`scripts/integration-eval` with
`OPENGENI_EVAL_LOGIN_EMAIL`, the dev seed scripts, the launch-burst probe's
legacy path, and opengeni-ops' release acceptance canary and email-mode
synthetic probe) work only where this setting is off; move them to an API key
or another session source before turning it on. Mobile, desktop and the CLI
sign in through the web page and get the widget there.

The browser must reach `https://challenges.cloudflare.com` for the widget and the
API must reach its Siteverify endpoint. A deployment CSP must allow the provider's
script and frame. Validate the actual managed domain and OAuth callback on staging
with deployment-owned keys before enabling production. Mocked verification tests
cannot establish a real provider configuration or browser network policy.

Cloudflare's [Free plan](https://developers.cloudflare.com/turnstile/plans/) offers
unlimited challenges and verifications. No paid fraud API or Enterprise device-ID
feature is required. Ordinary application compute, database, and email costs remain.

## Automatic detection

`0982_promotion_abuse_detection.sql` stores forward-only machine possession proof.
The API writes a proof only after verifying an Ed25519 renewal signature for the
exact enrollment credential generation. The Rust agent immediately performs that
signed renewal after enrollment. Merely submitting a public key, a project path,
an email domain, or prompt text is not proof and cannot trigger a hold.
Historical unverified enrollment keys are not backfilled as verified identities.

The first rule requires a shared proven key, at least three distinct verified
signup recipients whose organizations were created within 24 hours, and at least
two recipients having consumed 90% of a Free allowance. Expiry does not count as
consumption. Only recent organizations within seven days participate. Evidence is
bounded; oversized ambiguous cohorts are not automatically adjudicated. Matching
does not propagate transitively. Manual decisions always take precedence.

The existing `free_plan_credit_eligible` seam evaluates before free issuance and
spendable-balance admission. Detection modes are `off`, `observe`, and `enforce`.
Observe records evidence without changing decisions; enforce can hold only the
current account. This is a targeted free-credit farming rule, not a universal bot
classifier: new keys, no connected machine, slower rotation, and human CAPTCHA
solvers may evade it. Disposable-email, IP reputation, fingerprinting, and content
classification are not implemented by this change.

## Signup network velocity

`1354_signup_network_velocity.sql` adds a second rule for farms that never connect
a machine: many new self-serve organizations from one network. A real company
normally has one person set up an organization and invite colleagues, so several
new organizations from one address in a day are unusual. Observed farms reached 12
new organizations per hour and 21 per day from one address; real groups sharing an
address were at most three or four organizations.

**Record.** A new self-serve owner is a `self_service_organization_setup_receipts`
row, created by `POST /v1/auth/organization-onboarding` or the older first
organization route `POST /v1/organizations` (both write the same receipt and
both pass the signup network since `1471`). When that receipt is
written, the existing setup trigger records one
`opengeni_private.signup_network_sources` row: the account, the owner user, the
setup time and two keyed hashes. The API derives the HMAC key from the existing
Better Auth secret (no new secret) and hashes the trusted client and its /24
(IPv4) or /48 (IPv6) prefix. The client is the IPv4 address or the IPv6 /64, the
same unit the request rate limiter uses, because one client normally controls a
whole /64; an IPv4-mapped IPv6 address counts as IPv4. Raw addresses are never
stored. Recording happens in every mode, so counts exist
before the rule is switched on. When the trusted client address is unknown
nothing is recorded, so unknown sources never group. Recording is best-effort and
never fails organization setup. Invited members never get a setup receipt, so
they are never recorded, counted or held. Rotating the Better Auth secret starts
new groups. Records older than 90 days are deleted a few at a time as new ones
arrive, except for accounts that are still held.

**Settings.** Owner-only and revision-fenced like the signup cutoff: every write
names the expected revision (0 before the first write, `40001` when stale) and
appends a row with the operator, reason and database role to
`opengeni_private.signup_network_velocity_revisions`. Runtime roles can neither
read the settings, sources or evidence nor write them.

| Setting               | Default | Why                                                                                                                                                                     |
| --------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`                | `off`   | `observe` records evidence, `enforce` also holds. Migrations stay inert.                                                                                                |
| `windowHours`         | 24      | Farms create 21 accounts per day from one address.                                                                                                                      |
| `exactHoldThreshold`  | 3       | Hold from the 3rd new organization from one address (IPv6: one /64) within the window. Catches farms early; the largest real groups were 3-4, so release must be quick. |
| `prefixHoldThreshold` | none    | /24 and /48 groups are a weaker signal (shared ISPs, offices, mobile carriers): recorded and shown in evidence, but they hold only if an operator sets a threshold.     |
| `rateLimitEnabled`    | off     | Refuse extreme bursts at the organization step.                                                                                                                         |
| `rateLimitMax`        | 5       | Per exact address per rolling hour; the 6th is refused. Far above any real pattern, well below the 12/h farms.                                                          |

**Detect and hold.** `free_plan_credit_eligible` (before Free issuance and in
spendable-balance admission) evaluates the current account only, under its own
account lock. For an account set up within the last seven days it counts distinct
self-serve organizations with the same address hash set up within the window of
this account's setup (including itself), and the same for the prefix. An
unexpected failure of this rule is logged and skipped, so it never blocks
admission or Free issuance. In
`observe` or `enforce` it records an observation with policy version
`ip-velocity-v1` when a group has two or more members: group sizes, thresholds,
the rule id, a short group reference and up to 20 setup times. Evidence has no
address or email. In `enforce`, when the exact count reaches the threshold, it
holds the account as `service:promotion-detector`. It never overwrites a manual
decision and never re-holds an account an operator released. The rule does not
wait for Free credit to be consumed. Groups are read with a bound of 501; a
larger group still meets any threshold.

**Sign-in networks (`1471`).** The signup address alone misses setups whose
request carried no signup network (before `1471`, every `POST /v1/organizations`
setup) and farms that rotate the setup address. Since `1368` the database records
every new owner's sign-in networks (keyed hashes of `auth_sessions` addresses,
owners only), and `1471` can count them in the same rule: for each exact network
the owner signed in from within the window of the setup (newest 5), the new
self-serve organizations set up within the window whose owners signed in from that
network within the window of their own setup, including this one. This leg has
its own setting, `signInNetworkMode` (`off` until set, then `observe` or
`enforce`), because the threshold was tuned on one address per setup. In
`enforce`, when the largest group reaches `exactHoldThreshold`, it holds with rule
`ip-velocity-sign-in-v1`. Evidence adds `signInGroupSize`, `signInGroup` (a short
reference under the database key, never comparable with `addressGroup`),
`signInGroupSetupTimes` and `signInNetworkMode`. Before counting, the owner's newer
sign-ins are recorded, so a sign-in after setup counts too. An organization without
a signup network is evaluated from its recorded setup time (kept 15 days). "Within
the window" is the overlap of a network's first and last recorded sign-in with it,
an approximation. Loopback, unspecified, link-local, private and shared
(100.64/10) session addresses are never networks. While the leg is on, the setup
trigger also lists recent same-sign-in-network organizations (at most 51 in all)
for the after-commit evaluation. Every read is bounded (200 candidates per
network, 501 per group). The leg fails in its own block and never undoes the
signup network result; it is skipped when that already holds. Manual decisions
and releases are never overwritten, and prefixes still never hold on their own.

Incident (15 Nov 2026): 665 owners created organizations through
`POST /v1/organizations` from about 50 addresses in under four hours. That route
did not pass the signup network, so the rate limit and this rule never saw them,
and none was held.

After a new setup commits, the API also evaluates the other recent same-address
organizations, sequentially and each in its own account transaction, so reserve
farm accounts are held before they spend and appear for review. Failures are
logged and never fail setup; the per-account evaluation remains the backstop.

Holds use the existing promotion decision: sign-in, the app, invited members,
purchased credit, top-ups and paid-plan allowances are untouched, and the console
shows the existing held-credit notice with **Request review**. Holds withhold
funding only while funding enforcement (`--enforcement on`) is on.

**Rate limit.** With the rate limit on, organization setup from an address that
already has `rateLimitMax` new self-serve organizations in the last hour is
refused before anything is created, with HTTP 429 and the message "Too many new
organizations were created from your network in the last hour. Please try again
later, or ask a teammate to invite you to their organization." Refusing at the
organization step, not at user creation, means existing users and invited members
are never affected: the account can still sign in and accept invitations. An
idempotent replay of a committed setup is never refused. If the settings or the
count cannot be read, setup proceeds (fail open) and a warning is logged.

### Operator commands

All commands print JSON. Network groups appear only as 16-hex references of the
keyed hash; emails appear only as domains.

```sh
# Current settings and revision
bun scripts/operator/promotion-decisions.ts --network-velocity
# Observe first, then enforce (only the flags given change)
bun scripts/operator/promotion-decisions.ts --network-velocity-set --mode observe \
  --revision 0 --operator <operator-id> --reason 'Observe signup network velocity'
bun scripts/operator/promotion-decisions.ts --network-velocity-set --mode enforce \
  --revision <current-revision> --operator <operator-id> --reason 'Hold same-network farms'
# Rate limit on (or off), optional maximum; thresholds and window
bun scripts/operator/promotion-decisions.ts --network-velocity-set --rate-limit on \
  --rate-limit-max 5 --revision <current-revision> --operator <operator-id> \
  --reason 'Refuse extreme same-network bursts'
bun scripts/operator/promotion-decisions.ts --network-velocity-set --exact-threshold 3 \
  --window-hours 24 --prefix-threshold none --revision <current-revision> \
  --operator <operator-id> --reason 'Reset thresholds to defaults'
# Review pending detector holds of this rule, per account and per network group
bun scripts/operator/promotion-decisions.ts --network-holds --limit 200
# Capture denied and held owners' sign-in networks again (safe to repeat)
bun scripts/operator/promotion-decisions.ts --network-capture-flagged
# Release or deny one account (existing revision-fenced decision path)
bun scripts/operator/promotion-decisions.ts --account <uuid> --decision eligible \
  --revision <current-revision> --operator <operator-id> --reason 'Normal app use'
bun scripts/operator/promotion-decisions.ts --account <uuid> --decision denied \
  --revision <current-revision> --operator <operator-id> --reason 'Same-network farm'
# Rollback: release every current detector hold of this rule (try --dry-run first)
bun scripts/operator/promotion-decisions.ts --network-release-holds --dry-run \
  --operator <operator-id> --reason 'Roll back network velocity holds'
bun scripts/operator/promotion-decisions.ts --network-release-holds \
  --operator <operator-id> --reason 'Roll back network velocity holds'
```

`--network-holds` lists, per held account: decision and revision, signup and
setup times, email domain, exact and prefix group sizes, chats and sessions,
sign-in group size and reference,
direct model API spend versus in-app spend, Free credit granted and used, and the
current held balance; per group: recent organizations and held accounts. The same
operations are available through the opengeni-ops `promotion-decisions` workflow
(`network-velocity`, `network-velocity-set`, `network-holds`,
`network-release-holds`, and `decision` for single accounts). A dry run lists the
accounts and revisions it would release. Bulk release writes operator `eligible`
decisions, so the released accounts are not held again.

### Reviewer rules

These apply to people and to agent reviewers using the JSON output.

- Release (`eligible`) accounts with normal app use: chats or sessions in the
  product, not only direct model API calls.
- Deny clear farm groups: large same-address groups whose accounts have zero chats,
  spend only through the direct model API and use throwaway domains.
  `ip-velocity-sign-in-v1` groups are judged the same way.
- Leave anything unclear held for a human.
- Always use the current revision and give a reason.
- Never act on prefix-only evidence.

### Rollback

Set `--mode off` to stop new observations and holds (and
`--sign-in-network-mode off` for the sign-in leg). Release existing detector
holds of this rule with `--network-release-holds`. Turn the rate limit off with
`--rate-limit off`. The migration is additive; recorded sources and history stay
for review.

## Denied network

`1368_signup_denied_network.sql` adds a third rule (`denied-network-v1`) for farms
that come back in small waves: a few accounts after a quiet period on an address
already used by denied accounts never reach the velocity threshold. It holds the
Free credit of a new self-serve owner whose exact network (IPv4 address or IPv6
/64) was used, in the 90 days up to their organization setup, by an account with
a `denied` decision or a currently `held` account, even when it is the only
signup from that network in the window. Real shared addresses (offices, carrier
NAT) exist, so it holds for review rather than denying.
Holds placed by this rule do not count as matches themselves, so a hold never
spreads from one shared network to the next; once an operator denies such an
account, its networks count.

**Networks compared.** Two sources, each exact network only; /24 and /48
prefixes never take part:

- Signup: the API's address hash of 1354 (`signup_network_sources`) of the new
  organization against those of denied or held accounts.
- Sign-in: the networks of the new owner's sessions against those of the owners
  of denied or held accounts. Better Auth already stores session addresses
  (`auth_sessions.ip_address`); the database reduces each to its exact network and
  keeps only an HMAC-SHA256 under a random per-schema key
  (`opengeni_private.signup_network_session_keys`) that runtime roles cannot read.
  The key is in the same database, so anyone with the database owner's access or
  a full dump could recover IPv4 addresses by trying every address; the hashes
  protect against runtime roles, logs and exports, not against the owner. Rows
  live in
  `opengeni_private.signup_network_owner_addresses` (account, keyed hash, first
  and last sign-in); they hold no address or email. A session's use is its
  creation (sign-in) time; refreshes do not extend it, since the stored address
  is the sign-in address.

The new owner's session networks are recorded at organization setup, and again
at each evaluation while the setup can still be evaluated (seven days) when the
owner has signed in since (`1375_signup_denied_network_later_sign_ins.sql`).
Farms set up from a fresh address and sign in from their usual network a minute
later, so a sign-in after setup must count. The refresh is one indexed look-up
of the owner's newest sessions and writes only when a newer sign-in has a
network; if it fails, the evaluation still uses what is already recorded. The
signup network (the API's key) and the sign-in networks (the database's key)
use different keys, so they are never compared with each other. When an
account becomes `denied` or `held`, the decision setter captures its owner's
session networks (newest 200 sessions in the last 90 days) and remembers the
owner (`opengeni_private.signup_network_flagged_owners`), so the networks
outlast the sessions. Sign-ins after the decision are captured when the capture
runs again (`--network-capture-flagged`). Setup itself only writes the new
account's own rows. `1369_signup_denied_network_backfill.sql`, in its own
transaction so 1368's settings lock is not held meanwhile, captures every
account already denied or held, account by account, including those decided
before 1354; a failure is a migration warning with counts, and
`--network-holds` reports `deniedNetworkCoverage` (denied or held accounts, how
many owners are captured, how many have no self-serve owner to capture, and the
oldest capture). Re-run the capture with `--network-capture-flagged`, for
example daily while the rule is on, so that sign-ins after a decision are
included. Only account owners are recorded: invited members
are never recorded, counted or held. Released (`eligible`) accounts stop
counting. Rows not used for 97 days are removed a few at a time.

**Setting.** `deniedNetworkMode` in the 1354 settings (same owner-only,
revision-fenced writes), default `off`, independent of the velocity `mode`:
`observe` records a `denied-network-v1` observation with the matched denied and
held account counts, how they matched (`signup`, `sign-in`), up to 20 matched
account UUIDs and the last use time; `enforce` also holds as
`service:promotion-detector`. Hold semantics are those of the velocity rule: the
current account only, evaluated after setup and lazily at Free issuance and
admission for seven days after setup; never over a manual decision or an operator
release; failures are logged and skipped (fail open); capture and recording never
fail setup. Sign-in, the app, purchased credit and paid allowances are unaffected
and the console shows the held-credit notice with **Request review**.

```sh
bun scripts/operator/promotion-decisions.ts --network-velocity-set --denied-network-mode observe \
  --revision <current-revision> --operator <operator-id> --reason 'Observe denied networks'
bun scripts/operator/promotion-decisions.ts --network-velocity-set --denied-network-mode enforce \
  --revision <current-revision> --operator <operator-id> --reason 'Hold signups from denied networks'
# Review: --network-holds lists both rules; denied-network holds carry
# reason "Network used in the last 90 days by a denied or currently held account"
# and a deniedNetwork evidence block.
bun scripts/operator/promotion-decisions.ts --network-holds --limit 200
# Sign-in network leg (migration 1471): observe first, then enforce
bun scripts/operator/promotion-decisions.ts --network-velocity-set --sign-in-network-mode observe \
  --revision <current-revision> --operator <operator-id> --reason 'Observe sign-in network velocity'
# Rollback of this rule only
bun scripts/operator/promotion-decisions.ts --network-release-holds --rule denied-network-v1 \
  --dry-run --operator <operator-id> --reason 'Roll back denied network holds'
```

Reviewers apply the rules above. A denied-network hold whose matches are only
held accounts (no denied ones) or a single old sign-in deserves a closer look
before denial. Rollback: `--denied-network-mode off`, then release with
`--network-release-holds --rule denied-network-v1`. Without `--rule`,
`--network-release-holds` releases the holds of every rule listed here.

## Email clusters

`1489_signup_email_cluster.sql` adds `email-cluster-v1` for farms that rotate
networks: many new organizations whose owners use one throwaway or alias-relay
mail domain, or setups scripted within the same seconds. Every new self-serve
organization (first ones and additional ones, 1484) records the class of its
owner's mail domain and, for a non-public domain, a keyed hash of it under the
1368 key (`opengeni_private.signup_owner_email_domains`; no address or domain is
stored; rows kept 45 days). Classes: `reserved` (`.test`, `.example`,
`.invalid`, `.localhost`, `.local`, `example.com/.net/.org`; never counted),
`public` (large mail providers such as Gmail, Outlook, iCloud, Yahoo, Proton,
Posteo or regional ISPs), `relay` (shared relays such as SimpleLogin, Firefox
Relay, DuckDuckGo or Apple's private relay, used by many unrelated people),
`personal_relay` (a per-person subdomain of addy.io, anonaddy or 33mail, or of a
dynamic DNS host such as DuckDNS, No-IP, Dynu or FreeDDNS; grouped on the full
subdomain, never on the shared parent), `academic` (`.edu`, `.ac.*`), `company` (any other
domain) and `unknown`.

Three legs, each with its own mode:

- Burst (`signup-burst-v1`, `burstMode`, `enforce`): `burstHoldThreshold` (4)
  organizations set up within `burstWindowSeconds` (10) through the same
  provider (a shared relay, a per-person relay service or a dynamic DNS host; a
  same-second batch through one is a farm), or with the same domain group and the
  same signup network. A burst that shares only a network, or only a company or
  academic domain (a workshop, classroom or office onboarding colleagues), and a
  burst of unrelated public or unknown domains are observed only.
- Denied domain (`email-denied-domain-v1`, `deniedDomainMode`, `enforce`):
  `deniedDomainHoldThreshold` (2) distinct denied organizations with the same
  company, academic or personal relay domain, set up in the
  `deniedDomainLookbackDays` (30) before this one; for a per-person relay or
  dynamic DNS name (one person) one denied organization is enough. Public
  providers and shared relays never propagate a denial, and an academic domain is observed only.
  Holds never propagate; only denials do.
- Domain (`email-domain-v1`, `emailDomainMode`, `observe`):
  `emailDomainHoldThreshold` (3) distinct owners with the same company or
  personal relay domain set up within `emailDomainWindowMinutes` (60). Observed
  by default, because a company or workshop can sign several colleagues up in an
  hour; shared relays and academic domains never group here.

The defaults come from hosted production's self-serve setups (60 to 90 days):
no legitimate company domain set up more than 2 organizations in an hour, every
domain with 3 or more in an hour was a throwaway farm, and outside one abuse
incident no 10 seconds saw more than 2 setups. Invited members never count.

**Setting.** `emailDomainMode`, `burstMode` and `deniedDomainMode` in the 1354
settings (`off`, `observe`, `enforce`), with the thresholds and windows above.
Evaluated
after setup (the setup lists this organization and its recent domain and burst
peers in `opengeni.signup_email_cluster_evaluate_accounts`, so the first
members of a burst are held too) and lazily at Free issuance and admission for
seven days after setup. Hold semantics are those of the other rules: current
account only, never over a manual decision or an operator release, fail open.
Evidence carries the domain class, a 16-hex domain group, group sizes and
settings; reviews show the owner's email domain as for the other rules.

```sh
bun scripts/operator/promotion-decisions.ts --network-velocity-set --burst-mode observe \
  --revision <current-revision> --operator <operator-id> --reason 'Observe signup bursts'
bun scripts/operator/promotion-decisions.ts --network-velocity-set --email-domain-mode enforce \
  --revision <current-revision> --operator <operator-id> --reason 'Hold same-domain farms'
bun scripts/operator/promotion-decisions.ts --network-velocity-set --email-domain-threshold 4 \
  --burst-threshold 5 --revision <current-revision> --operator <operator-id> --reason 'Loosen'
bun scripts/operator/promotion-decisions.ts --network-release-holds --rule email-cluster-v1 \
  --dry-run --operator <operator-id> --reason 'Roll back email cluster holds'
```

Rollback: `--burst-mode off --denied-domain-mode off` (and `--email-domain-mode
off`), then release with
`--network-release-holds --rule email-cluster-v1`.

### Disposable inboxes and slow domain groups

`1493_signup_disposable_mail.sql` adds two more legs to `email-cluster-v1`:

- Disposable mail (`disposable-mail-v1`, `disposableMailMode`, `enforce`): the
  owner's mail domain, or one of its MX hosts, is a temporary-inbox service.
  At setup (first and additional organizations) the API resolves the domain's
  MX, bounded by `OPENGENI_SIGNUP_MAIL_MX_LOOKUP_TIMEOUT_MS` (1500; 0 turns the
  lookup off), cached for an hour, and matches the domain and the MX hosts
  against a built-in list of temporary-inbox services
  (`apps/api/src/auth/signup-mail.ts`) plus
  `OPENGENI_SIGNUP_DISPOSABLE_MAIL_DOMAINS` (comma separated; a name matches
  itself and its subdomains). Only the flag reaches the database
  (`mail_signal`: `disposable` or `clear`); a slow or failed lookup records
  nothing (fail open). Anyone can read such an inbox, so the address proves no
  person; the list never names general mail hosts that real companies use, or
  forwarders that deliver to the person's own inbox.
- Slow domain (`email-slow-domain-v1`, `slowDomainMode`, `enforce`):
  `slowDomainHoldThreshold` (3) distinct owners on the same company or
  personal relay domain within `slowDomainWindowHours` (24), and none of those
  organizations ever admitted a model call. A farm signs owners up one a minute
  over hours and never uses them; once any colleague of a company has started
  working, its group is not held. Public providers, shared relays and academic
  domains never group here. Use is stamped once per organization
  (`first_admitted_at`) by a model-call admission; nothing reads other
  organizations' usage. The hold lifts itself: when a held colleague sends a
  model call, that admission stamps the use, finds the group used and
  releases its own slow hold (`email-slow-domain-released-v1`) before the
  eligibility check, so the call proceeds. Every other organization of the
  group releases the same way at its own next evaluation. Only a detector
  hold whose current rule is `email-slow-domain-v1` is released; manual
  decisions and holds from other rules are never touched.

Sizing (hosted production person lifecycle since June 2026, about 720
non-public owner domains): 3 or more owners on one non-public domain within 24
hours with no earlier use by any of them happened on 38 domains, all throwaway;
real company groups had used the product before their third owner signed up.
About 560 of those domains received mail at temporary-inbox MX hosts. How fast
an address is verified is not a signal: two thirds of all email signups verify
within 10 seconds.

```sh
bun scripts/operator/promotion-decisions.ts --network-velocity-set --slow-domain-mode observe \
  --revision <current-revision> --operator <operator-id> --reason 'Observe slow domain groups'
bun scripts/operator/promotion-decisions.ts --network-velocity-set --disposable-mail-mode off \
  --slow-domain-threshold 4 --slow-domain-window-hours 12 \
  --revision <current-revision> --operator <operator-id> --reason 'Loosen'
```

During the rollout, previous-release pods record no mail signal and stamp no
use, so a group whose members only used the product through them looks
unused. Rollback: `--disposable-mail-mode off --slow-domain-mode off`, then
release with `--network-release-holds --rule email-cluster-v1`.

### Rapid additional organizations

An unpaid person's second and later additional organizations created within 24
hours of their first organization start held (rule
`additional-organization-v1`, migration 1491). The first additional
organization is never held by this rule, and a person who owns or administers
any paying organization (paid plan, Enterprise, Stripe or a credit top-up) is
exempt. In the last 60 days every farm additional organization was created
within 24 hours, while the few real people who did so created only one. The
check fails open. Rollback: release with
`--network-release-holds --rule additional-organization-v1`.

A detector hold on an additional organization (this rule or any other signup
rule) restricts only that organization. It doesn't follow the person: their
other organizations aren't linked-restricted, and it doesn't trigger the
linked-owner hold on their next organization. A manual operator denial or
reviewer decision still follows the person as before.

## Card verification

Migration `1494_card_verification_gate.sql` adds a deployment-wide gate,
off until an operator turns it on. While it is on, an unpaid organization
(Free or plan-less, never bought credit, no Stripe subscription) needs a card
its owner verified before it:

- starts a sandbox box. Every box-start path goes through sandbox admission
  (agent turns, terminals and commands, background processes,
  Browser/ComputerSessions, viewers). A refusal has reason `card_required`
  and code `sandbox_card_required`: an agent turn fails with it (not
  retried), API surfaces answer 403 (viewers 429) with `details.code`. Joining
  a box that is already running, and a Connected Machine, are never refused.
- receives Free monthly credit (`free_plan_credit_eligible` and the
  subscription maintenance inventory).

Card trial: before the card, an agent turn may still start a box until the
organization has used its tier's `cardTrialBoxSeconds` of metered box time
over its whole life (`OPENGENI_SANDBOX_PLAN_LIMITS_JSON`; default 600 for
`free`, `new` and `none`, none for `restricted`; 0 turns it off). So a new
person can see one task run before adding a card. Only one trial box runs at
a time (a second chat is asked for the card), terminals, processes,
Browser/ComputerSessions and viewers still need the card to start a box, and
every other bound still applies. Once the trial time is used, nothing new
joins a box no turn holds, and the reaper drains such boxes
(`compute_card_required`); an in-flight turn finishes, as with a spent day.
The trial covers sandbox time only: model calls still need credit, a
connected subscription, or Free credit (which needs the card).

Chat without a box keeps working. Paid, Enterprise and host-provisioned
organizations, and organizations that bought credit, are never gated. It
builds on the free compute bounds (fleet cap, daily box time, young
organizations, additional-organization holds), which still apply after a card
is verified.

The owner adds a card through Stripe Checkout in setup mode (a SetupIntent,
nothing is charged): `POST /v1/billing/card-verification/setup`, confirmed by
the `checkout.session.completed` webhook or by the page Checkout returns to
(`POST /v1/billing/card-verification/confirm`), whichever comes first. Both
check the SetupIntent and card with Stripe and that the person still owns the
organization, then record the card (`billing_card_verifications`: brand, last
four digits and Stripe's card fingerprint). Prepaid cards and cards whose
security code check failed are refused; the webhook logs such a refusal and
acknowledges the event, since retrying would not change it. A late webhook
for an older SetupIntent never replaces a newer card.

Card attempts are bounded, so the page can't be used to find out which stolen
cards work (`apps/api/src/routes/billing-card-attempts.ts`). In a day an
organization, and a person across all their organizations, may start a checkout
or have a card declined 15 times together. All declined cards from one network
address are bounded at 60 a day; started checkouts don't count there, so people
who share an address don't stop each other. Over a limit setup answers 429 with
`Retry-After`, and the decline that reaches it closes the customer's open card
checkouts. The counts live in `auth_rate_limits`; the network is a keyed hash,
which also travels in the SetupIntent's metadata. Declines arrive with the
`setup_intent.setup_failed` webhook event: subscribe the Stripe endpoint to it
([Deployment](deployment.md)), otherwise only started checkouts count.

`GET /v1/billing/card-verification` says whether an organization needs one
and whether the caller (its owner) can add it. The console shows one Add a
card action where a box was refused and continues the refused chat once the
card is added; other members are asked to have the owner add it. Billing
shows the same action (Verify your card) while the organization still needs
one, because a card saved under Payment details, in Stripe's portal, is not a
verified card. An owner who verified a card in another organization is asked for
nothing in chats (`required` is false), but `ownCardMissing` is true, and
Billing alone shows them the action: other members' work, and work with no
acting person (an API key's), needs this organization's own card. The same card can be verified in both.

An automation pauses itself when its last three runs were all refused for the
card and the organization's card-free sandbox time is used up. Its owner is told
that the organization's owner must add a card, and to resume the automation
afterwards ([Blocked schedules](scheduled-admission-diagnostics.md#blocked-schedules)).

When an agent's own tool is refused for the card (opening a browser or a
computer, for example), the chat shows Add a card at that step right away.
The tool result keeps the code `sandbox_card_required` and tells the agent to
point to that prompt, not to start card setup itself or send the person to
payment settings. The worker also records the refusal in the conversation
as a `sandbox.card_required` event (`{toolName}`, at most once per turn
attempt, under the attempt fence), and the prompt is drawn from it: the
refused result is one of the turn's steps, which a chat opened again after
its turn settled reads without, so the event is what keeps Add a card there
for someone who comes back before adding it. A page reads an organization's
card status once for every prompt and button that shows it, and once more
when a card is verified; an answer older than ten seconds is read again,
once, when another chat that shows it is opened or the person comes back
to the page, since the card may have been verified in another tab. Of
several Add a card presses still waiting on Stripe, only the latest opens
its checkout. Checkout returns to the chat the button is in: a chat open
beside another names its own address, not the main chat's, and leaves
through its pane. An embed (a chat inside another product, such as the
Excel pane) opens the card page in the person's browser and never sees it
return. That checkout names no return page, so it ends on the console's
Billing page, which confirms the card and says whether it was added or
refused; a card added there tells the person to go back to their chat and
send a message. Nothing continues by itself in the embed (the prompt says so
up front). It rechecks the card status instead, whatever the age of its last
answer: at once when the person comes back to it, and meanwhile every 3
seconds slowing to every 15, until a shown status says the card is there or half
an hour has passed. While another chat is open and nothing shows that status
nothing is read, and the watch goes on when the prompt is shown again. Back from Stripe the card is confirmed without another
step, and the chat the person added it from continues by itself (it sends
"I added a card. Please continue." once; a chat waiting on the person's own
answer offers Continue instead). Each Add a card press names itself in its
return address (`cardAttempt`), and only that press's verified return
continues its chat: a cancelled or refused checkout, or a card verified from
Billing or another chat, continues nothing. Each press also records which step it
answers: Add a card on the refused step sends the message, Add a card on a
failed turn's banner (bound to that failure) retries that turn, and neither
ever takes the other's checkout. Once the card is there and the turn is still
failed (the chat was paused, or the card came from Billing), the banner
offers Retry in place of Add a card. The message the chat sends is kept in
the tab, apart from the checkout marker, until the server takes it: however
long that takes and whatever other card checkout starts meanwhile, after a
failed send or a reload the chat offers Continue with that same request
instead of losing it or sending a second one. A verified checkout nobody
acted on lapses half an hour after it was verified. The chat's own verified
return is enough for it to continue: a card status read that fails
afterwards changes nothing. The chat itself continues, not the refused
step's row: a chat opened again after its turn settled reads that turn
without its steps and may not show the row, and it still sends the message
(or offers the saved Continue) in the row above the composer, even while
the conversation shows nothing. A host that shows no purchase prompts only says the sandbox is
unavailable.

An agent acting as the owner (an app action the owner approves in a chat, or
a connected agent with billing access) may start the setup too: it gets the
Stripe page to hand to the person, who enters the card there. The person's
live owner role is checked exactly as for the browser. A caller that names no
return page is returned to `/billing` with the query the console confirms the
card from; the console then opens the Billing page of the organization that
query names, not the person's default one (on a Console host, that
organization's Usage page). A Console browser that is signed out when that
return arrives signs in and comes back to that Usage page with the return's
query (`consoleSignInReturnFor`), so the card is still confirmed and its
result shown. The confirm route answers 409 only for a
card Stripe does not confirm or that is not accepted; a Stripe or database
failure is a server error. A confirmation that gets no definite answer (the
request never arrived, a timeout, a rate limit, or a server error) keeps the
returned checkout in the tab: Try again (offered after every failed try,
the page's own on load included), or the next page load, confirms that same
checkout, and the chat it was started from still continues
(`cardVerificationConfirmationSettled` is the one rule both sides follow). A member whose card status read is
refused for permission is told to ask the owner instead of being offered Add
a card.

One Free grant per card and per person: the first organization whose verified
card reaches Free issuance claims the card's fingerprint and the owner who
verified it together (`opengeni_private.free_trial_card_claims`); an
organization refused for either claims neither. Only Free issuance claims;
model-call admission and sweeps only read the claims. Another organization
with the same card, or verified by the same person, gets no Free credit. To
release a claim (for example after a support review), the database owner
deletes its rows for that organization from
`opengeni_private.free_trial_card_claims`. Another organization of the same
owner inherits their card for sandboxes when that owner acts, never for Free
credit; work without an acting owner (for example a schedule another member
created) needs the organization's own card. The gate covers the Free monthly
credit; a nonzero signup trial grant, where configured, stays spendable. Existing Free organizations without
a card hit the gate at their next box start or Free grant; nothing is deleted,
no ledger is rewritten, and the Free amount is unchanged.

Turn it on only after the release that carries it has finished rolling out:
older processes do not refuse boxes, while the database applies the Free
credit check at once. Switch it with the audited, revision-fenced network
velocity setter (appends a `card_verification_gate_revisions` row; processes
pick it up within 15 seconds):

```sh
bun scripts/operator/promotion-decisions.ts --network-velocity-set --card-verification-mode enforce \
  --revision <current-revision> --operator <operator-id> --reason 'Require a verified card'
```

Rollback: `--card-verification-mode off`. Recorded cards and claims stay; with
the gate off nothing reads them.

## Clearing a hold with a card

Migration `2161_verified_card_clears_signup_hold.sql` adds a deployment-wide
setting, off until an operator turns it on. While it is on, an automatic hold
asks for a card instead of leaving the person to wait for a review:

- The rules match exactly as before, but the decision is stored as
  `verification_required` with the same rule and evidence in history. Free
  credit is held as with `held`. Starting a sandbox box needs the card
  (`sandbox_card_required`), without a card trial.
- A card verified by the owner (see
  [Card verification](#card-verification)) clears it: `eligible`, actor
  `service:card-verification`, rule `card-verified-v1`, with the cleared rule in
  the evidence. That happens when the card is recorded. If that attempt fails,
  the next model call or Free issuance tries again. A card that was there first
  clears the hold as it is made.
- The card's own number must have been entered. Apple Pay, Google Pay and Link
  can give one card several fingerprints, so such a card doesn't clear a hold,
  and the notice asks for the physical card. The same goes for a card recorded
  before this release, which doesn't say how it was entered.
- It doesn't clear while the person who verified the card, or an owner of the
  organization, owns or administers another one that is denied or that an
  operator holds.
- A card that is recorded on a denied organization clears nothing, whoever adds
  it (migration 2163).
- Known limits: a past owner of a denied organization isn't recognized, because
  only current memberships are compared, and neither is a card the denied
  organization has since replaced. Each try still costs a card, since one card
  clears one organization.
- Farm signals are looked at right before clearing, not only every six hours.
- After that only farm signals hold the organization again.

These stay as they are, whatever card is added:

- farm signals (`farm-signals-v1`) and machine rotation
  (`machine-rotation-v1`), which are about what the organization does;
- denied email domains (`email-denied-domain-v1`);
- linked-owner holds (`linked-owner-v1`), which follow a denial or a remaining
  hold of the same person. When the hold they follow is cleared later, the linked
  one still needs a review;
- denials and every other decision an operator made.

One card and one person clear one organization. The claims are the same as for
the Free grant (`opengeni_private.free_trial_card_claims`), so a card or person
that already gave another organization Free credit doesn't clear a hold here. The
notice then says so and points to buying credit or a review. Two organizations
that verify the same card at once are taken one after the other, and only the
first is cleared.

An open request for a card counts for the denied-network rule as the hold did,
until the card clears it. Its signup network record is kept as long as it waits.

The person sees that Free credit is on hold and that their own card lifts it
without a charge, or that the owner has to add one. The notice never says which
check matched.

Turn it on after the release that carries it has finished rolling out (an older
console shows the support text instead of the card). One command changes the
setting and converts the automatic holds that exist, or converts open requests
back. Try `--dry-run` first: it prints how many holds of each rule would change,
how many of those have a card already, and how many stay held, and changes
nothing. The command is safe to run again, in both directions, and should be: a
signup checked while the setting changed can still have the old form, and an
organization decided meanwhile is skipped. The output says how many `remaining`
there are. A run with nothing left changes nothing.

```sh
bun scripts/operator/promotion-decisions.ts --card-clears-holds on --dry-run \
  --operator <operator-id> --reason 'Let a card clear signup holds'
bun scripts/operator/promotion-decisions.ts --card-clears-holds on \
  --operator <operator-id> --reason 'Let a card clear signup holds'
```

Rollback: the same command with `off`. Organizations a card has cleared stay
cleared.

## Heedeo shadow scoring

[Heedeo](https://docs.heedeo.com) scores each new account, mostly by matching
the browser and device against earlier signups. Migration
`1566_signup_heedeo_evaluations.sql` adds a deployment-wide mode, `off` by
default:

- `off`: nothing loads, nothing is sent, nothing is stored.
- `shadow`: every signup is scored and the verdict stored. It never blocks
  anyone; compare the verdicts with our own decisions before enforcing.
- `enforce`: as shadow, and a signup in Heedeo's top band, `block` (its
  `suggested`; a person pressed Trust on is `allow`), is refused with the
  existing generic refusal and no account is created. A flagged signup in a
  lower band (`review`) is stored and let through. Heedeo answers `block` only
  once its workspace has a Block threshold (Settings, thresholds; none by
  default), so without one enforce refuses no one.

Heedeo runs only while the mode is not `off` and both keys are set on the API:
`OPENGENI_HEEDEO_PUBLISHABLE_KEY` and `OPENGENI_HEEDEO_SECRET_KEY` (a private
runtime secret, delivered like the signup challenge secret and never sent to
the browser). Optional: `OPENGENI_HEEDEO_API_URL` (default
`https://app.heedeo.com`), `OPENGENI_HEEDEO_SCRIPT_URL` (default
`https://heedeo.dev/i.js`) and `OPENGENI_HEEDEO_TIMEOUT_MS` (default 1500,
clamped to 100–5000). With the mode on and a key missing, signups go on and
record `skipped` with `missing_keys`.

How it works:

- While the mode is on, `GET /v1/config/client` gives the browser
  `auth.heedeo` (publishable key and script URL), and the sign-in and sign-up
  pages and the add-account window load Heedeo's script. The console's
  Content-Security-Policy lists the script's origin for `script-src` and
  `connect-src` whenever both keys are set.
- Each signup path asks the script for a single-use token (`identify()`), for
  at most 1.8 seconds, and never waits longer or fails because of it: email
  sign-up sends it in the request, every Google or GitHub click carries it in
  the server-owned OAuth state (5 minutes, bound to the provider) to the
  callback, and passkey sign-up sends it with the final request.
- The API sends one `signup` event per new account from the user-create hook,
  after our own refusals (allowed addresses, paused signups, signup
  challenge), just before the account exists: the token (if any), the email
  (never a passkey placeholder), the trusted client address, Heedeo's request
  header subset (never cookies or authorization), a request id, and for
  Google and GitHub the provider and whether it verified the email. The call
  takes at most `OPENGENI_HEEDEO_TIMEOUT_MS`, retrying a 5xx once within it. A
  timeout, network error, 4xx (including 401/403 and 429), 5xx or malformed
  answer fails open in every mode and is stored as `error`.
- Where email verification is required, an email sign-up is answered before
  its address is looked up and its account is created after the answer
  (docs/deployment.md), so the answer can't show whether the address already
  has an account. Its `signup` event is therefore sent in the request, after
  the same refusals, for every such sign-up, including a repeated one for an
  address that already has an account; a `block` in `enforce` gets the same
  generic refusal whatever the address. The verdict is stored against the
  account once it is created; a repeated sign-up stores none unless refused.

Stored: `opengeni_private.signup_heedeo_evaluations`, one row per evaluated,
skipped or refused signup while the mode is on, kept 180 days (each API process deletes older rows at most every ten
minutes, in the background). The row is written after the response path, so
storing it never delays or fails a signup. Columns: `data_schema`, `id`, `created_at`,
`user_id` (`auth_users.id`; null for an enforce refusal), `signup_method`
(`email`, `google`, `github`, `passkey`, `other`), `mode` (`shadow`,
`enforce`), `outcome` (`evaluated`, `error`, `skipped`, `refused`),
`error_code`, `http_status`, `latency_ms`, `token_present`, `no_token`,
`evaluation_id` (Heedeo's `event_id`), `score`, `band` (Heedeo's
`suggested`), `flagged`, `reason_codes` (codes only) and `visitor_id`
(Heedeo's `visitor.id`, Heedeo's own opaque id, kept as returned so it can be
looked up in Heedeo). No email, address or reason text is stored. The runtime
may only insert rows and delete expired ones; operators and analytics read
them as owner. To join a verdict to the organization the signup created:
`managed_accounts` with `external_source = 'better-auth:user'` and
`external_id = user_id` (its `id` is the organization; for every organization
the user owns, use `organization_memberships.subject_id = 'user:' || user_id`
with role `owner`), then `promotion_decisions` and
`opengeni_private.promotion_decision_history` on `(data_schema, account_id,
revision)` for our own decision, rule and policy version.

Switch it with the audited, revision-fenced network velocity setter (appends a
`opengeni_private.signup_heedeo_mode_revisions` row; processes pick it up
within 15 seconds), or the ops workflow's JSON changes
`{"heedeoSignupMode":"shadow"}`:

```sh
bun scripts/operator/promotion-decisions.ts --network-velocity-set --heedeo-signup-mode shadow \
  --revision <current-revision> --operator <operator-id> --reason 'Heedeo shadow scoring'

# Recent verdicts with each owner's organizations and our decision (codes and ids only)
bun scripts/operator/promotion-decisions.ts --heedeo-verdicts --limit 100
# One organization's owners: --show adds heedeoVerdicts beside its decision history
bun scripts/operator/promotion-decisions.ts --show --account <organization-uuid>
```

Rollback: `--heedeo-signup-mode off` (or `{"heedeoSignupMode":"off"}`); the
browser stops loading the script and nothing more is sent or stored. Stored
rows stay until they age out; the database owner may delete them sooner.

Enforce caveats: every path above is scored before the account is created, so
enforce can refuse each of them. Turn it on only after the release has rolled
out everywhere (older processes don't score), and after reviewing shadow
verdicts. Privacy: the script reads the browser on Heedeo's full collection
profile (its default), and Heedeo receives the email and address of each new
signup, and of each repeated email sign-up for an existing address where email
verification is required; mention Heedeo in the privacy policy before turning
it on.

## Farm signals

Migration `1740_farm_signals.sql` adds rule `farm-signals-v1` for account-pool
and proxy farms: Free organizations kept busy by a keepalive schedule and
serving their model access through a tunnel to someone else. It looks at four
signals:

- `frequent_schedule`: an active agent-turn schedule repeating more often
  than hourly (interval under 3600 seconds). Calendar schedules fire at most
  daily, knowledge and app syncs are not agent turns, and goal continuations
  are not schedules, so none of them count.
- `tunnel_endpoint`: an OpenAI-compatible model connection whose endpoint is
  a quick tunnel (`trycloudflare.com`, ngrok, `sslip.io`, `nip.io`, `loca.lt`,
  serveo, pinggy).
- `pool_proxy_bridge_name`: such a connection whose label or endpoint host
  contains `pool`, `bridge` or `proxy`.
- `foreign_opengeni_workspace`: such a connection whose endpoint is this
  deployment's direct model API of another organization's workspace
  (`/v1/workspaces/<id>`), which only that organization's Opengeni API key
  opens. An Opengeni API key used from inside another organization's sandbox
  (a proxy running there) cannot be attributed to the key's owner and is not
  covered.

A connection to an ordinary provider or gateway (OpenRouter, a self-hosted
gateway) shows none of these by itself. Never flagged: organizations a host
provisioned (embedded), paid organizations (a paid or Enterprise plan, a
Stripe subscription or bought credit) and organizations whose owner's email
matches an operator-set exemption pattern (`farmSignalsExemptEmailPatterns`,
lowercase `LIKE` patterns such as `%@example.com`, for the deployment's own
test accounts).

When it runs: `free_plan_credit_eligible` (Free issuance and every model call
admission) evaluates the organization at most every six hours, and at once
after any change to one of its interval schedules or compatible model
connections (a trigger clears its evaluation stamp,
`opengeni_private.farm_signal_evaluations`). Changing any farm signals
setting while the mode is not `off` also evaluates every candidate
organization immediately and returns the counts in `farmSignalsSweep`
(candidates, evaluated, matched, held, excluded, clear, failed, truncated; at
most 2000 per change, no account ids). Setting the same mode again re-runs the
sweep. Every evaluation fails open: an error is logged as a warning and never
blocks the user's action or admission.

Modes (`farmSignalsMode`, `off` until set):

- `observe`: records each match, changes nothing for the user.
- `enforce`: as observe, and holds the organization's Free credit through the
  audited decision setter (`policy_version` and `rule_id` `farm-signals-v1`,
  actor `service:promotion-detector`) once it shows at least
  `farmSignalsHoldMinSignals` signal kinds (1-4, default 2, so a lone
  frequent schedule or connection name never holds). It holds only
  organizations without a decision or that the detector itself left eligible:
  denials, manual decisions and operator releases are never overwritten, and
  a released organization is not held again.

Observations: `opengeni_private.promotion_detector_observations`, one row per
organization with `policy_version = 'farm-signals-v1'`. `evidence` holds
`signals`, `signalCount`, `frequentSchedules`, up to five `schedules`
(8-character task id and `everySeconds`), up to five `connections`
(8-character id, provider kind, masked host such as `*.trycloudflare.com` or
the host's last two labels, never an address; label cut to 60 characters,
matched signals, and for `foreign_opengeni_workspace` the 8-character id of
the workspace's organization as `keyOwnerAccount`), the mode and the settings
revision. `last_seen_at` is the latest evaluation that still matched. A match
that no longer holds keeps its row with `active` false, `clearedBecause`
(`no_signals`, `paid`, `not_self_serve` or `exempt`) and `clearedAt`.

```sql
select left(account_id::text, 8) as account, evidence->'signals' as signals,
  evidence->'active' as active, evidence->'connections' as connections,
  evidence->'schedules' as schedules, first_seen_at, last_seen_at
from opengeni_private.promotion_detector_observations
where policy_version = 'farm-signals-v1'
order by last_seen_at desc;
```

Switch it with the audited, revision-fenced network velocity setter, or the
ops workflow's JSON changes, for example
`{"farmSignalsMode":"observe","farmSignalsExemptEmailPatterns":["%@example.com"]}`:

```sh
bun scripts/operator/promotion-decisions.ts --network-velocity-set --farm-signals-mode observe \
  --farm-signals-exempt-email-patterns '%@example.com' \
  --revision <current-revision> --operator <operator-id> --reason 'Farm signals observe'

# This rule's observations
bun scripts/operator/promotion-decisions.ts --observations --rule farm-signals-v1
# Enforce once the observations show no false hits (optionally --farm-signals-min-signals 2)
bun scripts/operator/promotion-decisions.ts --network-velocity-set --farm-signals-mode enforce \
  --revision <current-revision> --operator <operator-id> --reason 'Farm signals enforce'
```

Holds appear in `--network-holds` with a `farmSignals` evidence block.
Release one with the ordinary `--decision eligible`; rollback releases every
current hold of this rule with `--network-release-holds --rule
farm-signals-v1` (try `--dry-run` first), after `--farm-signals-mode observe`
or `off`. Turning the mode `off` stops evaluation and keeps the recorded
observations.

## Funding and review

`0981_promotion_funding_decisions.sql` adds account decisions: `eligible`,
`verification_required`, `held`, and `denied`. A separate enforcement switch defaults
off. While off, decisions are inert and customer balances report effective eligible
status. While on, non-eligible decisions prevent new Free monthly grants and remove
identifiable remaining free promotional funding from spendable balances. Gross
ledger history remains unchanged. Purchased credit and paid-plan allowances stay
usable. Already-dispatched usage settles against its original funding; a hold does
not manufacture a refund. Releasing a hold restores the remaining funds.

A hold blocks Free and promotional funding for accounts with no purchased credit
and no paid plan: admission counts only non-held funds, so those accounts are
refused. An account with purchased credit or a paid-plan allowance is treated as a
paying customer. Its usage passes admission, and settlement includes held funds, so
that usage may consume held Free credit. This is intentional.

Legacy unrestricted signup amounts that cannot be distinguished safely from paid
funds are left untouched. Scoped signup grants and identifiable legacy Free plan
period funding are covered. The billing UI shows available funds and free credit
on hold, with a support path. `verification_required` set by an operator is a
review status. Set by an automatic rule it asks for a card, which clears it (see
[Clearing a hold with a card](#clearing-a-hold-with-a-card)).

### Customer access and mistaken restrictions

Suspected promotional abuse restricts free funding, not the customer's ability to
sign in. Keep the canonical human identity active. Password and existing OAuth
sign-in, organization access, purchased funding and customer-owned model
credentials remain available under their ordinary permissions. The authenticated
console explains the review and provides a **Request review** link to the
deployment's configured support email, with the organization reference. The
notice must not expose private detection evidence or label the person a bot.
Review can restore eligibility with the revision-fenced operator command above.

Correlated signup names, browser strings, shared networks and free-credit usage
may justify investigation; they do not establish that every member of a cluster
is abusive. Preserve the distinction between suspicion and verified linked
claims. Prefer reversible review decisions over identity disable for credit
abuse. Canonical identity disable remains an authentication security control and
must not be bypassed globally to implement this customer experience.

For an emergency incident that previously disabled identities, restoring login
requires a separately reviewed transition. First deploy every funding reader,
enable enforcement and write the exact reviewed account decisions. Verify direct
model API admission as well as session admission before reactivating identities
through their lifecycle with fresh revision and scope checks. Keep revoked keys
and old sessions revoked. Review workspace controls independently; a workspace
pause is user-resumable and is not a funding restriction. Never use ledger expiry
or a customer-editable allowance as a substitute for an operator hold. A deliberate
earlier restoration of login accepts exposure to remaining previously issued
credit until enforcement is deployed; the global new-grant pause does not block
that existing balance.

Runtime roles can read their own minimal decision, not private evidence or other
accounts. Decision writers, policy switches, and history are owner-only. Decisions
use the same account credit lock as accounting and compare an expected revision,
so a stale review cannot overwrite a newer decision. History stores bounded
structured evidence and the operator/reason; it contains no raw prompts.

Use `scripts/operator/promotion-decisions.ts` with an owner URL in
`OPENGENI_MIGRATIONS_DATABASE_URL` and the configured database search path:

```sh
bun scripts/operator/promotion-decisions.ts --list
bun scripts/operator/promotion-decisions.ts --observations
bun scripts/operator/promotion-decisions.ts --show --account <uuid>
bun scripts/operator/promotion-decisions.ts --account <uuid> --decision held \
  --revision 0 --operator <operator-id> --reason 'Reviewed repeated free-credit claims'
bun scripts/operator/promotion-decisions.ts --account <uuid> --decision eligible \
  --revision <current-revision> --operator <operator-id> --reason 'Reviewed legitimate shared machine'
```

The bounded list includes free allowance totals and current held balance. Preserve
incident exports privately; do not commit customer identities or machine evidence.

### Denied organizations run no agent work

While enforcement is on, an organization whose own decision is `denied` runs no
agent work, whatever starts it and whoever pays for it (`isAccountDenied` in
`packages/db/src/account-denial.ts`, refusal code `account_denied`):

- API turn admission (`checkLimit`: chat, Opengeni API keys, Slack and Teams,
  triggers, Site AI) answers 403 with `details.code: "account_denied"`, not
  retryable.
- The worker refuses every claimed turn (`turn.failed` shows the message) and
  stops a running one before its next model request, so a turn accepted by an
  older API pod cannot run either.
- Scheduled and event-triggered runs are recorded as skipped (`account_denied`)
  without a chat or turn; the schedule keeps its status. Goal continuations
  pause (`usage_policy`) instead of retrying. Meeting summaries do not start.
- Direct model calls (`chat/completions`, `embeddings`) answer 403
  `account_denied`, and live voice is refused.

Nothing is revoked or changed: API keys, schedules, model connections and
secrets stay as they are, so setting the decision back (`--decision eligible` or
`held`) restores everything within the 30-second per-process cache. People can
still sign in, see the restriction notice and request review. Held,
verification-required and undecided organizations are unaffected, and so is every
organization while enforcement is off. Only an operator denies: the automatic
rules only hold, so a paid, Enterprise or embedded organization is affected only
when an operator denies it explicitly. An unreadable decision admits (fail open).

## Where the rules run

Network velocity, denied network and email clusters run in the service:
`packages/db/src/signup-rules.ts` holds the rules as pure functions,
`signup-mail-domains.ts` the mail domain lists and `signup-decisions.ts` applies
them (`2163_signup_rules_in_the_service.sql`). The database keeps the facts, the
settings and the decisions. The shared-machine rule, additional-organization
holds and farm signals stay in SQL.

Before each model call and each Free issuance the service asks
`signup_rule_facts_v1` whether there is something to decide. The answer is the
facts, or nothing. It hands the matches to `record_signup_rule_matches_v1`, which
stores the observations, places a hold unless another decision stands, and keeps
the evaluation (`opengeni_private.signup_rule_evaluations`).

A kept evaluation stands for at most 6 hours, and ends at once when something it
depends on changes:

- a signup, a newly recorded sign-in, a denial or a hold with the same network,
  network prefix, mail domain or relay;
- the first model call of an organization with the same mail domain;
- the owner's own newer sign-in, or a changed setting.

So a signup that pushes its network or domain over a limit stops the others at
their next model call, as before. Changes are appended to
`signup_rule_changes` with their transaction, and an evaluation remembers the
snapshot it read: a change it could not have seen ends it, in whichever order the
two commit. No organization's row is written on behalf of another, so signups
and model calls never wait for each other here. Only the count of unrelated
signups in the same seconds, which holds nobody, can be up to 6 hours old in
evidence.

`free_plan_credit_eligible` skips the SQL rules while an evaluation stands and
runs them otherwise. They decide when the service couldn't store its result, for
callers inside the database, for a previous release during a rolling update, and
as long as the two routines are withheld from the runtime role, which they are
until a later release grants them. `signup-rules-postgres.test.ts` runs both on
the same signups and requires the same evidence and holds, so change a rule or a
threshold in both places until the SQL rules are removed.

To let the SQL rules decide again after the grant, revoke only the storing
routine as the owner. Running processes follow at their next evaluation, without
a restart; evaluations already kept stand until they end as above. Don't revoke
`signup_rule_facts_v1`: processes that have used it would fail their model calls.

```sql
REVOKE EXECUTE ON FUNCTION
  opengeni_private.record_signup_rule_matches_v1(uuid, text, bigint, jsonb, jsonb)
  FROM opengeni_app;
```

After a dump and restore, or a move to a new database cluster, empty the kept
evaluations as the owner before the service starts. Transaction ids can start
lower there, so a new change could look already seen for up to 6 hours.

```sql
DELETE FROM opengeni_private.signup_rule_evaluations;
```

Once granted, the two routines let the runtime role do two things beyond its own
organization's rows. `signup_rule_facts_v1` returns, for the organizations it is
compared with, their account ids, shortened hashes, times and decisions, never an
address, an email or a name. `record_signup_rule_matches_v1` believes the matches
it is given for the organization in scope, so a faulty service could hold that
organization, mark it as evaluated or end its slow domain hold. It can't change
any other hold, a denial or an operator's decision.

## Replaying the rules

Before a rule or its settings change, replay the rules on the stored signups to
see how many real customers they stop:

```sh
OPENGENI_MIGRATIONS_DATABASE_URL=<owner url> bun scripts/operator/signup-replay.ts
```

It prints counts only: no organization, address or mail domain. Everything is read
in one owner transaction that is rolled back, so nothing changes. It uses the
settings in force now and covers what is still stored: signup networks for 90 days,
mail domains for 45 days. The rules are `packages/db/src/signup-rules.ts` (network
velocity, denied network and email clusters) with the mail domain lists in
`signup-mail-domains.ts`. Additional-organization holds, farm signals and the
shared-machine rule are not replayed.

- `held` and `heldByRule`: organizations an enforced rule holds. `realCustomers`
  among them pay, bought credit or were released by an operator, and are not
  denied: those holds were wrong. Compare with `all`. A held organization can
  seldom become a customer, so the count is a lower bound.
- `observedByRule`: matches of a rule that does not hold.
- `comparedWithStored`: the replay against the first hold these rules placed.
  Differences come from changed settings (`underOtherSettings`), records that
  expired since, and later sign-ins.
- `withCardClearing`: how many of them stay held if a card had cleared every
  automatic hold it can clear, so that those no longer count against others on
  their network. An unanswered request still counts, so this is the most that
  asking for a card frees this way.

## Free credit signup cutoff

`1119_free_credit_signup_cutoff.sql` adds an owner-only cutoff for **new** Free
monthly periods. While a cutoff is set, `free_plan_credit_eligible` and the Free
branch of the maintenance sweep also require the owner named by the signup
receipt (`source_id`, an `auth_users` row) to have been created at or after the
cutoff. Organization creation time does not count: an older user who creates a
new organization does not qualify. With no cutoff (no revision, or a `NULL`
cutoff) nothing changes.

The cutoff is meant to be the time the signup challenge became enforced, so that
only owners who passed it receive Free credit. Use the moment every API replica was
enforcing the challenge (rollout complete), not the merge time. That holds only
while the challenge stays enabled: if the signup challenge is ever disabled, a later
signup still passes the cutoff without having passed a CAPTCHA.

It never removes, expires or changes what an already-issued period can spend.
`getSpendableCreditBalance` calls `free_plan_credit_eligible` only for its abuse
detector side effect and ignores the result. Paid plans, top-ups, decisions and
enforcement are unaffected.

```sql
opengeni_private.set_free_credit_signup_cutoff(p_not_before timestamptz, p_operator text,
  p_reason text, p_expected_revision bigint) -> jsonb
```

The setter compares `p_expected_revision` with the current revision (0 before the
first write) and fails with `40001` when it changed. Every write appends a row to
`opengeni_private.free_credit_signup_cutoff_revisions` with the operator, reason
(6-1000 bytes) and database role. Runtime roles can neither read the table nor call
the setter.

```sh
bun scripts/operator/promotion-decisions.ts --free-credit-cutoff-history
bun scripts/operator/promotion-decisions.ts --free-credit-cutoff 2026-10-29T15:08:00Z \
  --revision 0 --operator <operator-id> --reason 'Free credit only for CAPTCHA-verified signups'
bun scripts/operator/promotion-decisions.ts --free-credit-cutoff none \
  --revision <current-revision> --operator <operator-id> --reason 'Remove the signup cutoff'
```

Order matters. Deploy the release containing 1119, **set the cutoff, then turn Free
credit back on** in the subscription catalog. Turning Free on first lets the sweep
fund every older eligible owner before the cutoff exists. Owners who signed up after
the cutoff while Free was off are funded on the next sweep once it is on.

Rollback: turn Free off in the catalog (`freeCredit=false`, `monthlyCreditMicros=0`)
to stop all new Free periods. It does not remove periods that were already issued.
Clearing the cutoff (`--free-credit-cutoff none`) is not a rollback: while Free is on,
it widens funding, and the next sweep pays every older eligible owner. Clear it only
as a deliberate decision to fund them, normally after turning Free off.

## Rollout and rollback

Migrations are additive/rolling and default inert. Apply migrations and provision
roles normally. **Upgrade every API, control worker, and turn worker before enabling
funding enforcement:** older readers ignore holds. Keep the pinned previous-binary
readiness check green; it proves readiness compatibility, not funding behavior of
old binaries.

1. Configure and verify the challenge on staging with real keys and both email and
   OAuth signup. Confirm ordinary existing-user login and recovery still work.
2. Run detection in observe mode (`--detector-mode observe --operator <id>`), inspect private structured evidence, and manually
   adjudicate known incidents without treating old unverified keys as signed proof.
3. After all readers are upgraded, enable funding enforcement using the audited
   owner command, then enable automatic detector enforcement once observations are
   acceptable:

```sh
bun scripts/operator/promotion-decisions.ts --enforcement on --all-readers-upgraded \
  --operator <operator-id> --reason 'All funding readers upgraded and review complete'
bun scripts/operator/promotion-decisions.ts --detector-mode enforce \
  --operator <operator-id>
```

Disable the detector to stop automatic decisions. Disable funding enforcement to
restore the ordinary spendable projection without erasing evidence or decisions.
Disable the signup challenge independently if required. Do not roll back to an old
funding reader while enforcement remains on. Source merge is not deployment or
activation.

## Verification

Synthetic real-PostgreSQL tests exercise holds, paid-fund preservation, accounting
settlement, release, stale revisions, restricted runtime roles, tenant isolation,
mode separation, and the proven-machine rule. Auth integration tests exercise
email/OAuth verification and bypass attempts. UI tests exercise challenge reset and
held-credit display. Tests use mocks and synthetic accounts, with no paid model
calls or production mutations.
