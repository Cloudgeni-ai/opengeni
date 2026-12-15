# Codex: reuse a familiar prefix on the first request

Status: proposed; requires review before merge. Serial measurements October 18,
2026 between 10:39 and 10:51 UTC; concurrent follow-up measurements below.
These are synthetic request sequences, not Opengeni
session trees; no child sessions or tool executions are included.

## Problem and provider evidence

New sessions send a new UUID in both the body `prompt_cache_key` and the
Responses `session_id` header. An identical prefix can therefore miss on a new
session even though follow-up requests cache well.

This is not inferred from usage totals alone. A four-way HTTP experiment varied
the two fields independently while preserving the prompt prefix, model and
account. Five fresh synthetic sessions per arm, each followed by an appended
request, produced:

| Header | Body key | First-request hits | Follow-up hits |
| --- | --- | ---: | ---: |
| Session UUID | Session UUID | 1/5 | 5/5 |
| Session UUID | Shared | 0/5 | 5/5 |
| Shared | Session UUID | 4/5 (all after its cold bootstrap) | 5/5 |
| Shared | Shared | 5/5 | 5/5 |

All arms used the same novel synthetic prefix. The shared/shared arm could use
the cache already populated by the shared-header arm, so its first hit is not
an independent cold-bootstrap comparison. Full prefix hits were 31,360 tokens
on new sessions and 31,488 on follow-ups, from approximately 31,630 input tokens.
This isolates the header as the effective affinity lever on the tested Codex
backend; changing the body key alone is insufficient. It does not reveal the
backend's physical shard topology or guarantee routing under every load.

Retained [four-way samples](codex-cache-affinity-factorial.ndjson) contain usage
and timing only. This initial isolation run used a standalone HTTP probe with
1,050 synthetic records and no tools. The reusable adapter benchmark below
uses 920 records plus a tool schema; its token counts therefore differ.

### What the providers actually document or implement

- [Codex upstream, pinned source](https://github.com/openai/codex/blob/8c076942cb70fba8e5c4732c23f1faabc4aed484/codex-rs/core/src/client.rs#L646):
  `prompt_cache_key()` normally returns the session ID, with an override and
  special internal-session handling. `responses_session_id()` explicitly says
  ChatGPT derives cache affinity from the Responses session-id header. Root
  sessions use the cache-key override there; non-root agents retain their
  session ID. Actual session identity remains in other metadata. Thus ordinary
  CLI session UUIDs do not solve cross-session reuse automatically.
- [OpenAI prompt-caching guide](https://developers.openai.com/api/docs/guides/prompt-caching):
  current documentation distinguishes older models' routing hint from GPT-5.6
  and later automatic routing and optional separate cache accounting. Cached
  states reside on individual machines; load, eviction and overflow can still
  prevent reuse. The public API documentation is not a substitute for testing
  the ChatGPT/Codex route. This change does not alter OpenAI/Azure API keys.
- [Claude prompt-caching guide](https://platform.claude.com/docs/en/build-with-claude/prompt-caching):
  cache reuse depends on identical tools/system/messages and cache breakpoints,
  with workspace-level isolation on the Claude API. Opengeni's native adapter
  does not send OpenAI's `prompt_cache_key`; internally that value supplies
  Claude session identity. No evidence establishes the same Codex-header defect
  there, so Claude identity and cache markers are untouched. A live native
  adapter control was attempted but returned HTTP 429 before inference; no
  Claude cross-session cache-rate claim is made.

## Design

Only the Codex Responses header changes. Add an optional `cacheAffinityKey` to
its existing request context. The worker derives it by SHA-256 of a versioned
tuple containing workspace and frozen initiating human subject. Human-owned
scheduled/delegated runs use the same persisted human identity resolution as
preference snapshots. Unknown human identity retains the old session UUID.

The cohort is deterministic across new sessions, activity retries, turns and
worker processes. Different people and workspaces get different hints; provider
account credentials remain independent. It does not grant authority or make a
cache hint a data-isolation mechanism. An explicit human-identity change selects
that person's cohort; account changes may also be cold.

The existing body `prompt_cache_key` remains per session. No instruction, tool
schema, history item, reasoning setting, model or cache marker changes. Do not
hash a growing prompt, switch affinity after the first request, introduce a
warm-up inference, or infer cohorts from later messages: each would either
lose stickiness or introduce unnecessary state and work.

`setCodexIdentityHeaders` is shared by HTTP dispatch, WebSocket pre-open and
credential refresh. `createResponsesTurn` still receives the actual session ID;
sockets and `previous_response_id` chains remain conversation-scoped. Titles
and standalone compaction retain their existing transport scopes. Existing
package consumers without the new optional field retain legacy behavior.

## Reproduction and validation

`scripts/bench-codex-cache-affinity.ts` makes real, quota-consuming requests
through the Codex adapter. Supply `CODEX_AUTH_FILE`; optional `PROBE_MODEL`,
`PROBE_REPEATS`, `PROBE_TRANSPORT=http|websocket`, `PROBE_RUN`, and `PROBE_ARMS`
control the experiment. Arms are `session`, `body`, `header`, and `shared`.
It prints only synthetic-run metadata, usage and timing, never credentials or
prompt bodies. It validates the output and closes its own sockets.

`PROBE_CONCURRENCY` (default 1) launches that many fresh sessions together per
arm/iteration; values above 1 disable pacing and add about 3.2K tokens of
session-unique user content. `PROBE_FOLLOWUPS` (default 1) controls the number
of appended requests per session. Concurrent mode records batch launch/finish,
per-request timestamps and structured errors. Failed sessions are counted,
not silently retried or replaced. It closes each completed batch's sockets
before starting another batch; product transport policy is unchanged.

The before/after comparison uses ten new sessions per arm, a roughly 27.7K-token
prefix including a function schema, and a private user suffix. A separate
bootstrap makes the prefix familiar; alternating arm order reduces temporal
bias. Every first request is followed by the exact prior input/output plus a
new user message. Request starts are paced to avoid cache-overflow load.

### Before/after: actual adapter and Responses WebSocket

[Raw samples](codex-cache-affinity-websocket.ndjson), model `gpt-6.1-sol`, low
reasoning. Ten measured sessions per arm, excluding each arm's bootstrap.

| Metric | Session header (before) | Shared header (after) |
| --- | ---: | ---: |
| New-session first-request cache hits | 2/10 | 10/10 |
| Mean first-request input tokens | 27,711.6 | 27,709.7 |
| Mean first-request cached tokens | 5,504 | 27,520 |
| Mean first-request uncached tokens | 22,207.6 | 189.7 |
| Mean first-request input cost, API equivalent | $0.0449656 | $0.0031314 |
| First-text latency, median | 2.056 s | 2.333 s |
| First-text latency, mean | 2.009 s | 2.462 s |
| Follow-up cache hits | 10/10 | 10/10 |
| Follow-up first-text latency, median | 1.769 s | 1.720 s |

Input costs use the benchmark's comparison rates of $2/M fresh input and
$0.10/M cached input; these are API-equivalent figures, not subscription
charges. Output was five tokens on every request and is excluded from this
input-only comparison. The measured saving is $0.0418342 per first request,
or 93.0%. A previously cold request recovers about 27.5K cached tokens; the
baseline mean is lower because two sessions happened to hit already.

All first requests used new sockets and full input; all follow-ups reused their
own sockets and incremental continuation. All synthetic tasks returned `OK`.
There is **no demonstrated first-request latency improvement**: the median was
0.277 s slower with the shared header in this small sample. This experiment
establishes cache/accounting savings and retained follow-up reuse, not a speed
win or a statistical latency regression. Provider placement/load and connection
timing remain confounders, and the sample covers one model/account/cohort.

### HTTP adapter confirmation

[Raw HTTP samples](codex-cache-affinity-http.ndjson): five new sessions per arm,
each with an appended follow-up, excluding bootstraps. First-request hits went
from 0/5 to 5/5; follow-up hits stayed 5/5. Mean uncached first-request input fell
from 27,717.8 to 196 tokens. Median first-text latency was 1.967 s before and
1.618 s after. This supports cache reuse on both transports but does not overturn
the mixed latency result from the larger WebSocket comparison.

### First-request usage and cost totals

Concurrent results are presented separately below because their unique session
tails add approximately 3.2K input tokens; do not directly compare their costs
with the short serial suffixes above.

The exact-model comparison mapping is `reviewedModelListPricing["gpt-6.1-sol"]`
in `packages/config/src/index.ts`, reviewed October 3, 2026 against
[OpenAI pricing](https://developers.openai.com/api/docs/pricing). Below 272K
input tokens: $2/M fresh input, $0.10/M cache read, $10/M output. The initial
factorial calls reported zero cache-write tokens. No cache-write fee, service
tier premium, tool cost or subscription debit is inferred. One model accounts
for 100% of each arm's equivalent cost.

| First-request sample | Input including cache | Cached input | Output | Token-weighted cache rate | Fresh input USD (% cost) | Cache-read USD (% cost) | Output USD (% cost) | Total USD |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| WebSocket before, 10 requests | 277,116 | 55,040 | 50 | 19.86% | 0.444152 (98.67%) | 0.005504 (1.22%) | 0.000500 (0.11%) | 0.450156 |
| WebSocket after, 10 requests | 277,097 | 275,200 | 50 | 99.32% | 0.003794 (11.93%) | 0.027520 (86.50%) | 0.000500 (1.57%) | 0.031814 |
| HTTP before, 5 requests | 138,589 | 0 | 25 | 0% | 0.277178 (99.91%) | 0 (0%) | 0.000250 (0.09%) | 0.277428 |
| HTTP after, 5 requests | 138,580 | 137,600 | 25 | 99.29% | 0.001960 (12.27%) | 0.013760 (86.16%) | 0.000250 (1.57%) | 0.015970 |

### Concurrent validation: 15-session bursts

The concurrent comparison launches 15 independent sessions within milliseconds,
each sending a first request and two immediately appended follow-ups. Every
session has a unique approximately 3.2K-token tail after the common prefix, so
follow-up cache measurements exercise session-specific content, not just the
shared instructions. There is no request pacing or application throttle.

Each cohort runs two rounds, reversing the before/after arm order. A second
run uses a fresh synthetic prefix and cohort key and reverses the initial arm
order. Bootstrap requests establish the familiar prefix and are excluded.
All completed batch sockets are closed before the next batch; no product
connection policy changes. Reproduce with:

```sh
CODEX_AUTH_FILE=/path/to/auth.json PROBE_CONCURRENCY=15 PROBE_FOLLOWUPS=2 \
  PROBE_REPEATS=2 bun scripts/bench-codex-cache-affinity.ts
# Repeat with PROBE_ARMS=header,session for the opposite initial order.
```

Retained primary samples: [first cohort](codex-cache-affinity-burst.ndjson) and
[fresh-cohort replication](codex-cache-affinity-burst-replication.ndjson).

Primary runs were made October 18, 2026 between 11:03 and 11:05 UTC. Four
15-session bursts per arm (two per independent cohort), totaling 60 new sessions
and 120 follow-ups per arm. First-request launch spans were 6–27 ms. All 360
measured requests returned the expected output; all 12 bootstrap requests also
completed. No model-request errors or 429s were observed.

| Metric | Session header (before) | Shared header (after) |
| --- | ---: | ---: |
| First requests reusing the 27,520-token common prefix | 5/60 | 60/60 |
| Mean uncached first-request input | 28,560.1 | 3,314.6 tokens |
| Mean first-request input cost, API equivalent | $0.057350 | $0.009381 |
| First-text latency, median / p95 | 2.096 / 2.767 s | 2.071 / 2.766 s |
| Follow-ups with any cache hit | 120/120 | 120/120 |
| Follow-ups also reusing session-specific content (at least 30K cached) | 116/120 | 120/120 |
| Follow-up cached-input fraction, token weighted | 99.15% | 99.47% |
| Mean uncached follow-up input | 262.6 | 162.7 tokens |
| Follow-up first-text latency, median / p95 | 1.711 / 3.159 s | 1.575 / 2.127 s |
| Conversations falling back to HTTP after handshake refusal | 2/60 | 0/60 |

The unique first-request tail is intentionally cold, explaining why the after
arm still has about 3.3K uncached tokens rather than the serial test's 190.
The first-request input saving is 83.6%, about $0.048 per new session. The two
baseline HTTP fallbacks completed all three requests successfully. The existing
transport only takes this refusal fallback for HTTP 300–499 except 429; exact
refusal statuses were not retained. Every other first request used a fresh
WebSocket/full input, and its follow-ups reused its own socket/incremental
continuation. No socket or conversation was shared across sessions.

Per-burst medians, shown to avoid hiding placement/time variation:

| Cohort / round | First-text before → after | Follow-up first-text before → after |
| --- | ---: | ---: |
| A / 1 | 2.097 → 2.208 s | 1.684 → 1.527 s |
| A / 2 | 2.236 → 2.076 s | 1.749 → 1.572 s |
| B / 1 | 2.041 → 2.076 s | 1.670 → 1.590 s |
| B / 2 | 2.085 → 1.994 s | 1.765 → 1.609 s |

The burst evidence does not show cache, latency or rate-limit harm from one
affinity key per person at the tested 15-session load. Keep the simple cohort
design: adding deterministic shards would fragment warm-up without evidence
of a benefit here. This is not a guarantee at arbitrary traffic levels. The
roughly equal first-request latency still does not establish an overall speedup.

Primary-run usage/cost totals use the same exact-model standard comparison
rates above. All cost is `gpt-6.1-sol` (100% model share); no subscription charge
is inferred. Bootstrap requests are excluded, and input includes cached tokens.

| Requests | Input | Cached | Output | Cache rate | Fresh input USD (% cost) | Cache-read USD (% cost) | Output USD (% cost) | Total USD |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Before: 60 first requests | 1,851,207 | 137,600 | 300 | 7.43% | 3.427214 (99.51%) | 0.013760 (0.40%) | 0.003000 (0.09%) | 3.443974 |
| After: 60 first requests | 1,850,073 | 1,651,200 | 300 | 89.25% | 0.397746 (70.29%) | 0.165120 (29.18%) | 0.003000 (0.53%) | 0.565866 |
| Before: 120 follow-ups | 3,705,114 | 3,673,600 | 600 | 99.15% | 0.063028 (14.44%) | 0.367360 (84.18%) | 0.006000 (1.37%) | 0.436388 |
| After: 120 follow-ups | 3,702,846 | 3,683,328 | 600 | 99.47% | 0.039036 (9.44%) | 0.368333 (89.11%) | 0.006000 (1.45%) | 0.413369 |

Exploratory runs are also retained: [first](codex-cache-affinity-burst-retained-sockets.ndjson)
and [replication](codex-cache-affinity-burst-replication-retained-sockets.ndjson).
They unintentionally retained idle sockets across batches (up to 62 rather
than the intended 15 active tasks), so they are not pooled into the primary
comparison. They nevertheless found first-prefix hits 9/60 before versus
60/60 after, 120/120 follow-up hits in each arm, and no failed model calls.
Four conversations used the normal HTTP fallback after WebSocket handshake
refusal, two per arm. The primary rerun also saw refusals, so idle-socket
accumulation alone is not an established cause.
One exploratory shared-affinity burst had a 3.334 s first-text median versus
2.101 s before; the next round was 2.008 s versus 2.044 s. This transient slower
burst is retained rather than discarded, but did not reproduce as a systematic
penalty across the two primary cohorts. Neither exploratory nor primary runs
establish why individual provider handshakes were refused.

Regression coverage includes deterministic cohorts and isolation, no-human
fallback, unchanged body and prompt text, HTTP authentication retry, matching
WebSocket pre-open affinity, and two conversations sharing affinity without
sharing sockets or response chains. Existing Claude identity tests remain in
the verification set.

Local checks: 500 tests across 20 Codex/worker/Claude-identity/OpenRouter-cache
files passed, including the worker's production request-parity tests. The 154
focused affinity/transport tests also passed after formatting. Codex and worker
TypeScript projects passed. Changed source files passed formatting and lint;
the standalone benchmark typecheck and public-repository hygiene guard passed.
Three existing human-identity-resolution tests also passed. The full monorepo suite and deployed
browser benchmark were not run for this header-only draft.
The concurrent harness extension passed its standalone TypeScript check,
format/lint and the public-repository hygiene guard; all 154 focused transport
and affinity tests passed again. The production implementation was unchanged.

## Risks and decision

Review the workspace/person affinity scope and the provider-header change
before merge. Existing sessions may pay one cold request when moving from their
old route. Busy cohorts can overflow, and eviction or account rotation can still
miss; this is not a guaranteed cache pin. No arbitrary shard count, traffic cap,
provider-wide constant, configuration switch or persisted cache-routing state
is introduced without evidence that it is needed. Synthetic requests isolate
the cost mechanism; a production/browser-task benchmark remains necessary to
claim end-to-end task latency or quality improvements.
The provider's affinity header now labels a cohort rather than an individual
session; this deliberately changes provider routing metadata, not model input.

## Not adopted: one cohort per account (October 20, 2026)

Scope: models before GPT-5.6, and the Codex affinity header. For the built-in
OpenAI/Azure route on GPT-5.6 and later, see the December 14, 2026 section
below.

A broader cohort was tried and reverted: one key per Opengeni account, used as
both this header and the OpenAI/Azure `prompt_cache_key`. It made new tenant
sessions of an embedding product start warm, but it routes every session of an
account through one prefix-and-key combination. OpenAI documents roughly 15
requests per minute per prefix-and-key combination before overflow goes to
additional machines, each starting cold. A busy account runs far above that, so
long sessions could lose their own cached history on later turns, which is
most of the cached volume. The cohort stays workspace and person, and the body
`prompt_cache_key` stays the session id. A finer design, such as a few stable
buckets per shared prefix, needs measurement under real concurrent load first.

## Decision: no cross-session caching on other routes (October 22, 2026)

Scope: models before GPT-5.6, the Codex affinity header, and every route other
than the built-in OpenAI/Azure route. The December 14, 2026 section below
supersedes it for the built-in route on GPT-5.6 and later.

This question has been reopened several times; this section settles it.

- The body `prompt_cache_key` stays the session id on every route that sends
  one. Later turns of a session are 97–98% cached on every measured route, and
  that is where nearly all input spend is. Nothing may weaken that affinity.
- The Codex workspace-and-person affinity header above stays as it is.
- OpenAI/Azure API, Claude and other routes get no cross-session prefix sharing:
  no shared cache key, no reordering of instructions or tools to create a shared
  prefix, and no warm-up requests. A new session's first request may be cold.

Why: on one deployment over seven days, a session's first request carried
1.1% of Codex input cost and 0.2% of Claude input cost (cached tokens weighted
at 10%); fully cold first requests would still be a low single-digit share. On
another, Azure first requests were 0% cached while later turns were 98% cached
at about 130K tokens each. The only ways to share prefixes across sessions on
the API routes are a shared key (the reverted account cohort above) or a
model-facing restructuring of the prompt prefix; both risk the in-session hit
rate for a small saving. Cache warmth also does not explain first-response
latency: a replayed Azure request took 12.6 s cold and 19.0 s warm with about
280 tools, and about 2.4 s with 30. Fewer eagerly loaded tools is the latency
lever.

Reopen only with a measurement showing a route's first-request uncached input
above 10% of that route's input cost over seven days, or when a provider offers
an explicit cross-request cache handle that does not depend on routing keys.

## Decision: workspace key on the built-in route for GPT-5.6 and later (December 14, 2026)

This supersedes the October 22 decision for the built-in OpenAI/Azure route on
GPT-5.6 and later models only. Earlier models, the Codex affinity header, and
the registry, Codex and Claude routes are unchanged.

- OpenAI's prompt-caching guide says that on GPT-5.6 and later the key is not
  needed to optimize caching and only separates cache accounting, so requests
  under different keys never share a cached prefix. Production data from the
  registry azure-sol route, which sends no key, shows no cache loss up to 70
  requests a minute (below). A per-session key makes every new session write
  the shared tools-and-instructions prefix again.
- On those models the built-in route sends one key per workspace:
  `sha256(JSON.stringify(["opengeni-prompt-cache-workspace-v1", workspaceId]))`
  in hex (`apps/worker/src/activities/agent-turn/prompt-cache-key.ts`). Keys
  differ per workspace, so caches are never shared across workspaces or
  tenants, and the raw workspace id is never sent. The turn and its compaction
  requests carry the same key. Model ids that do not parse as GPT-5.6+ (for
  example a custom Azure deployment name) keep the session id.
- `OPENGENI_OPENAI_PROMPT_CACHE_KEY_SCOPE=session` restores per-session keys.

Why this does not repeat the account cohort (#5161, reverted by #5179): that
cohort shared one key across an account on models where OpenAI routes by key
and advises about 15 requests per minute per key, so a busy key could overflow
to cold machines and lose long sessions' cached history. For GPT-5.6 and later,
OpenAI's guide says the key is not needed to optimize caching and only
separates cache accounting, and production data agrees: the registry azure-sol
route (gpt-6.1-sol) sends no key at all, and its cached share by provider-wide
request rate in 5-minute windows was 92.1% under 5 rpm (495M input tokens),
93.2% at 5–10 rpm (301M), 95.3% at 10–15 rpm (139M), 91.8% at 15–30 rpm (46M)
and 95.9% above 30 rpm (48M, peak 70 rpm). There is no cache loss up to 70
requests a minute. One workspace key on the built-in route peaks well below
these rates: the busiest built-in workspace reached 12 rpm, and two customer
workspaces burst to 49 and 35 rpm, all in short sessions.

Evidence (production, seven days, from `opengeni_model_tokens_total` and usage
facts, excluding session-title calls and prompts under 1,024 tokens; warm
means a cost per token under 0.05 micro-USD, where cold first calls sit at
about 0.14–0.15):

- Customers: 705 first calls, 0.3% warm; 30 later calls, 70% warm.
- The synthetic uptime prober: 12,588 first calls, 0% warm; 2,213 later calls,
  99.9% warm.
- The built-in route overall: 260M input tokens, 15% cached and 84% cache
  writes. Expected saving about $110/month in production and $11/month in
  staging.

Later calls are already warm; the waste is the first call of every new
session.

Who the saving comes from: the synthetic uptime prober's first calls cost
$29.32 a week (12,588 calls, 212.5M tokens); customers' first calls cost $0.38
a week (705 calls, 2.5M tokens). About 95% of first calls, and nearly all of
the roughly $110 a month, is the prober's monitoring traffic. The customer
share is about $1–2 a month today and grows with built-in route usage.

Prober effect, accepted: with a workspace key the prober's first calls turn
warm, so it stops measuring the cold first call a brand-new customer gets. The
prober checks availability and end-to-end turn latency, and a brand-new
workspace's first session is still cold, so the cold first-call path stays
observable in customer traffic and in the per-call cache metrics. The prober
is not changed.

Watch after release:

- Primary: the prober's later-call warm share (2,213 calls a week, 99.9% warm
  before) must not fall.
- Secondary: customers' later-call warm share (about 30 calls a week, 70%
  warm) is too small to detect a drop on its own.
- Expected: the built-in route's first-call warm share rises from about 0%.

Rollback: set `OPENGENI_OPENAI_PROMPT_CACHE_KEY_SCOPE=session`.
