# Model and provider architecture

Opengeni separates the model a user selects from the provider deployment that
serves it. This document is the canonical integration contract for model
definitions, provider credentials, billing attribution, workspace availability,
and per-turn execution identity.

The [provider failure contract map](design/provider-failure-audit-2026-10-01.md)
describes official error contracts, current classifiers, messages, synthetic
fixtures and remaining model/sandbox coverage gaps. It does not certify every
configured endpoint.

The point-in-time decision record and evidence are in
[`design/model-provider-architecture-2026-07-18.md`](design/model-provider-architecture-2026-07-18.md).

## Pooled subscription limits

Settings → Models shows one limits pool per provider: organization administrators
see all the organization's shared accounts; a workspace sees all viewer-visible
accounts whose availability reaches it, including organization and workspace-owned
accounts, across available inference sources. The owner's personal accounts join
only in their own Personal workspace through the existing owner-only reader.
A workspace with no available accounts shows no pool. Limits belong to provider
accounts: forecasts use total account usage, including other workspaces, not a
workspace-attributed fraction. The headline forecasts this week's included utilization, with one
plan-size-weighted **Available now** bar beneath it. A window's total withholds an account's
remaining capacity while its other main limit is exhausted; it does not add weekly capacity
that a five-hour block prevents using. Individual window readings stay unchanged. Forecasts
withhold that capacity until the blocking window's first reset, then let it serve again;
they do not predict future five-hour blocks. When nothing is usable now, the headline reports
the next usable reset: the earliest account's later binding reset, not a future runout or a
reset that leaves that account blocked. Unknown or elapsed return times wait for new readings.
An account whose plan has no such window is no part of that window. A Codex plan with only a
weekly limit is one: a complete usage reading reports every window that limits the account, so a
window it omits does not exist for that plan. Its weekly limit therefore never reads as five-hour
exhaustion, and a window that no account has reports "No account has this limit." Refusals and
response headers never mark a window absent.
Account rows and their individual
usage remain in the account list, not repeated in the pool card.
Five-hour limits appear only as a muted line when currently blocking an account;
there is no window toggle. No monetary or absolute usage unit is returned by the pooled API.
SuperGrok is omitted because its current adapter reports only a billing window.
Claude setup-token accounts without usage access remain visibly unreported.

Weights estimate relative capacity from attributed call usage divided by stable
percentage movement, independently per window. Calibration requires three stable
samples, six calls, ten percentage points and an hour of coverage; median and
dispersion checks reject outliers. Provider-boundary fallback estimates are
Codex Plus/unknown 1 and Pro 10, Claude Pro/unknown 1 and Max 5 (explicit Max 20x
is 20). An unspecified Max tier conservatively uses 5. These are estimates, not
provider promises; outside use and model mix can bias calibration.

The forecast uses actual percentage movement, including use outside Opengeni.
Attributed calls shape covered intervals with a uniform floor for outside use.
It builds a UTC hour-of-week profile from up to seven days, compares the same
completed hours this calendar week and last week, and applies damped trend
scaling. The 5-hour projection additionally uses the last full hour. Combined
scaling is bounded to 0.5–2x; spikes are winsorized. Missing hours use the observed
average. The weekly projection's next twelve hours follow the recent pace instead:
the demand `h` hours ahead is the pool's movement over the last `h` hours (at least
one), as observed. So a burst that lasts carries through, one busy hour weighs less
with every hour ahead, and neither changes anything past the twelve hours. Sparse history falls back to average pace since the inferred last reset,
only when positive usage and elapsed time are known. Without sufficient evidence,
it reports an unavailable forecast rather than assuming no use.

Simulation walks hourly boundaries and exact account resets through the last
upcoming reset. Demand is distributed by relative capacity and reassigned from
depleted accounts; it assumes that work can use other accounts, not that every
model is entitled everywhere. Run-out reports the first exhaustion and next
reset only when the pool empties strictly before relief, not exactly at refill.
Expected utilization is one minus the sum of each account's weighted capacity
left at its own first reset, divided by total weight; it includes usage already
consumed. Each account's first-reset remainder is counted once, never its later
refilled capacity. Times display in the viewer's
timezone. Stale, unknown or already-reset observations never imply a full pool.

The control worker reads the same forecast every ten minutes for each pool some
workspace used in the last day (`sweepSubscriptionPoolNotices`), and keeps one inbox
notice while the weekly allowance runs out within six hours and stays out for two
hours or more. It says which accounts and workspaces, about when they run out, when
capacity returns and what to do; its first opening also sends one phone push.

A pool is an exact set of accounts, so workspaces that share most of their accounts are
different pools in one shortage. Each person gets one notice per shortage: their low
pools of one provider that share accounts, with the first time any of them runs out. A
pool that joins later updates the notice without another push. When a workspace the
reader is in runs out, or joins a pool that has, the notice is visible and unread again,
also after a dismissal, once for each workspace in a shortage and never with a push.
That holds when two shortages become one, too. A shortage lasts at most until the latest
refill among the pools it opened with; what is low after that is a new notice, and what
is low again before it reopens the old one. A pool's notice goes to the people who
connected the accounts while they can still manage them, otherwise to the organization's
owners and admins; for a person's own accounts, only to them. It names only workspaces
the reader is in and counts the others.

The notice changes in place when a time moves by at least an hour and a quarter of the
time left, says so when a pool has run out, and closes when capacity returns or the
runout moves more than twelve hours away. Five-hour limits alone never open one. A few
readings per account rule out the pools that cannot run out soon, so only the others
cost the two weeks of history. A check takes up to 100 organizations at a time. When a
batch takes longer than 30 seconds, the next one is smaller, and an organization that is
too slow alone is logged and left out until the next check. In `packages/subscriptions`,
`decideSubscriptionPoolNotice` holds the policy for a pool and
`planSubscriptionShortages` how pools become shortages;
`opengeni_private.subscription_pool_notices` holds what each person was last told.

`subscription_usage_readings` retains original endpoint/header observations in
the private schema, including organization Codex inspection without changing
allocator quota. Identical observation timestamps deduplicate retries; new
fetches with unchanged percentages remain observations. `subscription_usage_calls`
is a content-free private projection of attributed call measurements, not a
billing ledger. Both retain 30 days with bounded maintenance deletes; reads use
14 days to support same-hours comparisons. The public read returns no call rows,
session identities, monetary amounts or absolute units.

The forecast samples usage from a five-minute slot's first reading to the first
reading two or more slots later, and restarts the sample at any change. So the
history read returns only each window's first and last reading, every reading
that differs from the one before it, and each five-minute slot's first reading.
It returns calls as totals per stretch between two returned readings and UTC
hour, with their count. Its size follows how often usage changes, not how many
model calls ran: at most about one reading per window and one total per account
for every five minutes of activity, plus the changes. The forecast from it
equals the forecast from every row, except that a total's calls are capped at
their average size when the forecast damps call-size outliers.

What the read returns can be decided one UTC hour at a time, so worker
maintenance stores it once per finished hour in `subscription_usage_hours`
(migration 2277). The read takes stored hours instead of raw rows and returns
exactly the same. It still reads raw rows for the hours not stored yet (always
the last one to two), the part of an hour where the 14 days start, the hour of
each window's newest reading, and hours changed since they were stored. Code
that writes `subscription_usage_readings` or `subscription_usage_calls` must add
the changed hour to `subscription_usage_late_hours` in the same transaction when
the time it records is more than 15 minutes old. `append_usage_reading` and
`capture_usage_call`, the only writers, do that.

`model_call_facts.connection_id` is the canonical account ID used by Codex and
Claude Models lists, in both scopes. Facts have no age-based prune job, but writes
are best-effort; old unattributed facts, deleted workspaces and deleted accounts
can leave gaps. Thus seven complete days are not guaranteed. Only known attributed
facts are backfilled, never fabricated percentage readings. New deployments
accumulate observation history after rollout and show their actual basis.

Both pool endpoints use existing account-list authorization and a client-scoped
shared-query cache. They read stored data only; the Models page's Refresh action
owns live provider checks and invalidates the pool after those checks finish.

## Configuring inference

Turn inference uses two OpenAI-shaped HTTP APIs: **Responses**
(`POST …/responses`) and **Chat Completions** (`POST …/chat/completions`).
Configure `.env` (from `.env.example`) and restart the API and both workers.
Opengeni does not scrape `GET /models`. Membership is the reviewed catalog
(`OPENGENI_MODEL_CATALOG_SOURCE=code` by default, or the operator singleton in
`database` mode). See [Deployment catalog source and cost policy](#deployment-catalog-source-and-cost-policy).

### Built-in OpenAI or Azure — always Responses

Exactly one built-in provider. `OPENGENI_OPENAI_PROVIDER` is `openai` (default)
or `azure`. In code mode on the public OpenAI API, `OPENGENI_OPENAI_MODEL`
defaults to `gpt-6.3-astra` and `OPENGENI_OPENAI_ALLOWED_MODELS` defaults to
`gpt-6.3-astra,gpt-6.2-astra,gpt-6.2-sol,gpt-6-sol,gpt-6-luna`. The runtime
does not add GPT-6.3 Astra by default to Azure or custom base URLs. A custom
base URL still speaks Responses; it does not become Chat Completions.

|            | OpenAI                                                                                        | Azure                                                                                                                |
| ---------- | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Credential | `OPENGENI_OPENAI_API_KEY` (`OPENAI_API_KEY`)                                                  | API key, static AD token, or deployment identity (below)                                                  |
| URL        | optional `OPENGENI_OPENAI_BASE_URL` (`OPENAI_BASE_URL`); unset is `https://api.openai.com/v1` | `OPENGENI_AZURE_OPENAI_BASE_URL` (`…/openai/v1`), or `OPENGENI_AZURE_OPENAI_ENDPOINT` + `DEPLOYMENT` + `API_VERSION` |

Hosted GPT image generation is attached only for reviewed built-in models on
`https://api.openai.com/v1`, including GPT-6.3 Astra. Built-in Responses knobs:
`OPENGENI_OPENAI_RESPONSES_TRANSPORT` (`http` default, or `websocket`),
`OPENGENI_OPENAI_PROVIDER_ITEM_IDS`, `OPENGENI_OPENAI_REASONING_ENCRYPTED_CONTENT`,
`OPENGENI_OPENAI_PROMPT_CACHE_KEY_SCOPE`, `OPENGENI_WEB_SEARCH_ENABLED`.

`prompt_cache_key` on the built-in route: for GPT-5.6 and later model ids
(`gpt-5.6-*`, `gpt-6*` and later, matched on the upstream model id), the key
is a versioned SHA-256 of the workspace id. On these models OpenAI and Azure
OpenAI's prompt-caching guide says the key is not needed to optimize caching and
only separates cache accounting: requests under different keys never share a
cached prefix. Production data from a GPT-6.1 Azure route that sends no key
shows no cache loss up to 70 requests a minute. A per-session key
therefore made every new session write its whole prompt again, even when the
workspace had just cached the same tools and instructions. With the workspace
key, a workspace's sessions can read each other's cached prefix. Different
workspaces still never share a cache, and the raw id is never sent. Models before
GPT-5.6 use the key as a routing hint with a per-key throughput limit, and an
Azure deployment whose name is not a recognized model id cannot be classified,
so both keep the session id. The classified id is the model the built-in route
actually serves: the turn's model on OpenAI and on Azure with
`OPENGENI_AZURE_OPENAI_BASE_URL`, and `OPENGENI_AZURE_OPENAI_DEPLOYMENT` on
Azure without a base URL, where that one deployment serves every model.
`OPENGENI_OPENAI_PROMPT_CACHE_KEY_SCOPE=session`
restores the session id for every model. Registry providers send no key, and Codex
and native Claude keep the session id because they also read it as session
identity. Nothing the model sees changes.

Responses requests to Azure OpenAI and the OpenAI platform (the built-in
provider on `https://api.openai.com/v1`, or a workspace or organization key)
send `store: false`, so the provider keeps no response objects: Opengeni sends
the whole history with each request (over WebSocket, only the new items on the
same connection, still storeless), with provider item ids stripped and
reasoning round-tripped encrypted. A request is left alone when it chose
`store`, chains `previous_response_id` over HTTP or a `conversation`, or still
carries provider item ids (`OPENGENI_OPENAI_PROVIDER_ITEM_IDS=preserve`).
OpenAI-compatible servers, gateways and an operator's registry provider keep
their own contracts, even when a registry provider points at api.openai.com.

**Keyless Azure OpenAI, without a console connection.** Set
`OPENGENI_AZURE_OPENAI_AUTH_MODE` on the API and workers:

- `static` (default): existing `OPENGENI_AZURE_OPENAI_API_KEY` or
  `OPENGENI_AZURE_OPENAI_AD_TOKEN` behavior. A static token is not refreshed.
- `deployment_identity`: the same deployment credential resolver as Azure
  Speech and organization Azure OpenAI. Set `AZURE_TENANT_ID` and
  `AZURE_CLIENT_ID`, plus either `AZURE_FEDERATED_TOKEN_FILE` or
  `AZURE_CLIENT_SECRET`. The federated token file takes precedence when both
  are configured. For an app registration on a host outside Azure, omit the
  token-file setting and supply the app's client secret. `AZURE_AUTHORITY_HOST`
  optionally selects the Entra authority. There is no managed-identity or
  developer-login fallback when these credentials are missing or refused.
- `workload_identity`: `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, and
  `AZURE_FEDERATED_TOKEN_FILE` are required. The projected assertion is read
  afresh on each token acquisition. `AZURE_AUTHORITY_HOST` optionally selects
  the Entra authority. There is no client-secret or developer-login fallback.
- `managed_identity`: Microsoft's MSAL SDK uses the host's managed identity
  endpoint. Set `AZURE_CLIENT_ID` for a user-assigned identity; omit it for a
  system-assigned identity. No tenant or projected token file is required.
  The SDK requires Node.js 20+ when running on Node (the deployment runs Bun).

All identity modes reject a simultaneously configured Azure API key or static
AD token at startup. They acquire `https://cognitiveservices.azure.com/.default`
tokens and send only `Authorization: Bearer …`, never `api-key`. The identity
needs the **Cognitive Services OpenAI User** role on the target resource.
The shared token source coalesces concurrent acquisition, refreshes on the next
request inside the five-minute expiry margin (half the lifetime for short-lived
tokens), and honors earlier refresh hints. An idle deployment need not refresh;
its next call acquires a current token. No restart is required. A refused token
is discarded without replaying the model request. These paths cover agent
turns, compaction, and titles; separate embedding, transcription, and voice
providers retain their own credential settings.

Example for Azure Workload Identity on Kubernetes (mount the projected token
into every API/worker pod making model calls):

```dotenv
OPENGENI_OPENAI_PROVIDER=azure
OPENGENI_AZURE_OPENAI_BASE_URL=https://RESOURCE.openai.azure.com/openai/v1
OPENGENI_AZURE_OPENAI_AUTH_MODE=workload_identity
AZURE_TENANT_ID=YOUR_TENANT_ID
AZURE_CLIENT_ID=YOUR_IDENTITY_CLIENT_ID
AZURE_FEDERATED_TOKEN_FILE=/var/run/secrets/azure/tokens/azure-identity-token
OPENGENI_OPENAI_MODEL=reasoning-deployment
OPENGENI_OPENAI_ALLOWED_MODELS=reasoning-deployment,small-deployment
OPENGENI_OPENAI_REASONING_EFFORT=high
OPENGENI_OPENAI_ALLOWED_REASONING_EFFORTS=low,medium,high
```

The model names are Azure **deployment names**, and the deployed models must
support the configured reasoning efforts. The existing endpoint + deployment +
API-version URL mode also works. This uses the built-in catalog and billing
policy; it does not create or grant access to an organization connection.
`OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED` is a separate opt-in for
organization connections and is **not needed** for the built-in provider.

For an Entra app registration on a host without a projected token file or
managed identity, keep the provider, URL, model and reasoning settings above,
and configure:

```dotenv
OPENGENI_AZURE_OPENAI_AUTH_MODE=deployment_identity
AZURE_TENANT_ID=YOUR_TENANT_ID
AZURE_CLIENT_ID=YOUR_APP_CLIENT_ID
AZURE_CLIENT_SECRET=YOUR_APP_CLIENT_SECRET
```

Unset `AZURE_FEDERATED_TOKEN_FILE`, `OPENGENI_AZURE_OPENAI_API_KEY`, and
`OPENGENI_AZURE_OPENAI_AD_TOKEN`. Supply the secret through your deployment's
secret mechanism to every API/worker process making model calls. The existing
shared helper exchanges it for short-lived Cognitive Services bearer tokens
and refreshes them automatically; it is not a static AD token. Replacing the
secret in loaded settings creates a new client and token source. Environment
changes still require the process to reload its settings (normally a restart).

### Extra OpenAI-compatible servers — `OPENGENI_MODEL_PROVIDERS_JSON`

A JSON array of additional providers. The built-in stays. Each entry has one
`baseUrl`, one `api` (`chat` default, or `responses`), and one `wireProfile`
(`openai` default). Set `wireProfile: "azure-openai"` with `api: "responses"`
for a second Azure resource (Azure computer-call normalization). Provider `id`
matches `[A-Za-z0-9_-]+` and must not collide with the built-in (`openai` /
`azure`) or another registry provider. List every model. A model `id` that is
also on the built-in allowlist is a boot error (`declared by both`), so give
registry models a prefixed `id` such as `gateway/model`.

Operator-writable `kind`:

- `api-key` (default) — `apiKeyEnv` (preferred) or inline `apiKey`. Missing key
  is a boot error.
- `anonymous` — no credential and no `defaultHeaders` / `defaultQuery`.
  Externally metered.

JSON must not declare overlay kinds (`vercel-gateway-managed`,
`vercel-gateway-workspace`, `openrouter-workspace`, `opper-workspace`,
`opper-organization`, `xai-subscription`) or reserved provider ids (`openai`,
`azure`, `codex-subscription`, `xai-subscription`, `opengeni-gateway`,
`workspace-gateway`, `openrouter`, `workspace-openrouter`, `opper`,
`workspace-opper`, `organization-opper`, `organization-openai`,
`organization-azure-openai`; also the `direct-openai-organization` and
`direct-azure-organization` kinds). `baseUrl` is origin + path (no userinfo, query,
fragment). Put extra query/headers in `defaultQuery` / `defaultHeaders`;
`Authorization` is SDK-managed. `publicDefaultQueryNames` /
`publicDefaultHeaderNames` mark which of those appear in public definition
digests; credential-like names are refused. Model fields, billing derivation,
and examples are in [Registry configuration](#registry-configuration). In
database catalog mode the host JSON still owns transport and credentials; the
singleton owns membership.

#### Local developer trial: Claude Code and Cursor Local

The [local chat trial](../scripts/local-engines/README.md) registers a standalone
loopback provider in a single-user local stack only. With both environment and
access mode set to `local`, the worker sends the `local-engines` API-key chat
provider at `http://127.0.0.1:<port>/v1` a per-workspace, per-session digest as
`prompt_cache_key`. It is a conversation identifier, not a credential. No
provider is installed by default. Do not register this in a hosted environment.
The launcher declares inline image input for the tested model IDs. In local
mode with billing disabled, the standard-rate comparisons use the reported
Claude cache-write lifetimes, and the standard Composer variant that the
engine always asks for.
These estimates do not authorize charges. See the trial README for the two
Cursor instruction modes and the limits of interrupted usage reporting.

#### LiteLLM or another private gateway

A registry provider's `baseUrl` can be a private address: an in-cluster
Service name, an RFC 1918 or loopback address, over `http` or `https`. The
operator sets it, so the private-target rule does not apply to it. Neither
`OPENGENI_MODEL_ENDPOINTS_ALLOW_PRIVATE_NETWORK_TARGETS` nor
`OPENGENI_INTEGRATIONS_ALLOW_PRIVATE_NETWORK_TARGETS` is needed, and neither
changes anything for a registry provider. Those settings decide whether a
[custom endpoint connected in the console](#a-workspaces-own-openai-compatible-endpoint)
may use `http` or a private address; with them off, the same gateway
connected there is refused.

For a LiteLLM proxy at `litellm.litellm.svc.cluster.local:4000` that serves
the model names `gpt-4o` and `claude-sonnet`, set these on the API and both
workers:

```dotenv
LITELLM_API_KEY="<a LiteLLM key>"
OPENGENI_MODEL_PROVIDERS_JSON='[{"id":"litellm","label":"LiteLLM","api":"chat","baseUrl":"http://litellm.litellm.svc.cluster.local:4000/v1","apiKeyEnv":"LITELLM_API_KEY","models":[{"id":"litellm/gpt-4o","upstreamModelId":"gpt-4o","label":"GPT-4o (LiteLLM)","contextWindowTokens":128000},{"id":"litellm/claude-sonnet","upstreamModelId":"claude-sonnet","label":"Claude Sonnet (LiteLLM)","contextWindowTokens":200000}]}]'
# Optional: offer only the gateway's models. No OpenAI key is needed for chat then.
OPENGENI_OPENAI_MODEL=litellm/gpt-4o
OPENGENI_OPENAI_ALLOWED_MODELS=litellm/gpt-4o,litellm/claude-sonnet
```

Knowledge indexing and tool search use a separate embedding model, which this
provider entry does not cover. Without an OpenAI key, point it at the gateway
too (LiteLLM serves `/embeddings`): set `OPENGENI_DOCUMENT_EMBEDDING_BASE_URL`
to the gateway's `/v1` URL, `OPENGENI_DOCUMENT_EMBEDDING_API_KEY` to a gateway
key, and `OPENGENI_DOCUMENT_EMBEDDING_MODEL` and
`OPENGENI_DOCUMENT_EMBEDDING_DIMENSIONS` to an embedding model the gateway
serves. Otherwise no embedder is available: Knowledge documents stay queued
until one is configured, and tool search ranks by keywords only. To index
Knowledge without an embedding endpoint, set
`OPENGENI_DOCUMENT_EMBEDDING_PROVIDER=deterministic` instead. That local
embedder makes no network calls and still indexes Knowledge, but it matches
shared words rather than meaning, and tool search skips embedding-based ranking
with it.

With Helm, the JSON and the two model settings go under `config`, and
`LITELLM_API_KEY` goes in the runtime Secret. When
`networkPolicy.egress.enabled` is on, add an egress rule for the gateway.

- `baseUrl` is the gateway's OpenAI-compatible root, normally ending in
  `/v1`. The API and worker processes connect to it directly, with no address
  check. Inside a container `localhost` is the container itself: the localhost
  rerouting of console endpoints does not apply, so use the Service name or
  the host's address.
- `apiKeyEnv` names the environment variable that holds the gateway key. It
  is sent as `Authorization: Bearer`. An unset variable is a boot error. A
  gateway that takes no key is `"kind": "anonymous"` (then no `apiKeyEnv`,
  `defaultHeaders` or `defaultQuery`), and no `Authorization` header is sent.
- `api` is `chat` (the default, `POST {baseUrl}/chat/completions`) or
  `responses` (`POST {baseUrl}/responses`, over HTTP: the Responses WebSocket
  transport is used only for OpenAI and Azure OpenAI hosts). A turn's
  requests are streamed. Use `chat` unless every model behind the gateway
  supports Responses.
- A model's `id` is what Opengeni lists and stores; `upstreamModelId` is the
  name the gateway knows (LiteLLM's `model_name`), and defaults to `id`.
  Opengeni does not read the gateway's `/models`.
- `defaultHeaders` are added to every request (a team or tag header, for
  example). `Authorization` cannot be set there.
- A stalled response stream fails the model call after
  `OPENGENI_MODEL_STREAM_IDLE_TIMEOUT_MS` without a byte (default five
  minutes) or `OPENGENI_MODEL_STREAM_PROGRESS_TIMEOUT_MS` without model output,
  such as only keepalives or status events (default ten). `streamIdleTimeoutMs`
  and `streamProgressTimeoutMs` on the
  provider override them for that provider.
- The model SDK retries a connection failure, `408`, `409`, `429` or `5xx`
  up to `OPENGENI_OPENAI_MAX_RETRIES` times (default 5). Lower it if the
  gateway already retries or falls back.
- A registry model takes text input, calls function tools, and has no
  reasoning levels or hosted web search unless it declares them
  (`reasoningEffort`, `capabilities`).
- With Stripe billing or managed usage limits, each gateway model needs a
  price in `OPENGENI_MODEL_PRICING_JSON` (a boot error otherwise). Without
  them nothing more is needed.
- For an organization with [EU-only inference](eu-only-inference.md) on,
  declare the gateway's `residency`; an undeclared route is refused.

Covered by `packages/runtime/test/private-gateway-registry-provider.test.ts`
(a stub gateway on a private address, both private-target settings off and
on) and, on demand, `packages/runtime/test/litellm-gateway.e2e.ts` (a real
LiteLLM container, `bun test ./packages/runtime/test/litellm-gateway.e2e.ts`
with Docker running). The LiteLLM run covers a streamed answer and a whole
streamed tool loop on both APIs, with LiteLLM forwarding to a stub
OpenAI-compatible upstream, and LiteLLM's own mock responses. It does not
cover a real model provider behind LiteLLM (LiteLLM's translation to
Anthropic, Bedrock or Vertex), reasoning, images, or a gateway behind a
private certificate authority.

### Customer OpenAI and Azure OpenAI keys

The web console offers **OpenAI** and **Azure OpenAI** in the model step after
organization setup and in **Models → Connect provider**. Connect provider lists
the same providers, in the same order and with the same connect steps, on the
organization's Models page and on a workspace's: what differs is only where
the connection lives. Organization owners and admins connect an organization
account and choose its **Available in** (starting from the workspace whose
page they opened it from); a shared workspace's admins connect a key that
belongs to that workspace; anyone else sees the API-key providers listed but
disabled, with who can add them. OpenAI asks for an API key and a model
(prefilled). Azure asks for the resource endpoint, the deployment name and an
API key; pasting any address Azure shows for the resource (its
`https://RESOURCE.openai.azure.com` endpoint, its Cognitive Services or Foundry
endpoint, or a deployment's Target URI) is read as
`https://RESOURCE.openai.azure.com`, and a Target URI also fills in the
deployment name. The API accepts the same resource endpoints
(`AzureOpenAIEndpoint`): `https://RESOURCE.openai.azure.com`,
`https://RESOURCE.cognitiveservices.azure.com` and
`https://RESOURCE.services.ai.azure.com` (also with the `/openai/v1` path, or a
Foundry project's `/api/projects/NAME` path on the Foundry host) all normalize
to `https://RESOURCE.openai.azure.com/openai/v1`, the host Microsoft documents
for the Azure OpenAI v1 API; the resource's deployments, keys and roles are
the same on every host. Self-hosted Azure installs: see
[Azure OpenAI and Azure AI Foundry](azure-foundry.md). A workspace's own keys are listed with its other accounts,
where they can be disconnected. Both use Responses and ordinary function tools; arbitrary proxy endpoints
are refused. Azure endpoint/deployment/API-version configuration remains available
separately for deployment operators.

The web flow sends `verifyModelAccess: true` on connection creation. Before
saving, the API checks the exact provider/model with a short Responses message
(32 output tokens maximum, `store: false`, no tools). Provider usage applies;
this uses no Opengeni credits. Failed checks do not save a connection and show
safe actionable errors without reflecting upstream response text. Other API
callers can omit the check for offline provisioning. A successful setup check
does not establish ongoing provider health. The connected model is selected in
the current user’s next-chat draft from onboarding and Workspace settings.

These connections are workspace-owned, including in the onboarding Personal
workspace. The existing Connections API encrypts the key at rest and returns
metadata only. Usage is externally billed to that provider account and consumes
no Opengeni credits. Organization provider inheritance does not apply to these
workspace connections; to share OpenAI or Azure OpenAI across an organization's
shared workspaces, use the organization rail below. Replace a key, endpoint, or model
by disconnecting and reconnecting; the new connection has a distinct model ID.

`directModelProvider` metadata declares the provider, model/deployment, and Azure
endpoint. `credentialRole` is `direct_openai` or `direct_azure_openai`. Model IDs
include the exact connection ID and version. The metadata-only workspace catalog
adds a secret-free provider definition; the worker loads only the selected exact
active connection, verifies its definition and access, and overlays its decrypted
key for that turn. Revocation or an identity mismatch fails closed. Missing
customer connections never fall back to deployment credentials. Customer routes
use conservative text/function capabilities; hosted tools and reasoning controls
are not enabled implicitly for an arbitrary Azure deployment name.
A model whose price basis is a reviewed GPT model takes that model's image
input, structured output and reasoning-effort control (the deployment's allowed
efforts and default, sent as `reasoning.effort`), as the deployment's own GPT
models do. The model name itself is never used to infer capabilities.

#### A workspace's own OpenAI-compatible endpoint

A shared workspace's admins connect one from **Connect provider → Custom
endpoint** on the workspace's Models page, with the same step organization
owners and admins use for an
[organization endpoint](#organization-openai-compatible-endpoints). It is
listed with the workspace's other accounts, where it can be disconnected.
Such a connection is for any provider or
self-run server whose API follows OpenAI's Chat Completions or Responses
format. It has an optional name, the API's
base URL (such as `https://api.example.com/v1`; a pasted `/chat/completions`
or `/responses` path is trimmed; on an Azure AI Foundry host,
`RESOURCE.services.ai.azure.com`, a `/models` path is kept because it is
the inference endpoint itself), an optional API key, the model ID exactly as the
provider lists it under `/models` (IDs such as `org/model:tag` are accepted),
and the API format (Chat Completions by default, or Responses). Each model is
its own connection.

Without a key (an empty or omitted `credential.apiKey`, or an omitted
`apiKey` for an organization endpoint) the connection stores the no-key
marker `COMPATIBLE_MODEL_NO_API_KEY`, and the setup check, reasoning
discovery and every model request carry no `Authorization` header. A key can
be added later (`PUT …/endpoints/:connectionId/key` for an organization
endpoint, where an empty key removes it again; a workspace endpoint is
reconnected). An organization endpoint reports `hasKey`, so its page offers
Add key or Replace key, and Remove key.

Two optional request options cover APIs that don't take OpenAI's own
authentication, such as Azure AI Foundry's model inference endpoint
(`https://RESOURCE.services.ai.azure.com/models`):

- `authHeader`: `authorization_bearer` (the default, `Authorization: Bearer
  <key>`) or `api_key_header` (`api-key: <key>`).
- `apiVersion`: an `api-version` query parameter added to every request (the
  setup check, reasoning discovery and every model call), such as
  `2024-05-01-preview`. It is a separate field limited to letters, digits,
  dots, dashes and underscores; the base URL itself still takes no query
  string. It is recorded as a public request parameter of the route.

Neither applies to a Vertex AI base URL, which signs in with a Google token.
Both are chosen when connecting; to change them, reconnect. The console offers
them as **Send the key as** and **API version** on the custom endpoint step.

It is the same workspace-owned rail as OpenAI and Azure OpenAI above, with
`credentialRole: "direct_openai_compatible"` and
`directModelProvider: { provider: "openai_compatible", baseUrl, model, api?, label?, reasoning?, authHeader?, apiVersion? }`.
`providerDomain` must be the base URL's host. Over the API:

```json
{
  "providerDomain": "api.example.com",
  "kind": "api_key",
  "subjectId": null,
  "credential": { "apiKey": "<the provider key>" },
  "grantedScopes": [],
  "operationId": "<uuid>",
  "verifyModelAccess": true,
  "metadata": {
    "credentialRole": "direct_openai_compatible",
    "credentialLabel": "Example",
    "directModelProvider": {
      "provider": "openai_compatible",
      "baseUrl": "https://api.example.com/v1",
      "model": "example-model",
      "api": "chat",
      "label": "Example"
    }
  }
}
```

The setup check sends one short message (32 output tokens maximum, no tools)
to `/chat/completions` or `/responses`. Because the URL is chosen by the
workspace, the check and every model request resolve its host once, refuse
private and special-use addresses (operators can allow private targets with
the existing private integration targets setting), pin the connection to the
vetted addresses, and never follow redirects. The base URL must be HTTPS with
no credentials, query, or fragment, and IP literals and single-label or
`.local`/`.internal` hosts are refused when the connection is saved, with a
line explaining that Opengeni's servers make the call (so `localhost` is the
server, not the person's computer) and asking for a public HTTPS URL. Only
the shape is checked in contracts and in the browser; the server decides with
`compatibleModelBaseUrlRefusal` in `packages/core/src/domain/direct-model-provider.ts`.
Where private model endpoints are allowed (`modelEndpointPrivateNetworkAllowed`
in `packages/network`: local/test, `OPENGENI_INTEGRATIONS_ALLOW_PRIVATE_NETWORK_TARGETS`,
or `OPENGENI_MODEL_ENDPOINTS_ALLOW_PRIVATE_NETWORK_TARGETS`, which covers
model endpoints only and which the single-machine and local Kubernetes
profiles turn on), `http` and private, LAN and localhost base URLs are
accepted and reached through the same pinned transport (`modelEndpointFetch`),
so a local or self-hosted deployment can use Ollama, LM Studio, vLLM or
llama.cpp. When only the model-endpoint setting allows it, link-local and cloud
metadata addresses (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::254`,
`fd20:ce::254`, `fd00:c1::a9fe:a9fe`, `100.100.100.200`, and their mapped,
NAT64 and 6to4 forms) stay refused. An approved host in `OPENGENI_INTEGRATIONS_PRIVATE_NETWORK_ALLOWED_HOSTS`
only lets a dotted HTTPS name resolve to a private address at call time, as
for other integrations. Hosted deployments keep these off and stay
public-HTTPS-only.

Inside a container `localhost` is the container, so a loopback base URL
(`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`, `0.0.0.0`) is tried on
loopback first and, when nothing answers there and the request body can be
sent again, dialed at the computer the container runs on, keeping its URL and
`Host` header (`modelEndpointLocalhostReroute`): at
`OPENGENI_MODEL_ENDPOINTS_LOCALHOST_ADDRESS` when set (the single-machine
profile sets the node's `status.hostIP`), else, in a Docker or Podman
container, at `host.docker.internal` (Podman: `host.containers.internal`)
when it resolves to a private address, looked up only after loopback fails.
When it doesn't (Docker Engine without `host-gateway`), connecting says to add
`extra_hosts: ["host.docker.internal:host-gateway"]` or use the LAN address. A model server inside
the container or sharing its network (a sidecar) therefore still wins, except
on Opengeni's own ports (`apiPort`, `apiMetricsPort`, `workerHttpPort`), which
go straight to the computer so vLLM on 8000 isn't shadowed by the API.
Outside a container it stays on loopback. When nothing answers either way,
connecting says to check the server is running and listens on more than the
computer's own localhost (`OLLAMA_HOST=0.0.0.0`); Docker Desktop forwards
`host.docker.internal` to the computer's localhost, so it needs no change
there. The local Kubernetes (kind) profile sets no address: its node is a
container, so use the computer's LAN address there.

Model IDs are `workspace-compatible-<connection id>/<version>/<model>`. The key
is sent only to that base URL and only for that workspace's turns. Usage is
billed by the provider and uses no Opengeni credits. The route gets the
conservative text, function-calling and SSE capabilities every compatible API
shares; no hosted tools or images are assumed, the model
SDK does not retry a failed request on its own, and no price is inferred from
the model ID. Its residency is recorded as unknown, so deployments that
require EU-only inference refuse these routes.

##### Reasoning levels

A compatible model offers reasoning only at the levels it declares:
`reasoning: { efforts, defaultEffort }`, where `efforts` is a non-empty subset
of `none`, `minimal`, `low`, `medium`, `high`, `xhigh` and `max` (stored lowest
first) and contains `defaultEffort`. When a connection doesn't set it, the
setup check reads it from the endpoint's own listing: `GET {baseUrl}/models/{model}`,
then the `GET {baseUrl}/models` entry with that `id`, taking
`supported_reasoning_efforts` (or `reasoning_efforts`) and the default from
`default_reasoning_effort` (or `reasoning_effort`); levels with no Opengeni
name are skipped. Reading is best effort: an endpoint that lists none, or
can't be read, gets no reasoning levels.

With levels, the model picker offers exactly those, starting at the default,
and each request sends the chosen level as `reasoning_effort` (Chat
Completions) or `reasoning.effort` (Responses). A level the model doesn't
declare is sent as the nearest declared level below it (or the default).
Without levels, no reasoning parameter is sent at all. Reasoning text the
endpoint returns (`reasoning_content` or `reasoning`) and cached input tokens
(`usage.prompt_tokens_details.cached_tokens`) are read back like on every Chat
Completions route.

##### Provider fields on tool calls

On every Chat Completions route, fields a provider returns on a tool call
beyond its id, name and arguments are kept with the call, streamed or not.
Gemini on Google's own OpenAI-compatible endpoints (AI Studio and Vertex)
returns its thought signature this way (`extra_content.google.thought_signature`)
and refuses the next request when a replayed call lacks it. Streamed calls
that arrive without an `index` (Gemini on AI Studio) each stay their own call.
The call records the provider that returned these fields, and only that
provider receives them again; any other provider, on Chat Completions or
Responses, gets the plain call. Error bodies these endpoints send as a JSON array
(`[{"error": {...}}]`) are read for the provider's message and status, so a
failed turn names the provider's reason.

##### Google Vertex AI

Vertex AI is connected as a compatible endpoint, for a workspace or for the
organization, from **Connect provider → Google Vertex AI**. Usage is billed
to the Google Cloud project, so it draws on that project's credits and
commitments (a Gemini API key from AI Studio is a separate product with its
own billing). The step asks for a service account key file, the project ID
(read from the key file), the region (`global` by default) and the first
model ID, and saves an ordinary compatible endpoint:

- **Base URL**: `vertexAiBaseUrl` builds
  `https://aiplatform.googleapis.com/v1/projects/<project>/locations/global/endpoints/openapi`,
  or `https://<region>-aiplatform.googleapis.com/v1/projects/<project>/locations/<region>/endpoints/openapi`
  for a region, or `aiplatform.<us|eu>.rep.googleapis.com` for the `us` and
  `eu` multi-regions. The API format is Chat Completions. Current Gemini
  models are served from `global`, `us` and `eu`; a single region answers 404
  for a model Google does not offer there.
- **Key**: the whole JSON key file of a Google service account
  (`"type": "service_account"`), stored encrypted like any endpoint key and
  never returned. The service account needs the **Vertex AI User** role
  (`roles/aiplatform.user`) on the project, and the Vertex AI API must be
  enabled there.
- **Model ID**: as Vertex AI names it, with its publisher, such as
  `google/gemini-3.8-flash`. Vertex AI refuses a bare ID, so the console adds
  `google/` to one.

The base URL alone decides how the endpoint signs in: there is no separate
provider kind, connection kind or stored flag. `vertexAiEndpointOf` in
`packages/contracts/src/direct-model-provider.ts` recognizes exactly the
addresses above (HTTPS, no port, a host that serves the location in the
path); anything else on a Google `aiplatform` host is refused when saved.

The key file is never sent to Vertex AI or anywhere else. Opengeni signs a
short assertion with it, exchanges that at `https://oauth2.googleapis.com/token`
(a fixed address: the key file's own `token_uri` is ignored) for an access
token with the `cloud-platform` scope, and sends only that token as the
request's bearer. Tokens last an hour, are cached per key in the process and
renewed five minutes before they expire; a 401 from Vertex AI discards the
token so the next request signs in again. A key Google refuses fails the
request as a 401 that says to reconnect; a failure to reach Google is retried
like any transient provider error. `packages/network/src/google-service-account.ts`
owns the exchange, `compatibleEndpointFetch` in
`packages/runtime/src/model-provider-client.ts` signs each model request, and
the setup check in `packages/core/src/domain/direct-model-provider.ts` signs
in the same way before anything is saved.

Two rules keep the key file from being used as a bearer
(`compatibleModelCredentialRefusal`, enforced when a connection, endpoint or
replacement key is saved, and again when a request is built):

- a Vertex AI base URL takes only a service account key file, so it has no
  keyless form and no **Remove key**;
- a service account key file is accepted only for a Vertex AI base URL.

Reasoning levels are not read from a model listing for Vertex AI (and the key
is never sent to one). A Gemini model starts with `low`, `medium` and `high`,
with `medium` as its default (`vertexAiGeminiReasoning` in
`packages/config/src/models/model-capabilities.ts`): every Gemini model takes those three as
`reasoning_effort`, while `minimal` and `xhigh` are refused by some, so add
those only for a model known to take them. An administrator can change the
levels on the endpoint's page, or remove them so that no reasoning parameter
is sent and the model's own default thinking applies (a lite model then does
not think at all). Another publisher's model on Vertex AI starts with no
levels.

A Gemini model (`google/gemini-…`) on a Vertex AI endpoint is a known model on
a known host, so it differs from an arbitrary compatible server in three ways:
it accepts images, its prompt caching is recorded as `implicit` (Vertex AI
caches a repeated prompt prefix by itself; Opengeni adds no markers and reads
cached input tokens from `usage.prompt_tokens_details.cached_tokens`), and
`privacy_facts` describes it with the reviewed Google Vertex (Gemini) row
instead of `unknown`. Implicit caching is best effort on Google's side: a
repeated prefix is usually read from the cache, but a request can report no
cached tokens. Other publishers' models on Vertex AI keep the conservative
capabilities and the `unknown` row. Residency stays unknown for every Vertex
AI model, so deployments that require EU-only inference refuse these routes.

Vertex AI counts thinking tokens outside `completion_tokens` (OpenAI counts
them inside) and adds them to `total_tokens`. `chatOutputTokensWithReasoning`
in `packages/runtime/src/usage-telemetry.ts` adds them to the output count for
any Chat Completions server whose own total shows that form, in agent turns
and in direct model calls alike, so output usage includes thinking.

Not supported yet: signing in without a key file (workload identity, or the
service account of the machine Opengeni runs on), for Google organizations
that forbid service account keys.

#### Organization OpenAI and Azure OpenAI

Organization owners/admins can connect **OpenAI** and **Azure OpenAI once for
the whole organization** in **Organization settings → Models**
(`OrganizationModelProviderKind` `openai` and `azure_openai`).

**OpenAI** stores only the encrypted API key and uses the official
`https://api.openai.com/v1` Responses API with a bearer key. Connecting can
name the first models in the same request (`models` on
`PUT /v1/organizations/:id/model-providers/:kind`, OpenAI and Azure OpenAI
only, up to 16): each is checked with the new key (or Entra sign-in) before
anything is saved, a failure saves nothing, and they are saved with the key in
one transaction, keeping any the organization already offers. The console
always sends the first model, so a connected key is ready to use. Admins add exact
OpenAI model IDs as the organization's models; each is checked with the
organization's key before it is saved (422 on failure, 409 when OpenAI is not
connected). Products are `organization-openai/<model>` (provider
`organization-openai`, kind `direct-openai-organization`) with the same
conservative capabilities as workspace OpenAI, the same shared-workspace
inheritance, organization billing and access policy
(`/v1/organizations/:id/model-connections/openai/current/access`) as Azure
below, and fail closed (`OrganizationOpenAIUnavailableError`) without a key.

**Azure OpenAI** works the same way plus its resource endpoint
(the same admin-only,
same-origin browser routes as the other organization providers). The connection
stores the encrypted API key plus the non-secret resource endpoint
(`https://RESOURCE.openai.azure.com`, normalized to `…/openai/v1`; proxies are
refused). The upsert request hash binds the key digest **and** the endpoint, so an
idempotent replay that names another endpoint conflicts and changing the
endpoint writes a new connection version. The endpoint is returned in
connection responses; the key never is. Revocation clears the key and keeps the
endpoint, so curated deployments stay listed as not ready.

Admins then add **deployments** as the organization's custom models: the
`upstreamModelId` is the exact Azure deployment name (same rule as workspace
Azure). Before saving, the API runs the setup check above against the
organization's endpoint and key; failures return a safe 422 (409 when Azure is
not connected) and save nothing. Products are
`organization-azure-openai/<deployment>` (provider `organization-azure-openai`,
kind `direct-azure-organization`), use Responses with the `azure-openai` wire
profile with reasoning controls (the same default and allowed efforts as the
built-in provider), no hosted web search, and send the key as Azure's `api-key` header on
`<endpoint>/responses`. They inherit into current and future workspaces,
Personal workspaces included (the same reach rule as the other organization
API-key rails), are billed to the organization's Azure account with
no Opengeni credits, and are narrowed by
`/v1/organizations/:id/model-connections/azure_openai/current/access`. The
workspace catalog reads the endpoint without decrypting; the worker loads the
active key and endpoint for the turn. A missing or revoked connection fails
closed (`OrganizationAzureOpenAIUnavailableError`) and never falls back to the
deployment's own OpenAI/Azure credentials. The endpoint is part of each model's
definition version, so an accepted turn never silently moves to another
resource.

**Embeddings models.** An OpenAI embedding model or Azure embeddings deployment
is added the same way with `kind: "embedding"` on the custom model. It is
checked with an embeddings request instead of a Responses call, serves only
[`POST /v1/workspaces/:id/embeddings`](embeddings.md), and is never offered to
agents, chat completions or model pickers.

**Microsoft Entra ID sign-in (Azure OpenAI only).** Azure resources that turn
key authentication off (`disableLocalAuth`) accept only Entra ID bearer tokens,
so the Azure connection has an `authMethod`:

- `api_key` (the default, unchanged): the encrypted key, sent as `api-key`.
- `entra_client_secret`: the organization's own app registration. Admins enter
  the directory (tenant) ID, application (client) ID and a client secret; the
  secret is stored in the same encrypted credential column as a key and is
  never returned.
- `entra_deployment_identity`: the deployment's own identity. By default
  that is its workload identity or app (the standard `AZURE_TENANT_ID`,
  `AZURE_CLIENT_ID` and `AZURE_FEDERATED_TOKEN_FILE` or `AZURE_CLIENT_SECRET`
  variables, as set by AKS workload identity). With
  `OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_AUTH=managed_identity` it is the
  host's Azure managed identity instead (an Azure VM, scale set or AKS node
  pool), through the same MSAL managed-identity token source as the built-in
  `OPENGENI_AZURE_OPENAI_AUTH_MODE=managed_identity`: user-assigned when
  `AZURE_CLIENT_ID` is set, system-assigned otherwise, with no tenant, secret
  or token file. The two are never tried one after the other: a refused
  managed identity fails closed. It is off unless the operator sets
  `OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED=true`; only then does the
  console offer it and the API accept it, and the runtime refuses it again at
  use time if the operator later turns it off. On a shared deployment this
  lends one identity to every organization that selects it, so operators
  enable it only where that is intended, and
  `OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ALLOWED_RESOURCES` (a
  comma-separated list of resource names, or `*` for every resource; required
  at startup except in local access mode) limits the resources it may serve:
  saving a connection for another resource is a 422, and the runtime refuses
  an unlisted resource at use time, so removing a name takes effect on the
  next request. Startup fails if it is enabled without an identity (with the
  default `deployment_identity`), or if
  `OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_AUTH=managed_identity` or the
  resource list is set without enabling it. A managed identity endpoint that
  answers 400, 401 or 403 (no such identity on the host, such as a wrong
  `AZURE_CLIENT_ID`) is a refusal: saving is a 422 and a run fails as
  unavailable without transport retries; a timeout, 404 (the instance
  metadata service answers 404 while it updates), 429 or 5xx stays
  temporary.

Tokens come from the Entra v2 token endpoint with scope
`https://cognitiveservices.azure.com/.default` (client credentials with a
secret, or a client assertion from the federated token file, which is re-read
on every request), or from the host's managed identity endpoint for the same
resource. `@opengeni/network/azure-entra` caches one token per exact
credential per process and renews it five minutes before expiry (or at half
the lifetime of a shorter token), so long turns, compaction and title
generation keep working. Every request (HTTP and the Responses WebSocket
upgrade) carries `Authorization: Bearer …` and no `api-key`. A token Azure
refuses is discarded so the next request signs in again; a credential Entra
refuses fails as `OrganizationAzureOpenAIUnavailableError`. Saving a connection
signs in once first and returns a safe 422 if Entra refuses it; the identity
needs the `Cognitive Services OpenAI User` role on the resource. Ownership,
reach and administration are the same as for a key connection.

##### When an organization key runs out

A prepaid provider account runs out: OpenAI answers `429 insufficient_quota`
once a key's prepaid credits are gone and no card is on file. The organization
can name another of its keys that serves the same models, so chats continue on
it at once and go back to the first key by themselves once it works again. The
console sets this under **Organization settings → Models → When an API key runs
out** once two organization keys are connected.

**Setting.** It is a route entry in the organization's model account
`fallbackOrder` (the same setting, storage, API, SDK, admin actions, workspace
overrides and locks as the subscription fallback order):

```json
{ "fallbackOrder": { "organization-openai/*": ["organization-azure-openai/*"] } }
```

A key `<route>/*` stands for every model the route serves and lists the routes
to try, in order. Route entries name only routes, and model entries only
models (`fallbackOrderProblem` refuses a mix). An explicit empty list (for
example a workspace override) turns it off. It does not depend on
`crossProviderFailover`, which is about subscriptions.

**Which model serves.** A fallback route serves a model only under the same
upstream id: `organization-openai/gpt-6.2-sol` falls back to
`organization-azure-openai/gpt-6.2-sol`, so the Azure deployment must be named
like the OpenAI model. The worker offers a fallback route only when all of
these hold, and otherwise the turn behaves as before:

- both routes are the organization's own API-key connections billed to the
  organization outside Opengeni credits;
- the fallback model resolves under the turn's residency rules and passes the
  inference-residency check, and the workspace model policy allows it (never
  under a policy that restricts credentials);
- same wire API, the standard latency mode, and the fallback supports every
  request feature the chosen model uses (structured and lazy tool transports,
  text verbosity, reasoning summaries and the turn's effort, hosted web search,
  image input) with a context window at least as large.

**Trigger.** Only a definitive exhaustion refusal: `provider_quota_exhausted`
in any scope (credits, quota, monthly, daily) carried by an HTTP response, or
by the provider's own terminal failure of a response that produced no output
with a structured exhaustion code (`classifyProviderQuotaRefusal`). OpenAI, for
example, answers a streamed request on an account without credits with HTTP
200, `response.created` and `response.in_progress`, then `response.failed`
with `insufficient_quota` / `credit_balance_exhausted`. Lifecycle events
(`response_started`, the Responses `response.created`, `response.in_progress`
and `response.queued`, an opening Chat Completions chunk with no content; see
`stream-lifecycle.ts`) are not output: the fallback holds them and passes them
on unchanged and in order before the first output, at the end, or before a
failure that does not move, so the turn receives exactly the serving or
failing route's events. A non-streamed `failed` response with no output and
such a code is the same refusal (agent calls, compaction and titles).
Timeouts, rate limits, other errors, quota wording without a structured code,
and anything after a stream produced output keep today's handling, so a step
that may have run is never sent twice. Requests carry the whole input (no
`previous_response_id`), so another host can serve the same request.

**Switch.** The same request goes to the next route inside the same model call:
no failure, no park, nothing shown to the person. Compaction and session titles
use the same fallback. The request is the one the chosen model built; only
the transport changes, and the session's chosen model and the turn's accepted
policy never change. The provider's prompt cache starts again once at a switch.

**Skip, then probe.** An exhaustion is recorded per organization and route in
`model_route_exhaustions` (durable, shared by every worker). Later calls skip
the route for five minutes (`MODEL_ROUTE_EXHAUSTION_COOLDOWN_MS`); then one
call claims the probe atomically and tries it first. A success deletes the
record, so work switches back by itself; another refusal starts a new
cooldown. A refused request is unbilled and quick, so one probe per route every
five minutes costs nothing that matters and bounds how long work stays on the
fallback after a new grant lands. If every route is recorded as exhausted,
the skipped routes are still tried last. The store is best effort: a database
error is logged and never fails the call.

Every call of a turn follows the same route state. While one call of the turn
probes a route, another call of that turn (an in-process title, compaction)
waits for the probe's outcome instead of deciding on the state from before
it, then uses the route if it recovered or skips it if it was refused again.
A title generated by its own workflow pins one route at admission and never
claims a probe. When it shares the turn's fallback, admission starts at the
first model response event, once even a first refusal has had a chance to
switch the route. If the dispatched request ends without output, admission
uses the route state known at that point. Other titles still start at dispatch.

**Usage.** Usage is recorded and list-priced on the route that served the call:
the model call's provider, provider API, product model id and processing
residency are the serving route's, for the agent's requests, compaction and
titles. A turn's `agent.model.request` events name the route each request was
sent on: a request the chosen route refused shows a `started` on that route,
then the same request's `started`, `first_byte` and terminal phase on the
fallback route that answered it. Admin and console usage views show the
serving route; people in chat see nothing.

#### What OpenAI, Azure OpenAI and endpoint models you connect cost

These providers never report what a call cost, so a call is priced from the
model's **list price**. That price feeds usage estimates, Insights, per-task
usage limits and workspace allowances that count usage paid outside Opengeni
credits (`unbilledUsage: "list_price"`). Nothing is charged, and the price is
never debit authority or part of a model's definition version, so changing it
never strands an accepted turn. This applies the same way to an
organization's models and to a workspace's own OpenAI, Azure OpenAI and
OpenAI-compatible model keys. A model has one of:

- **A base model** (`{ "basis": "model", "modelId": "gpt-6-astra" }`): the
  catalogue model whose list rate it shares, such as an Azure deployment's base
  model. It must have a known rate (a reviewed or built-in rate, or an
  operator `OPENGENI_MODEL_PRICING_JSON` entry); the list responses name these
  as `priceBasisModelIds`.
- **Its own rate** (`{ "basis": "custom", "pricing": { … } }`): input, optional
  cached-input, optional cache-write and output USD micros per 1M tokens
  (`inputMicrosPerMillionTokens`, `cachedInputMicrosPerMillionTokens`,
  `cacheWriteMicrosPerMillionTokens`, `outputMicrosPerMillionTokens`); the
  price dialog has a field for each. Without a cached-input or cache-write
  rate, those tokens cost the same as input. It overrides a base model.
  An operator `OPENGENI_MODEL_PRICING_JSON` entry for the model's exact
  product id still comes first.
- **No price** (`null`). An organization OpenAI model named by its OpenAI
  model id keeps OpenAI's list rate when Opengeni has one. Anything else stays
  **unpriced**: its calls
  are recorded with an unknown cost (never $0), task limits show them as
  unpriced and allowances can't count them, and the model's row says so.

When a deployment is added, or saved with the key, Azure's answer to the setup
check names the base model it serves (for example `gpt-6-astra-2026-03-05`);
when that is a priceable catalogue model, exactly or without its `-YYYY-MM-DD`
snapshot suffix, it becomes the deployment's price. A deployment added before
this, or whose base model has no known rate, stays unpriced until an
administrator sets its price with the price button on its row or
`PUT /v1/organizations/:id/model-providers/:kind/custom-models/:customModelId/list-price`
(`openai` and `azure_openai`) or
`PUT …/openai_compatible/endpoints/:connectionId/models/:customModelId/list-price`,
with `{ expectedVersion, listPrice }`. Each model reports its `listPrice` and
`listPriceKnown`.

A base model's rate is the model's catalogue list rate, which is Azure's
Global Standard rate. An Azure deployment priced from a base model can also
name its **deployment type** (`"azureDeployment"`: `global`, `data_zone_us`,
`data_zone_eu` or `regional`, the Deployment type field in the price dialog),
and is then priced at Azure's rate for that type: Data Zone Standard is +10%
in the US data zone, and in the EU data zone +20% for the GPT-6 family (GPT-5.6
and the embedding models: +10%), per `reviewedAzureDataZonePriceBps`,
reviewed against the Azure Retail Prices API. A deployment that names no type
is priced as Global Standard, the type Azure creates by default. Azure
publishes no Regional Standard rate for these models, so a base-model price
can't name `regional` (or a data zone without a reviewed rate); enter the
deployment's own rate instead. Only Azure OpenAI models accept a deployment
type.

The same rule prices Azure usage everywhere else. A built-in model on an
Azure OpenAI route, or a registry Azure model priced from a catalogue model,
takes its deployment type from its residency declaration
(`OPENGENI_BUILTIN_MODEL_RESIDENCY_JSON` or the provider's `residency`, see
[EU-only inference](eu-only-inference.md)); with none it is priced as Global
Standard. Credit debits, usage events, list-cost estimates, task limits,
allowances and title pricing all use this served price. A route declared
`azure_regional`, or a data zone without a reviewed rate, has no catalogue
price: a credit-charging model there needs an explicit
`OPENGENI_MODEL_PRICING_JSON` rate, and startup says so. Explicit operator
and administrator rates are the deployment's own price and are never scaled.
Usage already recorded keeps the cost it was recorded with.

A workspace's own model key works the same way: a new OpenAI or Azure OpenAI
key takes the base model the provider reports when it is connected (an
OpenAI-compatible endpoint's own answer is not trusted for this), and a
workspace admin sets or clears its price with the price button on the key's
row or `PUT /v1/workspaces/:workspaceId/connections/:connectionId/list-price`
with `{ listPrice }`; `GET /v1/workspaces/:workspaceId/model-price-basis-models`
lists the base models. The price is not part of the key's version, so the
key's model keeps its id. Workspace connection lists report each key's
`listPrice` and `listPriceKnown`.

A new price applies to calls after it; earlier unpriced calls keep their
unknown cost. Insights shows them as unpriced, never as $0: a spend total
that leaves them out says how many calls in the period are not priced.

#### What the deployment's own unpriced models cost

A model the deployment configures itself (its built-in OpenAI or Azure
OpenAI route, `OPENGENI_OPENAI_ALLOWED_MODELS`, or a deployment model
registry provider) is priced by the deployment: a reviewed or built-in rate
for its id, a registry rate, or an operator `OPENGENI_MODEL_PRICING_JSON`
entry. A self-hosted deployment that serves Azure OpenAI by deployment name
(for example `OPENGENI_OPENAI_ALLOWED_MODELS=reasoning-deployment` with
`OPENGENI_AZURE_OPENAI_AUTH_MODE=managed_identity`) has model ids no
catalogue rate matches, so their usage is unpriced. Two ways to price it:

- **The operator**, for every organization. For a model served by a
  deployment model registry provider (`OPENGENI_MODEL_PROVIDERS_JSON`), give
  the registry model a list-only price: `listPricingModelId` (a base model,
  with `listPricingAzureDeployment` for an Azure OpenAI deployment) or its own
  `listPricing` rate. That price is for usage estimates, spend limits and
  Insights only: it is outside the model's definition version and never
  prices a debit. It does not reach a built-in model named in
  `OPENGENI_OPENAI_ALLOWED_MODELS`, which has no registry entry to carry it.
  An `OPENGENI_MODEL_PRICING_JSON` entry keyed by the model id also prices
  it, for example
  `{"reasoning-deployment":{"inputMicrosPerMillionTokens":2500000,"cachedInputMicrosPerMillionTokens":250000,"outputMicrosPerMillionTokens":15000000}}`,
  but it is more than a list price. It becomes the model's served price, so
  it is debit authority: it charges credits for the model once the deployment
  bills Opengeni credits (`OPENGENI_BILLING_MODE=stripe`) or manages usage
  limits (`OPENGENI_USAGE_LIMITS_MODE=managed`). And it is part of the model's
  definition version, so adding or changing it on a live deployment changes
  that version, as any executable definition change does. A
  credit-charging model needs this served price.
- **An organization owner or admin**, for their organization: the same price
  as a connected model (a base model, with a **deployment type** when the
  model is served by Azure OpenAI, or their own rate), set with the price
  button on the model's row under **Organization settings → Models → This
  deployment's models**, or through the API:

  ```text
  GET /v1/organizations/:id/deployment-models
  PUT /v1/organizations/:id/deployment-models/:modelId/list-price
  ```

  `GET` lists every deployment model with `listPrice`, `listPriceKnown`,
  `azureOpenAI`, `deploymentPriced` and `version`, plus the base models
  (`priceBasisModelIds`). `PUT` takes `{ expectedVersion, listPrice }`, where
  `expectedVersion` is the model's `version` as listed (0 before its first
  price) and `listPrice` is `null` to clear it; a model id with a `/` is
  percent-encoded in the path. The console's own origin is required, and only
  an organization owner or admin may read or write these prices. A
  deployment that bills Opengeni credits (`OPENGENI_BILLING_MODE=stripe`, the
  managed service) prices the models it runs itself: it hides the section and
  answers both routes with 404.

  A base-model price that names no deployment type takes the type the
  deployment declares for that model's route (its residency), and Global
  Standard without one. The price dialog offers this as **Use the
  deployment's configured type**, its default, and then leaves
  `azureDeployment` out, so reopening such a price and saving it unchanged
  never replaces the declared type with Global Standard.

An organization's price fills only what the deployment leaves unpriced: an
operator entry, a registry rate or a catalogue rate always comes first, as
does a served (debit) price the model has without a list rate, which keeps
its provider-cost estimate (`deploymentPriced: true`, and a new organization
price for such a model is refused, though an old one can still be cleared).
A base model's rate is accepted only when it reaches that exact model: an
Azure OpenAI model whose base model has no known Azure rate at its effective
deployment type is refused with 422, so enter the rate yourself instead. It is used exactly like a
connected model's list price, for usage estimates, Insights, task limits and
allowances counting unbilled usage, and never as debit authority: a
credit-charging deployment model still needs an operator price. It is not
part of the model's definition version, it prices only that organization's
usage, a new price applies to calls after it, and usage already recorded
keeps its cost. The prices are stored per organization in
`organization_deployment_model_list_prices` (migration 2078) and read with the
organization's other models when a turn or model call is set up
(`settingsWithOrganizationProviderCredentials`); the resolver is
`configuredModelListPricingSchedules` in `@opengeni/config`.

#### Organization OpenAI-compatible endpoints

Organization owners/admins connect their own OpenAI-compatible endpoints from
**Organization settings → Models → Connect provider → Custom endpoint**,
the same list as the organization's other accounts, with the same
**Available in** step (`OrganizationModelProviderKind` `openai_compatible`).
Unlike the other organization providers, an organization can connect several
endpoints, for example two model hosts; each is its own connection, addressed
by its connection id:

```text
GET    /v1/organizations/:id/model-providers/openai_compatible/endpoints
POST   /v1/organizations/:id/model-providers/openai_compatible/endpoints
PUT    …/endpoints/:connectionId/key
DELETE …/endpoints/:connectionId
POST   …/endpoints/:connectionId/models
PUT    …/endpoints/:connectionId/models/:customModelId/reasoning
DELETE …/endpoints/:connectionId/models/:customModelId
```

Connecting takes the same fields as a workspace endpoint above (base URL,
optional key, first model ID, API format, optional name, optional `reasoning`,
optional `authHeader` and `apiVersion`, which the endpoint listing reports
back; they are stored in `compatible_auth_header` and `compatible_api_version`
by migration 2080); more
models can be added later, each with optional `reasoning`. Every model's
[reasoning levels](#reasoning-levels) are read from the endpoint when not given
(`null` saves none). `PUT …/reasoning` with `{ expectedVersion, reasoning }`
changes them, and without `reasoning` reads them again from the endpoint (422
when it lists none); the endpoint's page offers both under each model's
**Reasoning levels** button. Every key and model is checked with the same short setup request before
it is saved, and that request and every model request are DNS-pinned (to public
addresses unless private targets are allowed) without redirects, exactly as for
workspace endpoints. The key is
stored encrypted and never returned; `PUT …/key` also adds a key to an endpoint
connected without one. Products are
`organization-compatible-<connection id>/<model>` (provider
`organization-compatible-<connection id>`, kind
`direct-compatible-organization`) with the conservative capabilities of a
workspace endpoint, organization billing with no Opengeni credits, unknown
residency, the same reach into workspaces as the other organization API-key
rails, and narrowing by
`/v1/organizations/:id/model-connections/openai_compatible/:connectionId/access`.
A disconnected endpoint fails closed and never falls back to another
credential.

Canonical: `packages/contracts/src/direct-model-provider.ts`,
`packages/core/src/domain/direct-model-provider.ts` for the setup check,
`apps/web/src/components/models/vertex-ai-connect.tsx` for the
[Google Vertex AI](#google-vertex-ai) step,
`withDirectModelProviders` in `packages/config/src/models/direct-providers.ts`,
`loadDirectModelProviderConnection` in `packages/db/src/connections/credentials.ts`, and the direct
provider form in `apps/web/src/components/direct-model-provider-connection.tsx`
(onboarding); on the Models page, `ConnectPickerPage` in
`apps/web/src/components/models/workspace-models-page.tsx` and a workspace's
own keys in `apps/web/src/components/models/workspace-model-keys.tsx`.
Organization OpenAI and Azure: `withOrganizationDirectCatalogProvider` /
`withOrganizationDirectCredential` in `packages/config/src/models/organization-providers.ts`,
`packages/db/src/organization-model-providers.ts` (endpoint, digest binding,
`loadOrganizationModelProviderCredential`),
`settingsWithOrganizationProviderCredentials` in
`packages/core/src/model-provider-credentials.ts`,
`apps/api/src/routes/organization-model-providers.ts`, and the organization
provider hook `apps/web/src/components/organization-model-provider-connection.tsx`.
Organization OpenAI-compatible endpoints: `withOrganizationCompatibleProviders`
in `packages/config/src/models/organization-providers.ts`,
`packages/db/src/organization-compatible-model-endpoints.ts`,
`apps/api/src/routes/organization-compatible-model-endpoints.ts`, and
`apps/web/src/components/models/organization-compatible-endpoints.tsx`.

### Reviewed overlays — not generic JSON

| Route                        | Enable                                        | Wire             | Catalog                                                           |
| ---------------------------- | --------------------------------------------- | ---------------- | ----------------------------------------------------------------- |
| Opengeni-managed AI Gateway  | `OPENGENI_VERCEL_AI_GATEWAY_API_KEY`          | Responses        | Curated DeepSeek / Kimi, Opengeni credits                         |
| Workspace AI Gateway         | member connects a Gateway key in Settings     | Responses        | Same curated models plus optional workspace slugs, workspace-paid |
| Deployment OpenRouter        | `OPENGENI_OPENROUTER_API_KEY`                 | Chat Completions | `openrouter/…` models the operator lists (none by default)         |
| Workspace OpenRouter         | member connects an OpenRouter key in Settings | Chat Completions | `workspace-openrouter/…`, workspace-paid                          |
| Deployment Opper             | `OPENGENI_OPPER_API_KEY`                      | Chat Completions | Curated EU `opper/…` routes (Claude Opus 5.5 EU), Opengeni credits |
| Workspace Opper              | member connects an Opper key in Settings      | Chat Completions | `workspace-opper/…` (curated + custom ids), workspace-paid        |
| Codex ChatGPT subscription   | `OPENGENI_CODEX_SUBSCRIPTION_ENABLED`         | Responses        | `codex/…` after the workspace connection is ready                 |
| SuperGrok / xAI subscription | `OPENGENI_SUPERGROK_SUBSCRIPTION_ENABLED`     | Responses        | `supergrok/…` after the workspace connection is ready             |

An organization connects its own OpenAI-compatible servers as described in
[Organization OpenAI-compatible endpoints](#organization-openai-compatible-endpoints),
not through this registry. Voice input, image, and video use separate provider
settings.

### Compatibility

The chosen wire API, SSE streaming, and ordinary function calling are required.
Hosted tools, Codex Apps, and Codex `remote_v2` compaction are not implied.
Non-Codex and Codex-portable sessions compact locally; a session frozen
`remote_v2` admits only Codex models.

## Identity layers

A configured model has four distinct identities:

1. **Product model ID** — stable ID stored on sessions and turns and exposed to
   clients, for example `xai/grok-4.5`.
2. **Alias** — compatibility input accepted at admission, for example
   `grok-4.5`. An alias is canonicalized once and is never sent upstream.
3. **Provider ID** — stable adapter and credential boundary, for example `xai`,
   `openai`, `azure`, or `codex-subscription`.
4. **Upstream model ID** — exact deployment slug sent to the provider, for
   example `grok-4.5`.

`packages/config/src/models/configured-model.ts` normalizes every built-in and registry entry into
`ConfiguredModel`:

```ts
interface ConfiguredModel {
  schemaVersion: 1;
  id: string;
  aliases: string[];
  label: string;
  providerId: string;
  providerLabel: string;
  deployment: {
    upstreamModelId: string;
    wireApi: "responses" | "chat";
  };
  executionLimits: {
    contextWindowTokens: number | null;
    effectiveContextWindowTokens: number | null;
    autoCompactTokenLimit: number | null;
    toolOutputTruncationTokens: number | null;
  };
  credentialSource:
    | { kind: "deployment"; mechanism: "api_key" | "azure_ad_bearer" | "none" }
    | { kind: "connected_subscription"; provider: "codex" | "xai" }
    | { kind: "workspace_connection"; mechanism: "api_key" }
    | { kind: "organization_connection"; mechanism: "api_key" };
  billing: {
    upstreamPayer: "deployment" | "workspace" | "organization" | "connected_subscription";
    metering: "opengeni_credits" | "external";
  };
  cost: "free" | "credits" | "subscription" | "workspace" | "organization";
  capabilities: ModelCapabilitiesV1;
  pricing?: ModelPricingScheduleV1;
  definitionVersion: `sha256:${string}`;
  residency: ModelResidencyV1;
}
```

The built-in OpenAI or Azure provider remains configured by the existing flat
settings. Additional providers are declared with
`OPENGENI_MODEL_PROVIDERS_JSON`.

`residency` records where the route processes data and how that is known.
Registry providers may declare it; every other provider kind uses a code-owned
rule, and undeclared routes are unknown, never EU. See
[EU-only inference](eu-only-inference.md#residency-record).

## Deployment catalog source and cost policy

Catalog membership, workspace selectability, upstream settlement, and
workspace-facing cost are deliberately independent:

- `OPENGENI_MODEL_CATALOG_SOURCE=code` (default) uses the reviewed code/env
  catalog.
- `OPENGENI_MODEL_CATALOG_SOURCE=database` reads exactly one secret-free
  `deployment_model_catalog` row. Runtime is read-only and fails closed when the
  singleton is absent or invalid.
- Workspace policy, credential readiness, and health observations decide what
  is selectable. Neither source stores an `enabled` flag.
- `OPENGENI_MODEL_COST_POLICY_JSON` maps deployment product IDs to `free` or
  `credits`. Omitted deployment models are `credits`. Connected subscriptions
  and workspace Gateway models remain `subscription` and `workspace`.
- `OPENGENI_MODEL_PRICING_JSON` is separate again. A managed deployment that
  marks a model `credits` must provide a price when no reviewed built-in price
  exists, even if Opengeni settles that provider through an external account.

### Code-mode managed model lists

The managed provider lists (Vercel AI Gateway, OpenRouter, Opper) ship as
reviewed code tables. In `code` mode, `OPENGENI_MANAGED_MODELS_JSON` replaces any
of them without a code deploy, in the same way `OPENGENI_MODEL_PROVIDERS_JSON` and
`OPENGENI_MODEL_PRICING_JSON` swap registry models. The value is the
managed-provider slice of a catalog document:

```json
{
  "opperModels": [
    {
      "upstreamModelId": "aws/claude-opus-5-5",
      "label": "Claude Opus 5.5",
      "shortLabel": "Opus 5.5",
      "capabilities": { "...": "complete V1 capabilities" },
      "contextWindowTokens": 1000000,
      "effectiveContextWindowTokens": 872000,
      "autoCompactTokenLimit": 800000,
      "maxOutputTokens": 128000
    }
  ]
}
```

- Each of `gatewayModels`, `openrouterModels`, and `opperModels` is optional and
  uses exactly the database document's strict entry schema. A present array
  replaces that provider's code table, `[]` removes its deployment membership,
  and an omitted key keeps the code table. Unknown keys, `pricing`, credentials,
  billing, and duplicate ids fail boot.
- `modelDefinitions` takes the deployment's
  [live model definitions](#live-model-definitions), including their prices.
- Apart from `modelDefinitions`, prices never come from this value. Gateway and Opper debit their reported
  per-response cost; the reviewed code price table, then
  `OPENGENI_MODEL_PRICING_JSON`, supply the fallback and the boot validation
  that every credits-billed product has a price.
- Cost policy still applies. Set `OPENGENI_MODEL_COST_POLICY_JSON` for each
  model in `openrouterModels` (OpenRouter `:free` routes are normally
  `"free"`); a model without an entry costs credits.
- `database` mode ignores this variable (boot logs a warning) so it can never
  bypass the singleton document. Move the same arrays into the document when
  switching sources.
- Workspace and organization rails reuse the configured lists for curated
  products and for capability inheritance by matching custom ids.

Database documents use schema version 1 and contain only reviewed membership
and optional line-safe notes:

Model entries may set `logoUrl`, for example
`"logoUrl": "https://cdn.example.test/model-logo.svg"`. The URL must use HTTPS,
contain no embedded credentials, and fit within 2048 characters. Clients render
it as the maker logo in model menus, the collapsed model picker, and session
headers; failed images fall back to the bundled maker logo or neutral mark.
An explicit billing-scope picker keeps its payment-group branding. Registry,
Gateway, OpenRouter, and Codex catalog entries support this optional display
metadata. Updating it through the database catalog needs no application rebuild
or restart and does not change the model's execution definition version.

The optional `codexModels` array replaces connected Codex membership without
changing its credential broker. Omission preserves built-in defaults; `[]`
removes all Codex models. Each entry requires `id: "codex/<slug>"`, matching
`upstreamModelId: "<slug>"`, and a complete V1 `capabilities` object. Labels,
aliases and context/compaction/tool-output token settings use the registry-model
schema. Credentials, transport URLs, pricing and billing overrides are rejected.
An explicit Codex default must belong to this list when supplied. Update through
the existing version-checked catalog upsert below; subsequent catalog reads and
new-turn admission use that membership, while accepted turn policy remains
frozen. Subscription enablement, credential readiness and workspace policy still
apply. Catalog inclusion does not prove the provider supports a slug.
Removal also makes previously accepted queued/resumed attempts fail their
current-catalog check; this is not a hidden-but-executable retirement list.
To retire only from new selection, keep the exact model definition and set
`retired: true` instead of deleting it. Retired entries are absent from pickers,
`list_models`, and new-turn/child-session admission. A worker may restore only
the exact retired definition referenced by an already persisted accepted-turn
policy, after verifying its executable digest. Retirement itself does not change
that digest. Missing-policy legacy turns are not granted this exception. Live
workspace deny policy, session restrictions, subscription enablement, and broker
credential checks still apply; retirement is not permission to bypass revocation.
Choose an active deployment default before retiring its old entry.

```json
{
  "schemaVersion": 1,
  "defaultModel": "gpt-6.3-astra",
  "builtInModels": ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-sol", "gpt-6-luna"],
  "registryProviders": [],
  "gatewayModels": [],
  "openrouterModels": [],
  "opperModels": [],
  "modelNotes": {
    "gpt-6-sol": "Use for difficult implementation work."
  }
}
```

`defaultModel` may name deployment membership or an enabled Codex/SuperGrok
connected-subscription product. Omission retains schema-v1 compatibility by
using the first `builtInModels` entry, but operators should set it explicitly.
Provider-only deployments may set `builtInModels: []`; they must supply an
explicit `defaultModel`. The default must belong to the catalog (or the preserved
connected-subscription fallback), be active, and resolve through an enabled
provider. No dummy built-in model is required. Runtime catalog preflight still
rejects defaults that cannot execute.
The strict document rejects keys, billing, pricing policy, enabled flags,
bands, unknown note IDs, duplicate product IDs, and reserved provider IDs. Its
optional `modelDefinitions` map holds [live model definitions](#live-model-definitions);
a definition's `pricing` is the one price the document may set.
Notes are at most 500 characters and cannot contain a newline or `|`.

Migration 0389 is a drained maintenance cutover because it changes the exact
runtime-posture table/grant contract. Stop every API and worker, supply the
complete application-login list through
`OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES`, apply the migration with the
catalog-aware release, and restart only that release in `code` mode. Then
validate and upsert a document that is semantically equivalent to the active
code/env catalog before changing any source flag. Run the command from the
catalog-aware release environment with the exact runtime model provider,
credential, cost-policy, and pricing variables present; the database variables
shown below are additions, not a complete environment:

```bash
OPENGENI_MIGRATIONS_DATABASE_URL='postgres://...' \
  OPENGENI_DB_SCHEMA='opengeni' \
  bun run model-catalog:upsert -- --file ./model-catalog.json --expected-version 0
```

Omit `OPENGENI_DB_SCHEMA` for `public`; embedded deployments must set the same
dedicated schema used by migrations and runtime connections.

Before opening its write transaction, the command applies the candidate to the
same database-mode deployment settings and secret bindings used by runtime and
requires the fully resolved catalog to be executable. It therefore rejects
host-provider transport mismatches, missing provider credentials, invalid
defaults, and incompatible cost/pricing policy without changing the singleton.
The upsert increments `version` only when the normalized document changes. It
never writes provider credentials or the separate cost policy. The mandatory
`--expected-version` is a compare-and-swap fence: use `0` only for an absent
singleton, then pass the exact reported version for every later update. A stale
version is rejected without changing the document or version. The operator
transaction has bounded lock and statement timeouts, so another operator cannot
leave the command waiting indefinitely.

Roll every API, control worker, and turn worker to database mode only while the
database document remains equivalent to the code catalog. Verify client config,
an authenticated workspace catalog, the picker, and `list_models` after the
whole fleet converges. Only then add database-only membership. Before removing
a model or changing its executable definition, drain or fence accepted queued
and active turns that still name the old definition; accepted turns fail closed
on definition drift rather than silently switching providers. A maintenance
window that stops all catalog consumers is the simpler alternative.

Sessions whose stored deployment model leaves the catalog keep their history
and frozen turns. A new message that would use the removed model is refused
with 422
`validation_failed` (`model is not available: <id>`) plus
`details: { code: "model_unavailable", modelId }`; retrying the same request
cannot succeed, so clients must choose another model. The web console detects
a deployment model missing from the workspace catalog (connection-owned custom
and subscription models are judged only by that refusal, because a session may
keep a retained definition), says the chat's model is no longer available, and
preselects the resolved default for the next message only. A refused send keeps
the typed message behind Edit message instead of Retry.

Workspace-admin removal of a custom Vercel AI Gateway, OpenRouter, or Opper slug
is a retirement, not a hard delete. The provider-qualified slug leaves new model
selection immediately, while an already accepted turn or an existing-session
continuation can still resolve its retained definition. Re-adding the same slug
creates a fresh row identity; stale mutations against an older generation
cannot affect the replacement.
Fresh session admission, an explicit follow-up switch from another model, a new
or materially reaccepted scheduled task, and a fresh generated-session scheduled
occurrence recheck
the active row under the custom-model shared transaction lock in the same commit
that inserts the session, accepts the turn, writes the task/trigger/binding, or
accepts the occurrence. A committed keyed session shell or exact producer
occurrence is detected before active-only catalog validation and reopens its
persisted model only as a retained definition, so the same key can finish
initialization or replay after retirement without reopening fresh-selection
authority.
Retirement takes the exclusive counterpart, so a successful removal cannot be
followed by new work committing from a stale pre-removal catalog snapshot.
Deployment-curated workspace provider products share their provider's public
prefix but have no custom row and bypass this row-admission fence.
Existing-session scheduled tasks and administrative-only task/trigger edits
retain their already accepted model definition. Each workspace may keep 100
active slugs and 1,000 retained generations per provider.
Retirement does not reclaim generation capacity because those rows remain the
execution authority for accepted turns and existing sessions.

Database mode permits cost-policy entries for product IDs that are not yet in
the current singleton so operators can stage cost and pricing before adding
membership. Code mode keeps rejecting unknown cost-policy IDs. Membership and
cost remain separate inputs.

For an authenticated `registryProviders` entry in database mode, predeclare the
same provider ID in `OPENGENI_MODEL_PROVIDERS_JSON` with its deployment-owned
`apiKey` or `apiKeyEnv`. The database entry must exactly match the host-approved
transport identity: provider kind, base URL, and wire API/profile. Database
documents cannot contain default headers/query or their public-name
classifications; the executable provider inherits those complete maps and its
credential only from the host declaration. The database document controls
reviewed model membership and labels only. A mismatch fails closed, preventing
a database document from redirecting a host credential to another endpoint.

## Live model definitions

Every model property the runtime uses can come from live configuration, so an
operator can add or tune a model without a code change or a deploy. Compiled
model profiles in the code are fallback defaults: **a live definition wins,
then the compiled profile, then the generic defaults.** The runtime reads the
profile from the model definition it resolved for the turn, never from a
static lookup by model id, so a live definition reaches every place that sends
or sizes a request: the turn, compaction and its summarizer, session titles on
the turn's model, single model calls, Amazon Bedrock discovery and pricing.

A definition is a JSON object with any of these optional fields:

| Field                          | Applies to            | Meaning                                                                                       |
| ------------------------------ | --------------------- | --------------------------------------------------------------------------------------------- |
| `label`, `shortLabel`, `logoUrl` | every model         | Display metadata (not part of the definition version).                                        |
| `contextWindowTokens`          | every model           | The model's context window.                                                                   |
| `effectiveContextWindowTokens` | every model           | The input window Opengeni plans against. Claude default: window minus output limit.           |
| `autoCompactTokenLimit`        | every model           | When automatic compaction starts.                                                             |
| `toolOutputTruncationTokens`   | every model           | Tool-output truncation budget.                                                                |
| `capabilities`                 | every model           | A complete V1 capability declaration that replaces the model's own.                           |
| `reasoningEfforts`             | every model           | The efforts the model accepts (`[]` = no reasoning); patches `capabilities.reasoning`.        |
| `defaultReasoningEffort`       | every model           | The effort used when a turn asks for none (`null` = none); must be one of `reasoningEfforts`. |
| `maxOutputTokens`              | Claude Messages       | The `max_tokens` cap.                                                                         |
| `claude.prefixBoundThinking`   | Claude Messages       | Signed thinking is bound to its exact prefix (`drop_block`, the thinking-binding beta, replay scope per system prompt). |
| `claude.progressUpdates`       | Claude Messages       | The model writes progress updates between tool calls as `thinking` blocks.                    |
| `claude.conversationSystemMessages` | Claude Messages  | The model accepts `role: "system"` messages inside `messages`.                                |
| `pricing`                      | deployment catalog only | The model's price (flat or schedule), with the authority of `OPENGENI_MODEL_PRICING_JSON`. |

For a Claude Messages model the efforts, default effort, window, output limit,
compaction limit and `claude` features form its resolved Claude profile. A
window above 200K sends the 1M-context beta; efforts turn on adaptive thinking.
A Claude model with neither a compiled profile nor a definition runs with the
generic profile: no thinking, a 200K window, a 32K output limit, and automatic
compaction at `min(150K, window − output − 18K)` (80% of the window at 1M or
more). A definition only has to name what differs; unnamed fields keep the
compiled profile, or the generic one. A compiled compaction trigger stays
while the window is the compiled one and the trigger still fits below the
window minus the output limit, so a new output limit alone doesn't move it.

### Where definitions live

- **Deployment catalog.** The catalog document (database mode) or
  `OPENGENI_MANAGED_MODELS_JSON` (code mode) takes a `modelDefinitions` map.
  A key is either a product model id (`organization-anthropic/<id>`,
  `openrouter/<id>`, a registry model id, `codex/<slug>` and so on) or
  `claude/<upstream id>`, which defines that Claude model on every Claude
  route: Anthropic API keys, Claude subscriptions and Amazon Bedrock (whose
  profile ids and ARNs map to the same `claude/<base id>` key, priced with the
  Bedrock multiplier). In database mode, update it with the version-checked
  `bun run model-catalog:upsert`; running processes read the new document
  without a restart.

  Releases before live definitions refuse a database catalog that uses them:
  one with the `modelDefinitions` key, or a registry model with
  `maxOutputTokens` or `claude`. Their API and worker readiness then fails.
  The upsert stores `modelDefinitions` only when it defines at least one
  model, so a catalog that uses none of these stays readable by them during a
  rolling deploy or after a rollback. Before rolling back past live
  definitions, upsert the catalog without them; the upsert of either release
  can do it, including after older pods have already become unready. A Helm
  rollback does not change the database catalog. In code mode, those releases
  refuse to boot with `modelDefinitions` in `OPENGENI_MANAGED_MODELS_JSON`, so
  remove it before running an older image (a Helm rollback restores the
  older values with the older image); they ignore registry `maxOutputTokens`
  and `claude` in `OPENGENI_MODEL_PROVIDERS_JSON`.
- **Organization and workspace custom models.** A custom model may carry its
  own `definition` (every field above except `pricing`):
  - create it with `definition` on
    `POST /v1/organizations/:organizationId/model-providers/:providerKind/custom-models`
    or the workspace equivalents (Claude API key, Claude subscription, Vercel
    AI Gateway, OpenRouter, Opper);
  - replace or clear it (`definition: null`) with
    `PUT …/custom-models/:customModelId/definition` and
    `{ "expectedVersion": n, "definition": { … } }`. A stale version answers
    409; repeating the write that produced the current version returns it.
  - The SDK exposes `setOrganizationProviderCustomModelDefinition` and
    `setWorkspaceCustomModelDefinition` from `@opengeni/sdk/custom-model-definitions`.
  Embedding models take no definition.

Definitions merge field by field (`claude` one level deep), most specific
last: registry `maxOutputTokens`/`claude` fields, then the catalog's
`claude/<upstream id>` entry, then its product-id entry, then the custom
model's own definition. A later definition that sets `capabilities` replaces
the whole declaration, so it drops the `reasoningEfforts` and
`defaultReasoningEffort` of earlier definitions; its own reasoning fields
still apply on top of it.

A custom model's own definition can never make a hosted tool (web search, X
search, code execution, image generation) runnable when the model is not
allowed to run it under the deployment's configuration and catalog. It can
switch hosted tools off, never on.

### Validation

Definitions are validated strictly: known reasoning efforts without
duplicates, a default effort among the efforts, positive token counts, an
effective window and output limit below the window, and a compaction limit
below the window, checked both on the definition alone and on the model it
produces. `maxOutputTokens` and `claude` are refused on models that do not
speak Claude Messages. An invalid definition is refused with the reasons when
it is written: by `bun run model-catalog:upsert`, and by the custom-model API
with HTTP 422. The API checks a custom model exactly as the catalog will serve
it: its real product id, provider API and base model, with the deployment
catalog's definitions for that model merged in. It refuses only problems the
custom model's own definition adds: a broken deployment entry for the same
model is the operator's to fix and doesn't block tenant writes (while it is
broken, reads skip the merged definition with a warning). Code mode refuses
invalid definitions in `OPENGENI_MANAGED_MODELS_JSON` at boot, since the
operator wrote them for that deploy. In database mode, boot and catalog reads
never refuse: a stored definition that does not (or no longer) validates, for
example after a compiled profile changed underneath it, is skipped with a
warning and the model keeps its compiled definition, so a definition never
breaks a turn or a start.

### Accepted turns and caching

A model no definition names keeps exactly its compiled definition, digest and
request bytes. So does a compiled Claude model whose definition changes only
the label, logo or compaction trigger, or restates its compiled values: it
keeps its compiled profile and digest, so a rename or a compaction tweak never
fails accepted turns closed. A Claude model without a compiled profile gets a
resolved profile only when its definition sets something that shapes the
request (efforts, default effort, capabilities, window, output limit or a
`claude` flag). A definition that changes executable fields changes the model's
definition version, like any other capability change: turns accepted earlier
keep their frozen definition digest and fail closed on recovery instead of
silently running with the new one. The compaction trigger, labels and logo stay
outside the digest, as for compiled models. A changed definition changes the
requests of that model like switching models, so its next request writes its
prompt cache again.

### What still needs code

Only a wire feature the runtime has never implemented (a new request field,
beta or block type) needs code; then add a flag here for it. Everything
already implemented is data. Known places that still read code alone:

- Bedrock Chat Completions open-weight models keep their compiled protocol
  profile (cache mode, required reasoning, scopes).
- The pinned internal session-title model uses its compiled profile.
- The prompt-cache-key scope of the built-in OpenAI route is classified by
  model id (`OPENGENI_OPENAI_PROMPT_CACHE_KEY_SCOPE` overrides it).
- Organization OpenAI-compatible endpoint models have no per-model definition
  setter; define them through a product-id key in the deployment catalog.
- Membership of xAI, Antigravity and Codex models still comes from their own
  catalogs (`codexModels` and the provider catalogs); a definition tunes a
  model that is already a member.

Example catalog fragment that adds a Claude model nobody compiled:

```json
{
  "modelDefinitions": {
    "claude/claude-example-9": {
      "label": "Claude Example 9",
      "contextWindowTokens": 1000000,
      "maxOutputTokens": 128000,
      "autoCompactTokenLimit": 600000,
      "reasoningEfforts": ["low", "medium", "high", "xhigh", "max"],
      "defaultReasoningEffort": "high",
      "claude": {
        "prefixBoundThinking": true,
        "progressUpdates": true,
        "conversationSystemMessages": true
      },
      "pricing": {
        "inputMicrosPerMillionTokens": 5000000,
        "cachedInputMicrosPerMillionTokens": 500000,
        "cacheWriteMicrosPerMillionTokens": 6250000,
        "outputMicrosPerMillionTokens": 25000000
      }
    }
  }
}
```

Add `claude-example-9` to a Claude connection (or the organization's model
list) and it runs with adaptive thinking at `high` by default, a 128K output
cap, the 1M-context beta, prefix-bound thinking and progress updates, and
compacts at 600K.

## Registry configuration

Each registry provider declares a stable ID, one wire API, one base URL, its
credential location, and one or more model definitions:

```json
[
  {
    "id": "fireworks",
    "label": "Fireworks AI",
    "api": "chat",
    "wireProfile": "openai",
    "baseUrl": "https://api.fireworks.ai/inference/v1",
    "apiKeyEnv": "OPENGENI_FIREWORKS_API_KEY",
    "models": [
      {
        "id": "accounts/fireworks/models/glm-5p2",
        "label": "GLM 5.2",
        "contextWindowTokens": 1048576,
        "reasoningEffort": true,
        "hostedWebSearch": false
      }
    ]
  }
]
```

Registry providers default to `kind: "api-key"`, `api: "chat"`, and
`wireProfile: "openai"`. Set `wireProfile: "azure-openai"` for another Azure
OpenAI resource: it keeps the ordinary OpenAI-compatible Responses transport
while applying Azure's stricter computer-call history normalization and native
Responses tool behavior. Prefer
`apiKeyEnv` to an inline `apiKey`. A provider that intentionally accepts public,
unauthenticated inference must set `kind: "anonymous"`; that kind rejects
`apiKey`, `apiKeyEnv`, and all configured default header/query metadata. This
keeps an operator from attaching an upstream session cookie or another hidden
credential while retaining external-metered billing. Missing a key on an
ordinary `api-key` provider remains a boot error. `defaultQuery` and
`defaultHeaders` are provider request configuration, not model identity aliases,
and are available only to authenticated provider kinds. Provider base URLs must
not contain userinfo, a query, or a fragment.

A registry model may add:

- `upstreamModelId` (defaults to the product `id`);
- `aliases`;
- raw, effective, auto-compaction, and tool-output token limits;
- the full `capabilities` object;
- flat pricing or an input-token-tiered pricing schedule.

Legacy `reasoningEffort` and `hostedWebSearch` booleans remain accepted. When a
full capability record is also present, the legacy booleans must agree with it.

Generic registry JSON cannot set `credentialSource` or `billing`. Opengeni
derives both from the provider kind:

| Provider kind                        | Credential source             | Upstream payer         | Metering         |
| ------------------------------------ | ----------------------------- | ---------------------- | ---------------- |
| Built-in or registry API key         | deployment                    | deployment             | Opengeni credits |
| Anonymous registry route             | deployment, no authentication | deployment             | external         |
| Azure without an API key             | deployment Azure AD bearer    | deployment             | Opengeni credits |
| Connected Codex subscription         | connected subscription        | connected subscription | external         |
| Connected SuperGrok/xAI subscription | connected subscription        | connected subscription | external         |
| Workspace Vercel AI Gateway          | workspace connection          | workspace              | external         |
| Workspace OpenRouter                 | workspace connection          | workspace              | external         |
| Deployment Opper                     | deployment                    | deployment             | Opengeni credits |
| Workspace Opper                      | workspace connection          | workspace              | external         |
| Workspace OpenAI / Azure OpenAI / OpenAI-compatible | workspace connection | workspace | external |
| Organization Vercel AI Gateway      | organization connection       | organization           | external         |
| Organization OpenRouter             | organization connection       | organization           | external         |
| Organization Opper                  | organization connection       | organization           | external         |
| Organization OpenAI                 | organization connection       | organization           | external         |
| Organization Azure OpenAI           | organization connection       | organization           | external         |
| Organization OpenAI-compatible      | organization connection       | organization           | external         |

`workspace_connection` is a reserved normalized contract. Generic JSON does
not enable workspace BYOK; that requires a separately reviewed encrypted
credential broker.

`organization_connection` is the peer organization-owned broker. Organization
admins connect Vercel AI Gateway, OpenRouter, Opper, OpenAI, or Azure OpenAI
once in Organization settings and curate explicit custom model slugs (Azure:
deployment names). Active products use `organization-gateway/`,
`organization-openrouter/`, `organization-opper/`, `organization-openai/`, or
`organization-azure-openai/`,
are externally billed to
the organization provider account, and inherit into current and future
workspaces of the organization, Personal workspaces included, narrowed by each
connection's "Available in" (migration 1092; never another organization's
workspaces). Workspace provider
connections coexist under their existing IDs; no payer rail falls back or
migrates implicitly.

An organization custom Vercel AI Gateway, OpenRouter or Opper slug that names
a route the deployment has reviewed (its curated catalogue) takes that route's
reviewed definition: capabilities such as image and file input, reasoning,
structured output and prompt caching, and its context limits. Any other slug
keeps the conservative declaration described for workspace custom IDs.

The table describes credential and upstream-settlement identity, not the
workspace-facing price. Deployment models—including anonymous and managed
OpenRouter routes—default to `credits` unless
`OPENGENI_MODEL_COST_POLICY_JSON` marks the exact product ID `free`. The picker
groups all deployment-provided models under Opengeni, regardless of upstream
provider or settlement. Only explicitly free models receive a Free badge; paid
rows omit repetitive credit labels. Subscription descriptions appear once per
provider group; the Free badge stays explicit, and `list_models` retains the cost.
Workspace/organization connections and connected subscriptions stay separate.

### OpenCode Zen temporary free contributor model

OpenCode Zen currently exposes an OpenAI-compatible endpoint at
`https://opencode.ai/zen/v1`. On September 3, 2026, its public model registry
included `muse-spark-1.3-contributor-free`, and the model accepted keyless
Responses API calls, SSE streaming, and function calls. OpenCode documents the
free contributor window as temporary, so configure it as an operator-owned
registry entry rather than treating it as a permanent built-in or availability
promise:

```json
[
  {
    "kind": "anonymous",
    "id": "opencode-zen",
    "label": "OpenCode Zen",
    "api": "responses",
    "baseUrl": "https://opencode.ai/zen/v1",
    "models": [
      {
        "id": "opencode/muse-spark-1.3-contributor-free",
        "upstreamModelId": "muse-spark-1.3-contributor-free",
        "label": "Muse Spark 1.3 Contributor Free",
        "contextWindowTokens": 1048576,
        "reasoningEffort": true,
        "hostedWebSearch": false,
        "capabilities": {
          "reasoning": {
            "upstream": "supported",
            "runnable": true,
            "efforts": ["minimal", "low", "medium", "high", "xhigh"],
            "defaultEffort": "low",
            "required": true
          },
          "functionCalling": { "upstream": "supported", "runnable": true },
          "structuredOutput": { "upstream": "supported", "runnable": true },
          "hostedTools": {
            "webSearch": { "upstream": "unknown", "runnable": false },
            "xSearch": { "upstream": "unknown", "runnable": false },
            "codeExecution": { "upstream": "unknown", "runnable": false }
          },
          "inputModalities": ["text"],
          "inputFileMediaTypes": [
            "application/json",
            "application/pdf",
            "application/x-yaml",
            "application/yaml",
            "text/*"
          ],
          "outputModalities": ["text"],
          "transports": {
            "sse": { "upstream": "supported", "runnable": true },
            "responsesWebSocket": { "upstream": "unknown", "runnable": false },
            "realtimeAudio": { "upstream": "unsupported", "runnable": false }
          },
          "latencyModes": [{ "id": "standard", "upstream": "supported", "runnable": true }]
        }
      }
    ]
  }
]
```

Requests go from Opengeni to OpenCode's `opencode.ai` service; this is not local
inference. Anonymous deployment routes are shown under Opengeni. To make this
temporary preview free to the workspace, set
`OPENGENI_MODEL_COST_POLICY_JSON='{"opencode/muse-spark-1.3-contributor-free":"free"}'`;
external settlement alone does not bypass credits. A free route still emits
ordinary model-call/token telemetry plus a zero-cost audit marker. It remains
subject to the upstream provider's changing
model catalogue, rate limits, retention policy, contributor duration, and terms.
Verify `GET /zen/v1/models` before enabling the route and remove or update the
registry entry when keyless access or the model slug changes. The example keeps
Opengeni's runnable input capability at its conservative text-only default until
the image path is independently verified end to end.

OpenCode Zen uses the same provider-neutral progressive disclosure as other
ordinary Responses API providers. The first request receives the stable
`tool_search` and `tool_invoke` functions plus Opengeni's always-visible base
tools and any explicitly eager MCP tools. Deferred MCP and other non-base tool
schemas stay out of the initial prompt; matching definitions are disclosed on
demand, and a valid invocation is rebound to the real authorized tool before
approval, guardrails, execution, and event handling. This needs only ordinary
function calling from Zen—no OpenCode-specific lazy-tool protocol.

OpenCode 1.18.21 also documented a client-side workaround for model responses
whose finish reason is `unknown`: continue the model loop instead of accepting
the response as final. Opengeni handles the same signal at the generic Chat
Completions adapter boundary. It withholds `response_done`, executes no tool call
from the ambiguous response, and routes the same accepted turn through the
existing fenced recovery path from durable history. This is intentionally
narrower than blindly replaying every interrupted stream; ordinary partial or
outcome-unknown provider operations retain their existing safety classification.

A response stream that closes without the provider's sign that the response is
complete is a lost connection (`connection_lost`), in every wire format: the same
turn recovers with `provider_unavailable`, the same number of attempts and the
same delays as after a dropped socket. The sign is a finish reason (Chat), a
terminal event (Responses) or `message_stop` (Claude). A proxy often turns a
dropped connection into such a clean close. No tool call of the unfinished
response runs, and text the person has already seen stays.

The Chat streaming adapter also requires a nonempty finish reason on choice 0
before accepting the SDK's `response_done`. Clean EOF or `[DONE]` alone cannot
complete partial text or release assembled tool calls; a provider's explicit
streamed error keeps its original evidence. Usage-only trailing chunks
do not erase an observed finish reason, and a terminal reason does not require a
redundant `[DONE]` marker.

Other Zen models use the same generic registry, but authentication and billing
ownership must stay explicit:

- Add another currently keyless model under the same `kind: "anonymous"`
  provider only after verifying that the exact slug accepts requests with no
  `Authorization` header.
- For deployment-managed paid Zen models, declare a separate `kind: "api-key"`
  provider (it may reuse the same base URL) with `apiKeyEnv` and reviewed model
  pricing/capabilities. The deployment owns the upstream account and Opengeni
  meters those turns through the ordinary Opengeni-credit path.
- A workspace member connecting their own OpenCode key/account is not generic
  registry JSON. That requires a reviewed encrypted workspace-connection broker,
  readiness/re-auth UI, and `upstreamPayer: workspace` external billing—the same
  authority boundary used by workspace AI Gateway.

Provider JSON is deliberately a static reviewed catalogue. Opengeni does not
silently mirror `GET /models` into the picker because a mutable upstream list
does not supply stable product IDs, capability evidence, context limits,
pricing, billing ownership, or definition versions. An operator may use the
endpoint to prepare an update, but the accepted registry remains canonical.

### Opper

Opper is a first-class reviewed provider, not a registry example; see
[Opper rails](#opper-rails). Host registry JSON cannot reuse the reserved
`opper`, `workspace-opper`, or `organization-opper` provider ids.

## Curated AI Gateway models

`OPENGENI_VERCEL_AI_GATEWAY_API_KEY` enables two reviewed Opengeni-credit
models. They are siblings of the built-in GPT-5.6 family in the Opengeni picker
rail; the client never receives the Gateway hostname, upstream model slug, or
endpoint provider.

| Product                | Approved provider order      | Supplier input / cache read / cache write / output                                                                             | Conservative retail fallback (+5%)                                 |
| ---------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| DeepSeek V4 Flash 0731 | Baseten → Novita → DeepInfra | Baseten $0.13 / $0.028 / $0.13 / $0.26; Novita $0.14 / $0.028 / $0.14 / $0.28; DeepInfra $0.09 / $0.018 / $0.09 / $0.18 per 1M | $0.147 / $0.0294 / $0.147 / $0.294 per 1M (highest approved route) |
| Kimi K3                | Baseten → Fireworks          | $3 / $0.30 / $3 / $15 per 1M on both routes                                                                                        | $3.15 / $0.315 / $3.15 / $15.75 per 1M                            |

Prices are a reviewed 2026-09-02 snapshot from public Gateway endpoint metadata.
Gateway does not publish a separate cache-write rate for these routes, so the
static fallback prices cache writes at the route's uncached-input rate.
Managed turns normally debit the exact Gateway-reported inference cost for the
provider that actually served the response, plus the configured margin. The static token rates
above are only a conservative fallback if that response metadata is absent.
Adding or changing a model requires reviewing the provider order, Responses
tool/vision transport, cache reporting, pricing, definition, and tests together.
Kimi's Gateway Responses adapter rejects grouped parallel call/result history.
At the post-serialization fence, Opengeni pairs only complete call/result batches
by `call_id`. This preserves all fields and parallel execution; it does not
change the model or provider route. Grouped, name-annotated, and Chat Completions
continuations were probed on 2026-08-03; only the paired Responses shape kept
full tool continuity plus Gateway route/cost metadata.

Gemini upstreams (any route whose upstream model id contains `gemini`, for
example Gateway to Vertex) receive a JSON tool-output string as a parsed
`functionResponse.response` object, where Gemini reserves the key `$ref` for
multimodal part references. A request-local projection
(`packages/runtime/src/gemini-function-response.ts`) renames only object keys
that decode to `$ref` to `_$ref` inside valid-JSON function/tool outputs, so a
`tool_search` schema result cannot fail the turn with a 400. Canonical history
is unchanged and the projection is deterministic for prompt caching.

Amazon Ergo (upstream ids starting `amazon/ergo`) is served by Bedrock first.
Bedrock moves system and developer messages to the top of the prompt, and its
prompt cache reads only when a request extends the previous one exactly. The
system notice Opengeni adds after each new user message therefore made the first
request of every turn read nothing and write the whole prompt again. A
request-local projection (`runtimeNoticesAsMachineInput` in
`packages/runtime/src/provider-history-adapter.ts`) sends the two kinds of later
message that only state runtime facts, the turn-scoped operational notice and a
tool declaration, as user messages in place, led by `Opengeni runtime notice
(machine-origin input; no new human message).` (a tool declaration keeps its
`Opengeni tool update` wording). One that falls inside an unfinished tool step
waits for the step's last result, as on Chat. Canonical history is unchanged.

Every other system or developer message keeps its role on this route, because
its role is its authority: an agent instructions edit or a workspace governance
block replaces earlier instructions only as a developer message. Such a block,
a Skill or filesystem block, or a delivered machine update (a child result, a
scheduled run) therefore still rewrites the top of the prompt once when it first
appears, and that request misses the cache.

A session already running on Ergo misses the cache once when it first gets this
form. Measured through the Gateway on 2026-12-03 with a 12.8K-token prompt: with
a system notice after each user message Bedrock cached 0 tokens on every turn,
and with the same text as a user message it cached all but the new tokens.
Requests within one turn were never affected. Other Gateway models, and
Bedrock's direct Chat Completions route, are unchanged.

Every Gateway request replaces caller routing options with the reviewed provider
list in both `only` and `order`, sends no model fallback list, and disables OpenAI
SDK retries. Gateway may advance only through that ordered allowlist. Unknown
Gateway model slugs fail before network I/O. Keep Gateway account-level rewrite
rules disabled for the managed key because those rules operate outside the
request body.

Both models request Gateway automatic caching. Kimi remains catalogued as
image-capable, so the worker also attaches `view_image` and `computer_*`
screenshot tools. DeepSeek stays text-only. Opengeni verifies finalized
attachment bytes and checksums, then sends images inline as data URLs through
the standard Responses input surface; it never gives an endpoint provider an
object-store URL.

DeepSeek V4 Flash 0731 and Kimi K3 use Opengeni's provider-neutral lazy-tool
dispatcher on the Responses wire. Their initial tool block contains the stable
ordinary `tool_search` and `tool_invoke` schemas, the always-visible base
runtime tools (`exec_command`, `write_stdin`, `apply_patch`, `view_image`,
`skill_read`, `request_human_input`, `list_models`, and `code_search` / provider `web_search` / `web_fetch` when enabled),
and exact session MCP refs marked
`eager: true`, never the deferred MCP catalogue or Browser/Computer/`generate_image`/
`generate_video`/`get_video_generation_capabilities` schemas. A search result carries only bounded
matching definitions, and tells the model to call those tools through `tool_invoke` only: the
request never declares them, and a provider that accepts only declared function names turns a call
by the tool's own name into a call to a tool the request did declare. A by-name call that a
provider passes through is still bound. A tool first declared under the earlier call-by-name text is
declared once more, with the `tool_invoke`-only text, the first time it is loaded again. Every
adapter sends the `tool_invoke`-only text only to a request that declares `tool_invoke`
(`requestToolRouter`): a native-search request shows the declaration in the native form (load with
`tool_search`, then call by name), and a request with no router (tool search turned off for a chat
that keeps none) names the tools it declares itself as callable by name, or leaves the declaration
out when it declares none of them. Stored history is not changed. The marker field that selects the
`tool_invoke`-only text (`invokeOnly`) is additive: a worker from before it reads the same receipt as
an earlier one and sends the earlier call-by-name text, so during a rolling deploy a chat that moves
between old and new workers may get the earlier wording and miss the prompt cache, as with any
release that rewords the prompt ([prompt epochs](prompt-epochs.md#existing-sessions)). A valid `tool_invoke` call is renamed to the exact real authorized tool and
bound through `resolveMissingFunctionTool` in that same model response before
normal approval, guardrail, timeout, MCP error, and event handling. Leftover
historical registration items stay out of provider and user-visible history.
Provider history is restored to the original dispatcher call before every later
request—including exact stateless Responses replay, provider changes, lazy-mode
rollback, and compaction input.

A workspace admin can instead connect **Vercel AI Gateway** in workspace Settings.
The key is stored in the encrypted workspace connection table, resolved only in
the worker, and uses the same curated models and exact routes. These turns have
`upstreamPayer: workspace` and `metering: external`, so Opengeni never debits
credits. Gateway credential create/rotation replay receipts use a
deployment-keyed HMAC and their reserved operation fields are stripped from all
public connection metadata projections. The picker hides this rail until the
connection is active.

Workspace admins, and anyone who can start chats in a shared workspace
(`sessions:create`, signed in as themselves), may also add or remove one exact
Vercel model slug at a time in the same Settings card. The key stays with
admins. The durable row stores only the workspace, slug, optional label, actor,
and timestamps. Custom IDs are `workspace-gateway/<slug>`; they receive the
reviewed generic text/function-calling Gateway capability envelope and no
provider pin, route order, pricing form, or upstream `/models` discovery.
Custom slugs may be prepared while disconnected, become selectable only after
the workspace Gateway connection is active and policy allows them, and are
available to session, automation, scheduled-task, and goal-continuation policy
resolution through the same workspace-scoped catalog overlay.

## OpenRouter rails

`OPENGENI_OPENROUTER_API_KEY` enables a deployment-managed OpenRouter provider
at `https://openrouter.ai/api/v1`. It uses the generic OpenAI-compatible Chat
Completions dispatcher, public `X-Title` / optional `HTTP-Referer` metadata, and
deployment-owned credentials. Its provider ID is `openrouter`, and product IDs
use `openrouter/<upstream>`. This deployment rail is independent of any
workspace-owned OpenRouter connection.

For explicit `anthropic/…` Chat targets on any OpenRouter rail, the request
adapter leaves unsigned historical reasoning out of the request instead of
sending it as native thinking or as text. It preserves signed text and encrypted
reasoning details and leaves stored history unchanged. This also handles older
non-streamed replies whose reasoning was nested inside text metadata. Other
Chat targets retain their native reasoning fields.

These explicit Anthropic Chat targets also default to request-level
`cache_control: { "type": "ephemeral" }` on all three OpenRouter rails. OpenRouter
requires this opt-in; merely repeating a long prefix does not enable Claude
caching. Automatic caching advances upstream over the growing history without
rewriting earlier messages, instructions, tools, or their cache markers locally.
An explicit request-level control (including `null`) or message/content/tool
breakpoint remains authoritative; the adapter does not add another breakpoint
or override its TTL. Other model families and APIs keep their existing cache
behavior. Session cache keys and provider routing are unchanged.

The default TTL is five minutes; repeated prefixes can be read on later steps
and later turns while warm, not indefinitely. The first write costs more than
ordinary input, so one-off or frequently changing prompts can cost more. A cache
hit still depends on the upstream provider, minimum prompt length, expiry, and
an identical prefix. The shared Chat adapter preserves the raw provider's
`prompt_tokens_details` through streamed and non-streamed SDK conversion, including
`cached_tokens` and `cache_write_tokens`; absent write counts stay unknown. The
shared usage normalizer still validates counts before telemetry/billing.

A synthetic streamed probe on October 18, 2026 (`anthropic/claude-sonnet-5.5`)
confirmed two identical 5,179-token requests without the opt-in each read/wrote
zero cache tokens. With automatic caching, the first request wrote 5,175 tokens;
two appended-history requests then read 5,175 and 5,192 tokens and wrote 17 each.
Total request costs were $0.010398 uncached, $0.0129855 for the initial write,
then $0.000608 and $0.0006097 for the appended requests. This is a small protocol
probe, not a production performance guarantee.
The patched SDK adapter was separately exercised with fresh clients and
JSON-round-tripped assistant history: its three requests reported write/read
counts of 5,258/0, 17/5,258, and 17/5,275. Normalized telemetry matched the raw
provider counts exactly, and every earlier message and tool prefix was unchanged.

Sources: [OpenRouter prompt caching](https://openrouter.ai/docs/guides/best-practices/prompt-caching)
and [usage accounting](https://openrouter.ai/docs/cookbook/administration/usage-accounting).

The deployment's OpenRouter key offers no models by default. Until December
2026 it offered one free model, `openrouter/nvidia/nemotron-3-ultra-550b-a55b:free`
(Nemotron 3 Ultra), which Opengeni no longer includes and did not replace.

- **A deployment with only `OPENGENI_OPENROUTER_API_KEY`** still starts, and the
  API and workers log that the key offers no models. Add a provider, for example
  `OPENGENI_OPENAI_API_KEY`, or list your own OpenRouter models (example below).
- **A chat or scheduled task that names the removed model** is refused and asks
  for another model. It is never switched silently, and the id is never sent to
  OpenAI or Azure.
- **`OPENGENI_OPENAI_MODEL` set to the removed model** logs a warning at start.
  Set it to a model you offer.
- **A scheduled task that names no model** skips its runs while no provider is
  ready, for example without any key or while the only subscription needs a new
  sign-in. It stays active, its owner is told, and runs start again once a
  provider is ready.
- **Older cost policies, notes, credit promotions and
  `OPENGENI_CREDITS_DEFAULT_MODEL`** that name the model still load.
- **A workspace's own OpenRouter connection** is unchanged.

To offer OpenRouter models with the deployment's key, list them as
`openrouterModels` in `OPENGENI_MANAGED_MODELS_JSON` (`code` mode) or in the
deployment catalog (`database` mode). Production never mirrors `GET /models`,
and the v1 schema accepts `:free` slugs only. Without a cost policy entry a
listed model costs credits, so a free one needs both settings:

```bash
OPENGENI_MANAGED_MODELS_JSON='{
  "openrouterModels": [
    {
      "upstreamModelId": "vendor/model:free",
      "label": "My model",
      "shortLabel": "My model",
      "aliases": [],
      "capabilities": {
        "reasoning": { "upstream": "unknown", "runnable": false, "efforts": [], "defaultEffort": null, "required": false },
        "functionCalling": { "upstream": "supported", "runnable": true },
        "structuredOutput": { "upstream": "unknown", "runnable": false },
        "hostedTools": {
          "webSearch": { "upstream": "unknown", "runnable": false },
          "xSearch": { "upstream": "unknown", "runnable": false },
          "codeExecution": { "upstream": "unknown", "runnable": false },
          "imageGeneration": { "upstream": "unknown", "runnable": false }
        },
        "inputModalities": ["text"],
        "inputFileMediaTypes": [],
        "outputModalities": ["text"],
        "transports": {
          "sse": { "upstream": "supported", "runnable": true },
          "responsesWebSocket": { "upstream": "unknown", "runnable": false },
          "realtimeAudio": { "upstream": "unsupported", "runnable": false }
        },
        "latencyModes": [{ "id": "standard", "upstream": "unknown", "runnable": true }]
      },
      "contextWindowTokens": 131072,
      "effectiveContextWindowTokens": 117964,
      "autoCompactTokenLimit": 100000
    }
  ]
}'
OPENGENI_MODEL_COST_POLICY_JSON='{"openrouter/vendor/model:free":"free"}'
OPENGENI_OPENAI_MODEL=openrouter/vendor/model:free
```

Replace `vendor/model:free`, the labels and the token limits with those of a
model on OpenRouter, and mark a capability `runnable` only if that model
supports it.

The provider settles through the deployment's OpenRouter account and appears in
the Opengeni picker group, while `OPENGENI_MODEL_COST_POLICY_JSON`
independently decides whether the workspace sees `free` or `credits`. With
`credits`, managed billing also requires a separate
`OPENGENI_MODEL_PRICING_JSON` entry.

The generic dispatch path can carry future reviewed deployment OpenRouter chat
models, but paid deployment-managed OpenRouter membership is intentionally not
admitted by the v1 deployment-catalog contract. For example, GLM 5.3 Flash was
metadata-probed on August 27, 2026 but is not shipped on the deployment rail;
adding it there requires an explicit schema/catalog review, current tool probe,
capability definition, cost policy, and pricing decision.

A workspace admin can separately connect **OpenRouter** in workspace Settings.
That key is stored in the encrypted workspace connection table and resolved
only for that workspace's turn. The peer provider ID is `workspace-openrouter`,
and its products use `workspace-openrouter/<upstream>`. Curated OpenRouter
membership is available through this workspace rail even when the deployment
has no `OPENGENI_OPENROUTER_API_KEY`; selectability still requires the workspace
connection and policy. These turns have `upstreamPayer: workspace` and
`metering: external`, so Opengeni neither debits credits nor treats them as the
deployment's free/credits rail. Billing settles directly through the
workspace's OpenRouter account.

Workspace admins, and anyone who can start chats in a shared workspace
(`sessions:create`, signed in as themselves), may add or remove exact OpenRouter
slugs in the same card; the key stays with admins. The API does not call
OpenRouter `GET /models` or infer capabilities dynamically. Custom IDs receive
the reviewed conservative text/function-calling Chat envelope, and whoever adds
one is asserting that the upstream slug supports that behavior. Opengeni does not claim
a reasoning vocabulary or context-window size for these unreviewed slugs.
Duplicate and curated collisions are scoped to the OpenRouter workspace
provider, not to Vercel AI Gateway or deployment-managed `openrouter/*`.

## Opper rails

[Opper](https://opper.ai) is an EU-hosted AI gateway: one OpenAI-compatible
Chat Completions API (`https://api.opper.ai/v3/compat`, Bearer key) in front of
700+ models from 50+ providers. A bare upstream id such as `gemini-3.8-flash`
is a pool (Opper picks the serving provider per request); a `provider/model` id
such as `aws/claude-sonnet-4-6-eu` pins one provider route and region. Opper
has the same three rails as OpenRouter and Vercel AI Gateway, each with its own
provider id, credential, and payer.

| Rail         | Enable                                                | Provider id          | Product ids                        | Payer / metering                |
| ------------ | ----------------------------------------------------- | -------------------- | ---------------------------------- | ------------------------------- |
| Deployment   | `OPENGENI_OPPER_API_KEY`                              | `opper`              | `opper/<upstream>`                 | deployment / Opengeni credits   |
| Workspace    | workspace admin connects an Opper key in Settings     | `workspace-opper`    | `workspace-opper/<upstream>`       | workspace / external            |
| Organization | organization owner/admin connects Opper in Org settings | `organization-opper` | `organization-opper/<upstream>`  | organization / external         |

All three use the generic OpenAI-compatible Chat dispatcher with no OpenAI SDK
retries (an Opper request can incur upstream work before a retryable failure
reaches Opengeni, and Opper has no idempotency key tied to the durable call).
A request whose `model` is not in the provider's resolved catalog fails before
network I/O. Membership is curated and production never mirrors
`GET /v3/models`.

### Reviewed starter route

Reviewed 2026-10-05 against Opper's catalogue
(`GET https://api.opper.ai/v3/compat/models`; each entry's `opper.reasoning`
lists supported efforts and `opper.capabilities` its inputs) and probed live end
to end. The starter pins an EU-resident route so Opper never pools it onto a
non-EU provider. Its label doesn't say EU: EU status comes from the route's
residency record (see [eu-only-inference.md](eu-only-inference.md)), never from
a name.

| Product              | Upstream route (Opper id) | Served by / inference                           | Context / max output | Opper list price (per 1M): input / cached input / cache write / output | Opengeni debit |
| -------------------- | ------------------------- | ----------------------------------------------- | -------------------- | ---------------------------------------------------------------------- | -------------- |
| Claude Opus 5.5      | `aws/claude-opus-5-5`     | AWS Bedrock `eu-north-1`, Sweden (no provider logging) | 1,000,000 / 128,000  | $4.40 / $0.22 / $5.50 / $22.00                                         | reported cost +5% |

Product ids are `opper/aws/claude-opus-5-5` and `workspace-opper/aws/claude-opus-5-5`.
Effective context is the raw window minus Opper's max output (872,000);
automatic compaction starts at 300,000, the same default as native Claude Opus 5.5. Capabilities:

- **Reasoning** is runnable with `low`/`medium`/`high`/`xhigh`/`max` (the route's
  `opper.reasoning.supported`), default `medium` like the native Claude Opus 5.5
  profile. Opengeni's effort levels map 1:1 to Opper's `reasoning_effort`.
  Thinking is hidden: Opper returns no reasoning text or signature for this
  route, so there is no reasoning item to replay, and thinking tokens are billed
  inside `completion_tokens` and the reported cost.
- **Output cap.** Opper caps output at 4,096 tokens when a request names no
  limit, and hidden thinking at `high`/`max` can consume all of it (live:
  `finish_reason: length`, empty answer). Every Opper Chat request without its
  own `max_tokens` therefore gets the route's configured `maxOutputTokens`
  (128,000 here). Opper rejects (400), never clamps, a value above a route's
  real limit, so `maxOutputTokens` must match Opper's `max_output_tokens`.
- **Image input** is on (user attachments and tool-result images). The route
  also accepts PDF `file` parts, so `inputFileMediaTypes` declares
  `application/pdf`; Opengeni currently routes documents to the sandbox rather
  than as typed model input on every provider.
- **Structured output** stays `unknown`: this route does not list
  `structured_output`.

Price: managed turns debit Opper's exact per-response cost
(`usage.opper.cost.total`) plus the configured margin. The reviewed list price
above is the fallback when cost metadata is absent. Live 2026-10-05 costs equal
the list rates exactly (706 input + 75 output tokens = $0.0047564, debited
4,995 micros). The reviewed price table also keeps the earlier
`vertexai/gemini-3.8-flash-eu` ($0.825 / $0.0825 / — / $4.125) and
`aws/claude-sonnet-4-6-eu` ($3.30 / $0.33 / $4.125 / $16.50) list prices, so a
host may re-add those routes without a pricing entry. Note that the Bedrock
Sonnet 4.6 EU route lists `opper.reasoning: null` and does not think.

### Deployment rail

Set `OPENGENI_OPPER_API_KEY` (create it at
[platform.opper.ai](https://platform.opper.ai)) in the runtime Secret, never in
catalog JSON. The deployment owns the Opper account; these turns are
`upstreamPayer: deployment`, `metering: opengeni_credits`, and default to
`credits` cost (`OPENGENI_MODEL_COST_POLICY_JSON` may still mark an exact
product `free`). No `OPENGENI_MODEL_PRICING_JSON` entry is needed for a route in
the reviewed price table.

The deployment Opper list is configuration, like the other managed lists:

- **Code mode** (default): `OPENGENI_MANAGED_MODELS_JSON` with an `opperModels`
  array replaces the code starter list without a code deploy (see
  [Code-mode managed model lists](#code-mode-managed-model-lists)). Unset keeps
  the reviewed starter (Claude Opus 5.5 EU).
- **Database mode**: the singleton's `opperModels` array replaces the list
  (omission keeps the code starter; `[]` removes it), and
  `OPENGENI_MANAGED_MODELS_JSON` is ignored.

Both use the same strict entry shape: `upstreamModelId`, `label`, optional
`shortLabel`/`logoUrl`/`aliases`, the complete V1 `capabilities` (including
`reasoning.efforts`/`defaultEffort` and image/file inputs), token limits
(`contextWindowTokens`, `effectiveContextWindowTokens`, `autoCompactTokenLimit`,
`toolOutputTruncationTokens`), and `maxOutputTokens` (Opper's
`max_output_tokens`). `pricing` is rejected. A route outside the reviewed price
table needs an explicit `OPENGENI_MODEL_PRICING_JSON` entry for its exact
product id (`opper/<upstream>`, with `marginBps: 500`) before a credits-billed
managed catalog validates. That price is the fallback; billing still uses
Opper's reported cost plus the configured margin. Adding a paid route still needs review: a live
tool/reasoning probe, the capability definition, cost policy, and price.

### Workspace rail

A workspace admin connects **Opper** in workspace Settings → Models. The key is
stored in the encrypted workspace connection table (`providerDomain:
api.opper.ai`, `credentialRole: opper`), returned as metadata only, and
resolved only in the worker for that workspace's turn. Readiness is the active
connection; revocation fails the rail closed with an actionable error. Opper
issues separate management keys (`op-mak-…`) that its inference routes refuse
with 403 ("management API keys cannot be used on inference routes"); the
workspace connection, organization connection, and `OPENGENI_OPPER_API_KEY` boot
validation all reject them with an explanation instead of storing a key that
can never run a turn. Curated
Opper membership is available through this rail even without
`OPENGENI_OPPER_API_KEY`; turns are `upstreamPayer: workspace`,
`metering: external`, and spend no Opengeni credits.

Workspace admins and members who can start chats there may add exact Opper ids in the same card (`/v1/workspaces/:id/opper-custom-models`,
SDK `listWorkspaceOpperCustomModels` / `createWorkspaceOpperCustomModel` /
`deleteWorkspaceOpperCustomModel`). An id may be a pool name or a pinned
`provider/model` route. Curated collisions are scoped to the Opper provider.
Removal is a retirement with the same retained-definition and admission fences
as Gateway and OpenRouter custom slugs.

**Custom-id capabilities** (workspace and organization rails) are derived
deterministically and offline. The API and worker must derive the same frozen
model definition, so Opengeni never calls Opper `GET /models` at runtime:

- An id that names a route in the configured deployment Opper list inherits
  that reviewed definition (capabilities and limits). This gives an organization
  rail, which has no curated list, Opus 5.5 EU with full reasoning and vision.
- Any other id gets runnable reasoning with `low`/`medium`/`high` (default
  `medium`). Live probes showed Opper accepts every `reasoning_effort` value on
  every route, ignoring values a route does not support (`xhigh`/`max`/`none`
  on `gpt-5-mini`, `max` on the non-reasoning Bedrock Sonnet 4.6 EU route).
- Image input is on for ids in the Claude and Gemini families: every one of
  Opper's 70 Claude and 98 Gemini routes lists `vision`. Other families stay
  text-only, because Opper silently drops images for text-only routes. Typed
  file input stays off.
- Claude-family ids send `max_tokens: 64000`, the smallest `max_output_tokens`
  across Opper's Claude routes. Other ids keep Opper's default output cap. To
  give one a larger cap, add it to the deployment Opper list with its exact
  `maxOutputTokens`.

### Organization rail

Organization owners/admins connect Opper once (`OrganizationModelProviderKind`
`opper`) and curate exact ids. `organization-opper/<upstream>` products inherit
into current and future workspaces, Personal workspaces included, and
per-connection access policies (`/model-connections/opper/...`) narrow
models and workspaces exactly as for OpenRouter.

### Runtime quirks

- **Claude targets.** Opper exposes Claude through Anthropic, Bedrock, Vertex,
  and Azure. For any Opper Chat target whose id names Claude (pool, pinned route,
  or `eu.anthropic.claude-…` alias), the request adapter leaves unsigned
  historical reasoning out of the request, exactly like OpenRouter
  `anthropic/…` targets. Signed text and encrypted details are preserved and
  stored history is unchanged.
- **Gemini targets.** The request-local `$ref` → `_$ref` tool-output projection
  keys on any upstream id containing `gemini`, so `vertexai/gemini-3.8-flash-eu`
  and Opper Gemini pools are covered.
- **Reasoning.** Sent as the Chat adapter's standard `reasoning_effort` (the
  session effort, clamped to the model's declared vocabulary). Opper returns no
  reasoning text for Bedrock Claude, so multi-request tool loops replay only
  assistant text and tool calls. Live probes confirm this works with thinking on
  across tool calls and turns.
- **Output cap.** Requests without `max_tokens` get the route's configured
  `maxOutputTokens` (see above). Title (512) and compaction (20,000) requests
  keep their own explicit caps.
- **Stream progress bound.** While a route thinks with hidden reasoning, Opper
  sends only an SSE comment keepalive every 20 seconds (live: `high` took 2
  minutes, 10,809 tokens, with no delta before the answer). A `max`-effort
  request exceeded the deployment's 10-minute keepalive-only progress bound
  and was aborted. Opper providers therefore set `streamProgressTimeoutMs` to 60
  minutes (`OPPER_STREAM_PROGRESS_TIMEOUT_MS`), enough for a full 128,000-token
  hidden response. The 5-minute byte-silence bound still detects a dead
  connection.

### Live probe notes

Probed 2026-10-05 against `https://api.opper.ai/v3/compat/chat/completions`
with a runtime key: raw HTTP, plus end to end through Opengeni's runtime
(`MultiProviderModelProvider` -> `OpenGeniChatCompletionsModel` -> owned Opper
client and request policy, streamed Agents SDK run).

`aws/claude-opus-5-5`:

| Probe | Result |
| ----- | ------ |
| Hard math prompt, `reasoning_effort` unset / `low` / `medium` (max_tokens 32,000) | 6,028 / 1,743 / 7,165 completion tokens: effort is honoured; thinking is hidden (no reasoning text or `reasoning_tokens` detail) |
| Same prompt at `max` with no `max_tokens` | `finish_reason: length` at 4,096 tokens with an empty answer (Opper's default cap), hence the configured output cap |
| Runtime streamed run at `high`: 4 sequential tool calls across 5 model requests (two `get_weather`, a `get_population` whose output contains a raw `$ref`, and a tool returning a PNG) | correct calls and final answer; the tool image reached the model (it read the badge text); every request carried `reasoning_effort: high` and `max_tokens: 128000` |
| Follow-up turn replaying that full history plus a new tool call | completes; no thinking-signature error |
| Runtime streamed run with a user image attachment | correct description of the image text and shape |
| PDF `file` part (raw) | read the code word from the PDF |
| Per-call reported cost | `usage.opper.cost.total` on every streamed final chunk; equals list price; debit = cost +5% |
| Session title (`low`, max 512) and compaction (max 20,000) | title produced; compaction checkpoint produced (`finish_reason: stop`) |
| Unsupported effort values (`none`, `minimal`) | accepted (200) |
| Raw stream at `high`, hard prompt | first byte 1.2 s, then only `:` keepalive comments every 20 s until the answer at 120 s |
| Runtime run at `max`, hard prompt, before the Opper progress bound | aborted by the 600 s keepalive-only progress timeout (fixed by the 60-minute Opper bound) |

The Gemini `$ref` tool-output projection still applies to Opper Gemini ids
(`vertexai/gemini-3.8-flash-eu` returned 400 on a raw `$ref` and 200 after
projection). A management key returns 403, and an unknown key 401, on every
inference route.

## `list_models` agent tool

`list_models` is an always-visible, read-only local function with strict empty
arguments. It loads the current workspace catalog at execution time and uses
the same membership, connection-readiness, workspace-policy, and provider-health
decision as the human picker. Its result is one text string in catalog order:

```text
Current: gpt-6.3-astra
- gpt-6-luna | GPT-6 Luna | free | Good for bounded tool-driven work.
- gpt-6-sol | GPT-6 Sol | credits
```

Each selectable line is `id | label | cost` with an optional final note. It
never returns keys, URLs, upstream IDs, prices, capabilities, definition
versions, or JSON. It does not switch the current session model; an agent uses
an ID with `session_create`, while humans use the model picker.

### Secret-safe definition versions

`definitionVersion` is a deterministic SHA-256 digest of executable model and
provider metadata. It changes when routing, wire API, wire profile, execution limits,
capabilities, pricing, credential class, billing attribution, base URL, or an
explicitly public request-metadata value changes.

The automatic-compaction trigger (`autoCompactTokenLimit`) is the one execution
limit outside the digest. It is a context-management default that workspace and
organization compaction preferences already replace on every attempt, so
changing a model's default compaction threshold leaves accepted turns runnable.
A turn accepted before the trigger left the digest still verifies, as long as
the trigger and every other executable field are unchanged.

It does not include aliases, display labels, health, entitlement state, concrete
credential IDs, keys, tokens, or secret header/query values. Rotating a secret
within the same credential class therefore does not invalidate an accepted
turn. Changing executable provider identity does.

Accepted policies also tolerate strictly additive latency-mode and input-modality
declarations. Verification reconstructs an exact historical subset digest, keeping
the frozen runnable mode and every retained mode declaration unchanged. It never
rewrites the accepted policy or request tier. Removed modes/modalities, changed
mode support or billing multipliers, and all other executable-definition drift
remain fail-closed; this path does not compose with historical digest migrations.

Enabling hosted web search on an existing model is tolerated the same way, as a
separate exception: an accepted policy whose digest reproduces the current
definition with `capabilities.hostedTools.webSearch` set back to exactly
`{ upstream: "unknown", runnable: false }` still verifies. That turn keeps its
frozen tool set on every recovery attempt (no `web_search` is added mid-turn,
so the tool prefix and the accepted definition stay exact); the next accepted
logical turn resolves the newly enabled tool. Turning web search off, starting
from any other web-search declaration, or combining the enablement with any
other drift (including the latency/input-modality subsets) still fails closed.

Credential identity is also not a conversation-history compatibility boundary.
Changing the selected Codex or SuperGrok subscription does not rewrite canonical history
or a call waiting for approval. Responses providers receive canonical structured
items directly. Image-capable Chat Completions models receive attached images
and `view_image` results. Tool images are delivered in a labelled image envelope
after their paired tool results because Chat tool messages accept text only.
Assistant content omits response-only metadata on the Chat wire; canonical
history and provider cache extensions stay unchanged. Claude adaptive thinking
explicitly requests visible summaries.

The shared Chat adapter retains both `reasoning` and `reasoning_content` replies
as canonical reasoning items and forwards streamed text to the existing thinking
timeline. Request-local projection restores the original field at assistant-message
scope, alongside its answer and tool calls. Older replies with reasoning nested
inside text metadata are recovered at that boundary; output-only `tools` metadata
is omitted. Structured `reasoning_details` retain their full ordered sequence,
including signatures/encrypted blocks, through streaming, persistence and Chat
tool continuation. Only text/summary details enter the thinking timeline;
consecutive streamed text/summary fragments are assembled into logical blocks,
while opaque blocks remain separate. Explicit empty detail arrays are preserved.
Parallel plaintext aliases do not emit a duplicate delta. This behavior is
shared by configured providers and Chat BYOK routes. See the
[structured reasoning contract](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens).
When switching to Responses or native Claude, plaintext Chat reasoning is left
out of the request; it is never sent as text or as an empty foreign reasoning
artifact. Responses also omits Chat reply-message metadata from text/refusal
blocks and nested Chat function envelopes from tool calls. Both adapters apply
this projection at their request boundary, including SDK-driven continuations.
Canonical history stays unchanged, so switching back
to Chat restores its original reasoning field. Native encrypted Responses and
signed Claude reasoning retain their exact artifacts on their own API. When
switching API families, these reasoning items, their readable summaries and
opaque-only items are left out of the request, never sent as text. Signatures
and ciphertext never enter another API's request. Chat also applies the shared
projection at its adapter boundary, covering SDK-driven continuations.
Reasoning that older replies kept only in nested Chat metadata is left out
too.

Chat Completions receives one request-local transcript view for
canonical record types that its SDK converter cannot represent; that view is
never persisted. Historical `tool_search` calls/outputs remain inert completed
facts. A historical fact (or any other assistant message) never separates a
function call from its result: one that falls before every call of its step
has a result moves to just after the step's last result, keeping its order,
because Chat Completions requires each tool result to follow the assistant
message that made the call. System notices, hoisted tool disclosures and
search records there move the same way; only a person's message ends a step
early. Native Claude keeps such text inside its reply and moves an item only
from between two results of one step, to just before the step's first result
(`withItemsAfterOpenCalls`). A session frozen to `remote_v2` compaction admits
only Codex models; portable sessions may use any supported route whose request
adapter can express their canonical history. Responses output items may carry `status`
(`completed` / `in_progress` / `incomplete`); that field is not conversation
meaning for function/message annotations — pairing is `call_id` — and Codex's input schema rejects it
(`400 Unknown parameter: 'input[N].status'`). New `session_history_items` rows
omit it at persist (`canonicalizePersistedHistoryItem`). The Codex request
normalizer still strips leftover item `id` and `status` on the wire for
already-stored SuperGrok rows and mid-turn SDK items — ordinary inference and
portable compaction share that seam — and never rewrites stored rows.
Hosted web/file search, code interpreter and image-generation calls are an
exception: their Responses replay schema requires `status`. Both persistence
and wire normalization preserve the original value, including failed or
in-progress outcomes; neither synthesizes completion. SDK `hosted_tool_call`
records retain their status and provider data as well. This preservation does
not reconstruct status already lost from historical rows or alter the SDK's
legacy missing-status conversion behavior.

SuperGrok models use the `supergrok/` product namespace and the curated
`supergrok-subscription` provider. The catalog advertises image input, which is
the worker gate for user image attachments, `view_image`, and `computer_*`
screenshot tools. The xAI API-key rail remains separate. See
[`supergrok-subscription.md`](supergrok-subscription.md) for account authority,
allocator, lease, and durable capacity-wait semantics.

## Canonicalization and compatibility

`canonicalizeConfiguredModelId` accepts a canonical ID or an explicit alias.
New session, Send, Steer, scheduled-task, child-session, and workspace-policy
admission store canonical product IDs. Alias strings are retained only as
secret-safe requested-input evidence for an explicit per-turn switch.

An agent-spawned child that omits `model`, `reasoningEffort`, or `latencyMode`
inherits those fields from the exact worker-signed calling turn. Explicit child
values still win. The fallback for legacy session-bound grants is the parent
session, never the deployment default; consequently a Codex-subscription
manager cannot silently spawn an Opengeni-credit worker merely by omitting
`model`.

Configuration fails loud when:

- two providers declare the same canonical product ID;
- an alias collides with a canonical ID or another alias;
- a model repeats an alias;
- a registry provider collides with the built-in provider ID; or
- provider JSON, URL, credential, capability, or pricing validation fails.

Unknown model inputs do not use alias fallback and must not silently route to a
different provider. `allowedModels` and the legacy `ClientModel` fields remain
in the public client contract. The normalized fields are additive and optional
at the protocol boundary so older clients and older payloads remain parseable.

## Capabilities: support is not runnability

Every capability records both upstream evidence and current Opengeni adapter
runnability:

```ts
type CapabilityStateV1 = {
  upstream: "supported" | "unsupported" | "unknown";
  runnable: boolean;
};
```

The catalog describes:

- reasoning efforts, default, and whether reasoning is required;
- function calling and structured output;
- hosted web search, X search, code execution, and image generation;
- input and output modalities;
- SSE, Responses WebSocket, and realtime-audio transports; and
- standard, priority, fast, and ultrafast latency modes.

GPT-6 Astra, Sol, and Luna (including their Codex subscription variants)
advertise runnable **Fast** mode. Fast requests set the provider service tier,
use a 2× billing multiplier, and fail the turn if the provider response omits
or downgrades that tier; Opengeni never silently falls back to Standard. The
public OpenAI API charges higher rates for the entire request above 272,000
input tokens on GPT-6, GPT-6.2 and GPT-6.3 Astra. Those built-in direct Astra
models default to the Codex budget: 272,000 raw, 258,400 effective input and
automatic compaction at 244,800 tokens. Smaller operator windows and earlier
compaction settings are respected. To use an extended window, declare the
model through a registry provider with its own limits. This does not change
Sol, Luna, Azure, custom endpoints or Codex subscriptions. A configured
GPT-5.6 id still pins the Codex catalog.

GPT-6 Astra, GPT-6.1 Sol, GPT-6.2 Astra and GPT-6.2 Sol also advertise
**Ultrafast** (service tier `ultrafast`) where OpenAI serves it. Its billing
multiplier is 6×, except GPT-6.2's launch rate of 3× through 2027-02-28
(OpenAI moves it to 6× on 2027-03-01, so a release before then must too). It is
offered by the built-in provider only on the direct OpenAI API
(`api.openai.com`, never Azure OpenAI or another base URL), and on Codex
subscription models only when a connected account's live model list advertises
the tier for that model.

[GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra)
supports Fast but not Ultrafast. On the public API it has a 1,050,000-token
context window, up to 922,000 input and 128,000 output tokens; the built-in
provider defaults it to 272,000 as above. Opengeni offers
fixed reasoning (`low`, `medium`, `high`, `xhigh`, `max`), text and image input,
and text output. Persistent mode and native audio/video input are not wired.
The [Codex catalog](https://developers.openai.com/codex/models) uses the same
upstream slug with a 272,000-token default context window. Opengeni keeps that
default for the subscription fallback; a connected account must actually offer
the model. Both built-in routes declare 6.3 Astra as a successor to 6.2 Astra
for policies that opt in to newer models; an exact saved choice is unchanged.
Database-managed Codex catalogs still declare their own models and `supersedes`
edges.

Upstream documentation alone never makes a capability runnable. For example,
provider support for X search or Responses WebSocket remains `runnable: false`
until Opengeni has the request, recovery, and billing contracts to use it
safely. Capability metadata also never authorizes an Opengeni tool; tool
discovery and authorization remain independent.

Hosted image generation is runnable only for reviewed direct OpenAI Responses
models. Connected Codex and workspace Gateway routes instead expose the same
provider-neutral client tool through separate paid-operation adapters. See
[`image-generation.md`](image-generation.md).

### Native web search is a runtime capability

Provider-native `web_search` is not an MCP catalog entry and is not governed by
the session's MCP allow-list. Opengeni attaches native search whenever the
resolved provider declares hosted web search runnable, regardless of whether
the session uses workspace defaults or an explicit/inherited MCP policy.
Changing a session's connected or Opengeni tools therefore cannot silently
disable web search.

Registry models may set `hostedWebSearchContextSize` to `low`, `medium`, or
`high` for Responses routes that support `search_context_size` and have hosted
web search enabled. Configuration rejects the setting for other APIs or a
disabled hosted-search capability, rather than changing a route's execution
digest for an option that its adapter cannot use. The worker
passes this static route setting to the hosted search tool. Omission preserves
the SDK's current `medium` default byte-for-byte; it does not add a new field
to the executable definition. The option neither enables search nor changes
reasoning effort, tool choice, evidence includes, or answer-length policy.
There is no session override or automatic lookup-turn classifier. Other
provider adapters are not claimed to support this Responses-specific budget.

An explicit size participates in the model definition digest. Finish accepted
turns before changing the route: a turn accepted with another size fails the
existing definition-mismatch check rather than silently changing its tools
on a later request. Changing the size can invalidate the provider's tool-prefix
cache for new turns. A smaller context can omit useful evidence or cause extra
searches; compare latency, token usage and answer quality before enabling it.

Claude models use Anthropic's server-side search through the same hosted
capability (see [web search](web-search.md#claudes-server-side-search)).
Models without hosted search (Gemini, DeepSeek, GLM and other registry models)
can instead receive Opengeni's provider-agnostic `web_search`
and `web_fetch` function tools when the deployment configures a search
provider. Hosted search stays the default wherever it exists. See
[web search](web-search.md).

`tool_search` is a different capability: it searches bounded lazy tool
schemas (deferred MCP plus every non-MCP function tool outside the
always-visible base set) so the model can discover them without preloading
every schema. It does not search the public web and must not be presented as a
fallback for native `web_search`.

Native progressive-disclosure routes (`codex_native`, `openai_native`) retain
hosted client `tool_search`, `tool_list`, native search output definitions and
direct function calls. `generic_dispatch` retains ordinary search/list/invoke
controls. Ranked discovery loads the strongest match per explicit query clause;
generic receipts also return compact alternatives. Native search outputs cannot
carry compact suggestions, so a search that neither names a tool nor matches one
clearly is followed by a developer note listing its unloaded close candidates
and any unresolved exact names. Exact ties,
operation-only queries and no matches disclose no schemas. Exact
`names` loads complete schemas. An optional decision model handles ambiguous
searches from a wider candidate set; strong lexical matches skip inference.
Rank is not calibrated certainty: the agent should check a loaded match and can
load an alternative by name. In generic receipts, with `schemasLoaded:true`, only the receipt's
`tools` have loaded schemas; its `suggestions` remain compact.
The original SDK tool objects remain in the execution registry; remembered names
bind through `resolveMissingFunctionTool`, with approvals unchanged.

Selection is frozen on the search call. Native outputs retain the SDK's normal
`tool_search_output` definitions; generic definitions are appended after their
ordinary result. Native history is not migrated to text declarations or a
different tool block. An execution-only native registration on generic routes
can finish interrupted historical native calls after a provider change.
Historical results are never rerun. Interaction-family disclosures keep their
existing route-specific projection: the verified Codex route accepts
`additional_tools`; other Responses routes use text plus native exact-name loading.
No new live-provider compatibility claim is made.

**Tool names in history.** Providers validate tool names in the request's
tools and in every history item that carries definitions (`tool_search_output`,
`additional_tools`) or names a tool (a Responses `function_call`, a Chat tool
call, a Claude `tool_use`); one invalid name fails the whole request. The one
format every provider and gateway accepts is `^[a-zA-Z0-9_-]{1,64}$`, and
top-level names already use it, but a model can call a tool by its published
`server.tool` form (connector tool wire names are described in
[MCP surfaces](mcp-surfaces.md#tool-names-the-name-to-call-and-the-name-to-ask-by)).
The lazy tool transport names such a call once, when the
model's output item is received and before it is stored
(`providerValidCallName` in `provider-tool-names.ts`): the authorized tool
it names exactly (dotted `server.tool` for `server__tool`), deferred tools
included, else a stable alias with a digest of the whole name, so
distinct names never collide. A published name alone does not name a server
or account, so it is never mapped to a tool. The call is stored and replayed with that name,
and history is never rewritten later, so every later request repeats the
earlier items byte for byte. Chat Completions routes keep their own treatment
of any other invalid name: such a call replays as a historical fact rather
than as a native call to a tool the request never declares. Names stored
invalid by earlier releases (secret masking once rewrote a value inside a tool
name, and dotted calls were stored as written) are fixed once with
`bun run db:repair-invalid-tool-names`, a dry-run count by default and
`--apply` to write.

Provider 400 invalid-request answers are counted, for monitoring only, as
`opengeni_model_invalid_requests_total{provider,path,code}` with the request
path the provider names and every index collapsed (`input[].tools[].name`).
A new path is a new class of malformed request; the Runtime Failures
dashboard shows it. Nothing is blocked or retried because of it. A Claude 400
refusing an account with no credits left (or at its own API usage limit) is
the provider account, not a malformed request, and is not counted there.

Static prompt/control-schema changes at upgrade invalidate the old cached prefix
once for existing sessions; this is not a zero-cache-miss deployment. After that
upgrade, catalogs/results never rewrite earlier items or grow the tool block.

The optional [shared decision-model category](decision-models.md) serves both
tool discovery and code search. `OPENGENI_DECISION_MODEL_PROVIDER/ID/API_KEY`
select explicit deployment-owned Jev, OpenAI Decisions or OpenRouter Decisions
inference, not an ordinary chat model. Embedders pass a `DecisionModel` as
`BuildAgentOptions.toolSearchDecisionModel`. No new timeout, concurrency quota
or request cap is added. `tool_discovery.*` records received tokens and reported
or estimated provider cost, with unknown usage left unknown. These are telemetry,
not customer-credit debits; discovery never invokes model-usage settlement.
It never silently borrows a customer key/subscription. Unset, failed or invalid model selection uses the same
best-match-first lexical path. If no match can be loaded, browse with `tool_list`
and load exact names (`schemasLoaded:false` in generic receipts).
Cancellation propagates rather than being mistaken for an outage.

Classification is origin, not transport. The same first-request set is eager on
every path: the closed non-MCP allowlist (`exec_command`, `write_stdin`,
`apply_patch`, `view_image`, `skill_read`, `request_human_input`, `list_models`,
and `code_search` / provider `web_search` / `web_fetch` when enabled), MCP
tools whose session `ToolRef.eager` is true, and the authorized first-party
harness control tools (goal lifecycle `opengeni__goal_set`, `goal_update`,
`goal_complete`, `goal_pause`, `goal_resume`; `opengeni__command_read`,
`opengeni__command_wait`; `opengeni__wait_for_input`). Those exact names are
matched on the first-party server id only; a same-named tool on another server
stays deferred. Every other function tool (deferred MCP, Browser/Computer,
`generate_image`, `generate_video`, `get_video_generation_capabilities`, and
later first-party additions) is searchable on Codex, OpenAI, and generic dispatch alike. Native hosted image
generation stays a `hosted_tool` and is not in this function-tool hide set.
`ToolRef.eager` remains a per-session MCP choice and is untouched; the harness
exception does not make the rest of the `opengeni` server eager.

The sandbox's hosted-vs-function structured-tool setting does not select any of
these modes. `OPENGENI_CODEX_TOOL_SEARCH_ENABLED` controls only Codex native
disclosure. `OPENGENI_LAZY_TOOL_SEARCH_ENABLED` independently controls the
OpenAI/Azure native and generic paths; both settings default to enabled.

The execution registry and model-visible tools are deliberately separate.
Search never grants authority: every invocation resolves against the current
turn's already-authorized tool snapshot. Generic dispatch and native transports
accept a remembered authorized name after portable compaction without requiring
a fragile disclosure ledger; a removed, revoked, or malformed target returns a
typed model-visible error (`tool_unavailable` on generic `tool_invoke`, the
SDK not-found message on native) instead of killing the turn. The compacted
textual summary is never trusted as an exact schema store. Historical
generic-dispatch calls are restored independently of the current transport, so
switching providers cannot expose Opengeni's internal execution rewrite.

Prompt-cache stability is a primary invariant. Generic control schemas,
descriptions, and ordering are constant, so adding, removing, or changing a
deferred MCP tool does not change the request's top-level tool block. The live
DeepSeek V4 Flash 0731 probe on 2026-08-07 reused 7,680 cached input tokens on
both post-search requests while completing search → invoke → final output.
Compact receipts and detached full-schema snapshots bypass ordinary output
truncation during replay; the existing definition/disclosure byte budgets still
apply. Catalog changes never rewrite earlier receipts or declarations. The
group directory is an explicit `tool_list({view:"groups"})` result, never a
catalog-dependent prefix inserted before earlier conversation items.

The native tool uses the Agents SDK's bounded `medium` search-context setting
and preserves provider URL-citation annotations in structured conversation
history. It does not need a sandbox. If the resolved provider does not support
hosted search, or the provider search call fails, Opengeni does not switch
providers, invoke an MCP connector, or run `curl` in a sandbox as a silent
fallback.

Existing explicit sessions are never widened automatically. An authorized
client can explicitly adopt the current workspace defaults through the
version-fenced session tool-policy endpoint; the change is audited and applies
from the next attempt:

```ts
const session = await client.getSession(workspaceId, sessionId);
await client.updateSessionToolPolicy(workspaceId, sessionId, {
  mode: "workspace_default",
  expectedVersion: session.toolPolicyVersion ?? 1,
});
```

A child may make this transition only while its immediate parent still tracks
workspace defaults. Use the original `{ tools, expectedVersion }` request when
the intent is an explicit fixed allow-list instead.

## Static catalog and workspace availability

`GET /v1/config/client` remains public bootstrap configuration. Signed-out
responses expose stably admissible deployment models, never disconnected
subscription models. Bearer or actor-epoch authenticated responses resolve the
caller's default workspace; `?workspaceId=<id>` selects an exact authorized workspace (required
for organization keys without a default). The SDK accepts this selector through
`getClientConfig({ workspaceId })`, and the embedded session proxy pins its host
workspace. A managed-browser cookie alone remains unscoped deployment bootstrap
so account/session-set reconciliation can load before scoped reads; it never
discloses a workspace model catalog.

`models` contains exactly the canonical IDs that
direct fresh session creation accepts through the shared stable admission
predicate. It rejects only absent/retired definitions, unsupported text/SSE,
workspace policy or connection model permissions, inactive/reauth-required
connections, and missing deployment API keys. Unknown, stale or unavailable
provider health (including xAI freshness) and deployment credential-resolver
observations never reject creation. Azure AD/managed identity credentials are
resolved at execution, not assumed absent when no observation exists.

Client config and omitted-model creation use the complete same default
decision, including reasoning effort. When the configured deployment default
is stably blocked, the shared decision falls back to the first admitted model
with that model's default reasoning effort. A transiently unavailable but
stably admitted deployment default is not replaced by this fallback.

Each config model carries an optional `availability` observation for degraded
UI display. Its status/reason/checkedAt and transient `selectable` flag do not
override membership in `models`: a model may remain creatable while
reported unavailable. A caller lacking `sessions:create` receives no models.
`models` is authoritative and may be empty. Normally `allowedModels` has the
same IDs; only when `models` is empty, it retains the one `defaultModel` hint so
older clients with a nonempty-list parser still load. The additive
`legacyModelFallback: { id, availability }` explicitly marks that hint
unavailable and not selectable, with its stable reason. It grants no admission;
creation still rejects it. New clients use `models`, not this legacy fallback,
for choices. Older string-list-only clients may show the unusable hint but
receive the ordinary rejection instead of failing bootstrap parsing.
Billing/usage admission and a provider's live response are separate from model
selection. Changes between listing and creating are re-evaluated at creation.
Within each catalog resolution, `loadWorkspaceModelCatalogInputs` reads public
workspace connection metadata, bounded workspace custom models and organization
provider/model metadata in one short tenant-scoped transaction. It reuses the
canonical in-scope readers, retaining each SELECT's READ COMMITTED snapshot and
the caller's provider sets. No credentials or provider I/O enter this transaction.
Default selection and fresh admission still load their own catalog; results are
never cached between them or across requests. Subscription readiness, live
availability and retained-model lookups keep their separate existing boundaries.
Responses contain no connected-account identity, provider secrets, or execution
topology. Child inheritance and keyed repair keep their accepted-work rules.

Authenticated callers use:

```text
GET /v1/workspaces/:workspaceId/model-catalog
```

The route requires `workspace:read`, returns `cache-control: private, no-store`,
and adds availability to each static definition:

```ts
type ModelCredentialReadinessV1 = {
  status: "ready" | "not_ready" | "error";
  reason:
    | "missing_credential"
    | "needs_reauth"
    | "prerequisites_missing"
    | "resolver_error"
    | "observation_stale"
    | null;
  basis: "configuration" | "connection" | "resolver";
  checkedAt: string | null;
};

type ModelAvailabilityV1 = {
  status: "available" | "unavailable" | "degraded" | "unknown";
  selectable: boolean;
  reason:
    | "missing_credential"
    | "needs_reauth"
    | "credential_not_ready"
    | "not_entitled"
    | "provider_unhealthy"
    | "policy_blocked"
    | "unsupported"
    | null;
  checkedAt: string | null;
};
```

Workspace admins manage the hard allowlist from **Workspace settings → Models →
Allowed models**. The UI supports an unrestricted policy or an exact canonical model-id
allowlist, including future/custom IDs that are not yet present in the catalog.
It uses the existing model-policy routes through the typed SDK methods
`getWorkspaceModelAccessPolicy` and `updateWorkspaceModelAccessPolicy`:

```text
GET    /v1/workspaces/:workspaceId/model-policy
PUT    /v1/workspaces/:workspaceId/model-policy
DELETE /v1/workspaces/:workspaceId/model-policy
```

Organization owners and admins also set an allowlist once for every workspace
(**Organization settings → Models → Defaults for every workspace**, or
`modelPolicy` on `PATCH /v1/organizations/:organizationId/model-defaults`). It
is a ceiling: a workspace without a policy row uses it as is, and a workspace
row only narrows it. A model runs in a workspace only when both lists allow its
provider and both allow the model, so a workspace row that allows every model
allows exactly what the organization allows, and listing a model the
organization doesn't allow never lets it run. The API edges, the omitted-model
default, goal admission, subscription placement and failover, and the worker's
post-resolution gate all apply the combined policy. The GET response reports
the workspace's own lists as saved, `source` (`workspace`, `organization` or
`none`) and the `organization` lists; DELETE removes the workspace's own policy
so it uses the organization's again (`deleteWorkspaceModelAccessPolicy`). The
workspace catalog's `policyAllowed` is the combined verdict per model, and
`organizationAllowed: false` marks a model the organization's list rules out
(omitted when the organization allows every model); the form shows those
models locked. In the form, **Use <organization>'s allowed models** switches
between the two.

Each workspace also has a credit switch, the workspace setting
`allowCreditModels` (default `true`; `PATCH /v1/workspaces/:workspaceId/settings`,
SDK `updateWorkspaceSettings`). Workspace admins flip it from **Workspace
settings → Models → Use Opengeni credits**. `false` blocks every model whose
workspace-facing cost is `credits`, whatever the allowlists say, so credit
models added to the catalog later stay blocked and the allowlists can stay
unrestricted (an exact allowlist would also block subscription models connected
later). It is independent of the allowlist layers: a workspace that follows its
organization's allowlist keeps following it, and saving, deleting or following
an allowlist never changes the switch. The model-policy `GET`, `PUT` and
`DELETE` responses report it as `allowCreditModels`; `PUT` ignores the field if sent.
The switch only applies where the deployment bills credits
(`OPENGENI_BILLING_MODE=stripe` or `OPENGENI_USAGE_LIMITS_MODE=managed`). Elsewhere
nothing spends credits, so it blocks nothing, the policy responses report
`creditBilling: false`, and the Models page hides it. Models the deployment
pays for, such as Amazon Bedrock, keep the cost `credits`.
It is enforced everywhere the allowlists are: the API edges (422, naming
credits), the omitted-model default, goal resume and continuation, and the
worker's post-resolution gate, which classifies the frozen turn with the same
`cost` the claim bills. Credit-funded live voice and voice input honor it where
credits are billed, and managed video generation is unavailable while it is
off. The other credit meters honor it too, so a workspace with credits off is
never debited: paid web search and web fetch are not offered to new turns
(free providers still are, and a call already offered is refused with a
message naming the switch), knowledge search falls back to keyword
results with `fallbackReason: "credits_disabled"` (`mode: "vector"` returns
403), and paid knowledge indexing waits (`awaiting_funding`, no provider call,
no retry attempt used) and resumes on its own once credits are turned back on.
The one exception is sandbox warm time: the hosted deployment never bills it
in credits (deploys pin `OPENGENI_SANDBOX_WARM_BILLING_MODE=usage_only`), but a
deployment that sets it to `credits` still debits warm time while the switch is
off, because every agent turn needs its sandbox. The switch applies to new
work: a model call or video already admitted when it turns off still settles.
In the workspace catalog a
credit model blocked only by the switch reports availability reason
`credits_disabled` (labelled "Opengeni credits off" in the picker); when an
allowlist also excludes it, the reason stays `policy_blocked`. The Settings
page asks before turning credits off when no other model could run, and
Allowed models mutes credit models while the switch is off.

Provider allowlists remain part of the API contract for advanced/operator use.
The authenticated catalog exposes only a per-model `policyAllowed` verdict, not
the provider identity that produced it. During a rolling upgrade, older API
instances may omit this additive verdict; the Settings editor then preserves
the existing provider rule and disables semantic replacement until a complete
projection is available. When an existing provider allowlist is opened with a
complete projection, it remains opaque and unchanged until an admin explicitly
confirms replacement; the admin then reviews the exact model IDs before saving
the new policy.

Credential readiness and provider availability are deliberately separate.
Static API-key presence proves only local configuration readiness; it is not a
provider-health probe. Codex readiness comes from the existing metadata-only
workspace connection lookup. Deployment identities (Amazon Bedrock IAM and
Azure AD bearer, workload or managed identity) are `ready` with basis
`configuration`: settings validation requires their configuration at startup,
and the runtime acquires the credential for each request, so a broken identity
fails that turn with the provider's error rather than hiding the model.
Catalog readiness for these models is the same decision fresh-selection
admission makes. The `resolver` basis and the `resolver_error` and
`observation_stale` reasons stay in the contract for compatibility; the
current API does not emit them. Catalog output never carries a token, client
or tenant ID, account/subscription identity, credential row ID, federation
subject/assertion, or raw provider error.

Blocker precedence is deterministic: an unsupported model definition wins,
then credential readiness, then workspace policy, then provider health or
entitlement. A ready, policy-allowed model with no current typed provider-health
observation is `unknown` but selectable. Observation timestamps describe only
the blocker that is actually returned; static/policy blockers do not borrow a
provider-health timestamp.

The SDK method is:

```ts
client.getWorkspaceModelCatalog(workspaceId);
```

The response also carries `defaultSelection` (the default for new work that
names no model, see below) and `creditsSelection` (the hypothetical default
after buying general credits; `null` when the deployment does not bill
credits). Both are `{ model, reasoningEffort, source }` and are
additive: older API instances omit them. Credit-funded models also expose
`creditFunding`: `promotional`, `general`, or `unavailable`. This describes
current funding, independently of provider availability.

## Default model for new work

The deployment default (for example `gpt-6-sol`) stays in the
catalog, but it is only the last resort for new work that names no model. The
server resolves the default in `packages/core/src/default-session-model.ts`,
first match wins:

0. `agent`: when the work is with an agent that has its own model (a chat's
   `agentId`, or an automation's `agentConfig.agentId`), that model with the
   agent's reasoning level or the model's own default, while whoever the work
   runs as can select it. Otherwise the steps below apply as for any other
   work, and an agent's own reasoning level, when it has one, replaces the
   level of whichever step matched (fitted to that model). See
   [agents](agents.md#model). The workspace catalog's `defaultSelection` is
   not about any agent and never reports this step.
1. `workspace`: the saved workspace default (`settings.sessionDefaults`), while
   it is selectable in the workspace. Its saved reasoning is clamped to the
   highest effort the model supports today at or below it.
   1b. `organization`: the organization's default
   (`PATCH /v1/organizations/:organizationId/model-defaults` with
   `sessionDefaults`), the same way, for a workspace without its own (or whose
   own can't run there). Saving `sessionDefaults: null` on a workspace removes
   its own default so it follows the organization again.
2. `subscription`: the first selectable connected-subscription model in
   operator catalog order (ChatGPT/Codex, then SuperGrok) with its own default
   reasoning. A deployment default that is itself a selectable subscription
   model wins inside this step.
3. `credits`: when the deployment bills credits
   (`OPENGENI_BILLING_MODE=stripe`), a model with a positive usable balance.
   General credits fund any credits-billed model; promotional credits fund
   only models in their current coverage. A new trial user therefore starts
   on a covered model. With no funded selectable model, new work falls back
   to the next step. See [promotional coverage](scoped-promotional-credits.md).
   `OPENGENI_CREDITS_DEFAULT_MODEL` (default `gpt-6-luna`) and
   `OPENGENI_CREDITS_DEFAULT_REASONING_EFFORT` (default `medium`, clamped to the
   highest effort the model supports at or below it) configure it. An explicit
   `OPENGENI_CREDITS_DEFAULT_MODEL` must name a credits-billed model in the code
   catalog or boot fails. The unset built-in value, and any value checked
   against a database catalog (edited independently of this env value), fall
   back instead: when the configured model is not selectable or has no usable
   credits, the first funded selectable credits-billed model in operator catalog
   order is used at its own default reasoning. When the deployment default is
   already a funded selectable credits-billed model, it keeps the deployment effort,
   except that it uses `OPENGENI_CREDITS_DEFAULT_REASONING_EFFORT` (source
   `credits`) when it is the credits default model itself, so a deployment
   whose default is `gpt-6-luna` still starts credit holders on the credits
   default effort.
4. `deployment`: the deployment default with `OPENGENI_OPENAI_REASONING_EFFORT`.

An explicit choice always wins and never passes through this resolver: a
`model` on a session create or message request, a scheduled task's
`agentConfig.model`, a child session inheriting its calling turn, or a model
the person picked in the new-chat composer. Subscription readiness uses the
same subject authority as the catalog: the authenticated caller for a direct
create, or a scheduled task's frozen SuperGrok authority snapshot and
immutable execution owner for an occurrence. It never borrows another member's
personal subscription. A frozen user-scope SuperGrok snapshot whose pool is
gone (disconnected, reconnected under a new authority generation, or its owner
left) only means SuperGrok is not ready: no SuperGrok model is selectable and
resolution falls through to credits or the deployment default instead of
failing the occurrence. The ledger is read only when it can change the answer,
and the resolver does not change billing, pricing, or credit admission.

Where it applies:

- **API, SDK, and Slack creates** without `model` stamp the resolved default
  on the session (`modelSource: "deployment"` in the turn policy). A keyed
  retry of a still-uninitialized shell keeps the model that shell persisted.
- **Scheduled tasks** without `model` resolve at each fresh occurrence, so a
  daily report created on the free model moves to a later subscription or
  credits purchase. The accepted occurrence freezes the result; retries and
  recovery never resolve again, and existing-session runs keep that session's
  model. A manual trigger's limit pre-check evaluates the same model the
  occurrence will run (the target session's model, or the resolved default).
- **New-chat drafts** carry a `modelProvided` marker. `false` follows the
  default: `GET .../new-session-draft` projects the stored row onto today's
  resolved default (the row changes only on the next save). `true` is the
  person's choice and is returned unchanged. A row written before the marker
  existed counts as following the default only when it holds exactly the
  deployment default policy (model, reasoning, and standard speed). Slack and
  other draft-reusing creates copy only a chosen model.
- **The web console** marks a picker, launch-URL, or onboarding-connect choice
  as `modelProvided: true`. A confirmed credit grant refreshes balances and
  model funding. Onboarding loads the resulting catalog and saves the funded
  default before continuing; a failed save stays retryable. The draft save response reports the
  same `modelProvided` marker a read of that row reports. Its fallback for an
  unselectable model takes the resolved default first. When a new
  organization starts with a funded credits-billed model (for example from the
  trial grant), the post-signup step shows its credit amount without promising
  particular models. The shared picker shows the current payment source and
  billing exposes promotional coverage. The workspace **Default model** setting shows the
  resolved default and its source until an admin saves one. New schedules
  follow the default and are saved without a model until someone picks one.

## Per-turn execution policy

Admission resolves the effective model and reasoning effort and persists a
strict, secret-safe policy in the logical turn's metadata:

```ts
type TurnExecutionPolicyV1 = {
  schemaVersion: 1;
  productModelId: string;
  requestedModelId: string | null;
  modelSource: "explicit" | "session" | "deployment" | "continuation";
  reasoningEffort: ReasoningEffort;
  reasoningSource: "explicit" | "session" | "deployment" | "continuation";
  providerId: string;
  upstreamModelId: string;
  wireApi: "responses" | "chat";
  credentialSource: CredentialSourceV1;
  billing: BillingAttributionV1;
  definitionVersion: string;
};
```

The metadata key is `turnExecutionPolicyV1`. Only an absent key is a legacy
turn. A present `null`, `undefined`, unknown schema version, extra field, or
otherwise malformed value fails closed. Parsing errors identify invalid paths
without reflecting untrusted values.

Create admission uses `deployment` sources for omitted values (including a
resolved subscription, credits, or saved workspace default) and `explicit`
sources for caller-supplied values. Follow-up admission uses the session's
durable model and reasoning preference when omitted. An explicit alias records
the raw requested ID but persists and executes its canonical product ID.

The same logical turn keeps the same policy across approval resume, capacity
waiting, retries, and worker recovery. A new logical turn resolves current
configuration again. Execution verifies the snapshot against the exact turn
model/reasoning and current executable definition before provider work; drift
must fail rather than silently switch provider, credential class, billing
owner, or deployment.

Audit events and idempotent receipts use a minimal projection: requested and
effective model, inheritance sources, reasoning effort, provider ID, credential
class, billing attribution, and definition version. They never include a key,
token, concrete connected credential, authorization header, or
credential-bearing URL.

## Runtime routing and billing

`packages/runtime/src/model-provider.ts` is the canonical package-private facade
for the runtime provider surface. Cohesive sibling leaves own client/transport
construction (`model-provider-client.ts`), typed failures
(`model-provider-errors.ts`), object-stage request policy
(`model-provider-request-policy.ts`), and provider-bound model construction plus
name routing (`model-provider-routing.ts`). Gateway HTTP fallback and shared
model-call detection live in `model-provider-transport.ts`. The package root
re-exports only the facade surface for compatibility; none of the leaves is a
public package subpath.

`MultiProviderModelProvider` is installed as the process default so both
in-process and sandboxed agent paths resolve the same product model. A resolved
provider-bound model is constructed with the normalized
`deployment.upstreamModelId`, not the public product ID or alias.

- `responses` providers use `OpenAIResponsesModel`.
- `chat` providers use `OpenAIChatCompletionsModel`.
- An unresolved `codex/<slug>` fails with a connection-specific error rather
  than falling through to OpenAI or Azure.
- Workspace policy is rechecked against canonical provider/product identity at
  the execution boundary.

Portable compaction is provider-independent conversation lifecycle, not a
model capability. The summarizer uses the same resolved provider and wire API
as the turn while the durable replacement algorithm remains shared.

Agent turns send `text.verbosity: "low"`, the Codex CLI default for these
models, only on the Codex subscription route, direct OpenAI Responses, and the
Azure OpenAI Responses wire (built-in or registered `wireProfile:
"azure-openai"`), and only for GPT-5-family and later models other than
`-codex` and `-chat` variants (`textVerbosityForTurn` in
`apps/worker/src/activities/agent-turn/tool-policy.ts`). Azure is included
because the parallel session-title request has always sent the same field with
the turn's own model on every Responses route, and Azure sessions receive
generated titles. AI Gateway, OpenRouter, SuperGrok, other OpenAI-compatible
endpoints, and chat wires keep their provider default until each is verified.
The value depends only on the route and model, never on the message: like
reasoning effort, a provider may treat it as part of the cached prompt prefix.
A compaction request built from the turn's prepared request carries the same
model settings, so the portable checkpoint summary is also requested at low
verbosity, with the turn's own `reasoning.summary`.

The `reasoning.summary` a turn requests is one deployment setting,
`OPENGENI_REASONING_SUMMARY_JSON`, keyed by route and latency mode
(`reasoningSummaryForTurn` in the same file; defaults in
`packages/config/src/defaults.ts`). The routes are `codex` (the Codex
subscription, every model), `openai` (direct OpenAI Responses) and `azure`
(the Azure OpenAI Responses wire); `openai` and `azure` apply only to the
GPT-5-family and later reasoning models that receive `text.verbosity`. Every
other route and model sends `detailed`. Values are `auto`, `detailed` or
`none`, which sends no summary field, so the provider writes none. The
defaults are `detailed` on Codex except `none` for Ultrafast, and `auto` on
direct OpenAI and Azure at every speed. On Codex the answer waits until the
summary is written: measured on GPT-6.1 Sol at Ultrafast and medium effort,
the first answer token came a median 1.3 s (WebSocket) to 2.4 s (HTTP) sooner
with no summary. A value changes only the cells it names and an unknown route,
mode or value fails startup, for example
`OPENGENI_REASONING_SUMMARY_JSON='{"codex":{"fast":"none"}}'` also turns the
summary off for Fast on Codex.

A turn with no summary shows no thinking row: the timeline creates one only
from streamed summary text, and private or encrypted reasoning is never shown.
The provider's `any` first-token measurement then marks the first answer
text, as `text` does. The summary is not part of Opengeni's prompt-cache key
(the session id) and earlier requests are never rewritten; reasoning items
stored with an empty summary replay unchanged. Like `service_tier`, it is
part of the request shape a pooled Responses WebSocket compares before it
continues the previous response, so the first request after a change of
speed sends its full input, exactly as changing speed did before.

Streaming Codex subscription requests travel over a pooled Responses
WebSocket (`packages/network/src/responses-websocket.ts`), with the Codex
endpoint and metadata adapter in `packages/codex/src/responses-websocket.ts`.

On every Responses route the agent's system prompt is the leading,
byte-identical item of the cached prefix: it goes on the wire as the first
`input` item, not in top-level `instructions`
(`packages/runtime/src/responses-system-prompt.ts`). From GPT-6.2 on, OpenAI
places `instructions` after the input, outside every prompt-cache prefix, and
bills them uncached on every request; earlier models cache both shapes, and
where any other backend renders `instructions` is its own choice. The item is
a `developer` message where OpenAI runs the backend (Codex subscription, the
OpenAI platform, Azure OpenAI) and a `system` message on every other route
(AI Gateway, SuperGrok, OpenAI-compatible servers), the role xAI documents and
every chat template renders (`systemPromptRoleForProvider`). It is projected
per request from the same `instructions` string, so it is byte-identical across
a chat's requests and never enters stored history. Requests that name
`previous_response_id` or `conversation` keep `instructions`. Chat Completions
already sends the system prompt as the first message, and Anthropic Messages
renders `system` after the tools and before every message.

The Codex Responses `session_id` header is a cache-affinity hint, not the
conversation identifier. The worker supplies a deterministic hash of workspace
and frozen initiating human identity so a new session can reuse a familiar
prefix. Unknown human identity keeps the session UUID fallback. The body
`prompt_cache_key` remains the actual session UUID. HTTP requests, WebSocket
pre-open and authentication retries use the same affinity; session-scoped
connections and continuation remain separate. Other providers are unchanged.
See [design and live measurements](design/codex-cache-affinity.md).
Each worker process keeps one socket per conversation and handshake identity;
concurrent cold callers share one handshake and credential changes retire the
old idle connection. So does a change of model: a provider can keep answering
with the model a connection first carried, whatever a later request names, so a
connection carries requests for one model only. Only explicitly scoped main-turn requests own that pool,
including on Codex: a session-affinity header alone is not socket ownership.
Titles explicitly leave the main conversation scope and use HTTP with unchanged
authentication, affinity, request content and custody. They cannot retire a
warmed main connection or replace its continuation chain.
A busy socket, a refused handshake, a non-streaming request, or any non-Responses URL uses
ordinary HTTP instead. Rate-limit and response-metadata events are mapped back
to the same `x-codex-*` response headers the HTTP path returns, so usage
accounting is unchanged. `OPENGENI_CODEX_RESPONSES_WEBSOCKET_ENABLED=false`
turns the transport off.

A socket that closes mid-response fails that model request, and the turn
recovers from durable history within its existing model-step recovery budget;
partial response events are never concatenated with a replacement response.
The final existing recovery slot uses HTTP after the socket allowance is spent,
without granting an extra retry. A server refusal selects HTTP immediately.
That selection lasts for the logical turn, survives worker recovery, and is
not reset by successful model steps. A new turn tries WebSocket again. There
are no cooldown timers, and SDK retries cannot multiply the worker's budget.

When a request extends the last completed response on its connection exactly
(same request fields, the same earlier input, then that response's output),
the transport sends `previous_response_id` and only the new input items, as
the Codex CLI does; otherwise, or when the provider no longer holds that
response, it sends the full request.
The transport fingerprints rather than retains full prompt bodies. It recognizes
only proven SDK round-trip equivalences, preserves phase and hosted-call status,
and leaves explicit caller-owned continuation untouched. A rejected continuation
settles the old physical request and crosses custody admission again before the
full-input resend, retaining the original deadline.

The same transport serves the OpenAI API (`https://api.openai.com/v1/responses`)
and Azure OpenAI's v1 API (`https://<resource>.openai.azure.com/openai/v1/responses`).
For all three providers, each agent turn's model requests run as one conversation
with its own connection; requests outside a conversation (titles, summaries) and every other
OpenAI-compatible host use HTTP. Azure's legacy deployment URLs
(`/openai/deployments/...`) stay on HTTP. `OPENGENI_OPENAI_RESPONSES_WEBSOCKET_ENABLED=false`
turns this off.

The explicit JavaScript `ws` implementation bypasses Bun's native compatibility
shim, which retains each socket's largest sent frame. `perMessageDeflate` is off
so compression state does not replace that retained memory. Reproduce the
isolated client-memory comparison with
`bun packages/network/bench/persistent-socket-memory.ts native` and `js` in
fresh processes; the echo server runs separately.

### HTTP connections to model providers

Model provider HTTP calls (every built-in and organization provider, Codex and
SuperGrok subscriptions, Anthropic Messages, Bedrock, embeddings, decision
models, and the HTTP side of the Responses WebSocket transports) go through
`withModelProviderConnections` / `modelProviderFetch` in `@opengeni/network`.
On Bun it keeps one `Bun.FetchSession` per provider origin and asks for HTTP/2,
so parallel calls share one multiplexed connection instead of one socket each.
While an origin has had a real request in the last 15 minutes, a `HEAD /`
without credentials is sent after 100 seconds of quiet. That is below the
shortest idle cutoff measured on a provider (131 seconds), so the next call
reuses the warm connection instead of paying a new TCP and TLS handshake. After
15 quiet minutes the warm-ups stop; once no request on the origin is still
waiting for its response, the origin is forgotten and its session closed, so a
long-lived multi-tenant process does not keep a session for every endpoint it
ever called. Responses that are still streaming when a session closes finish
normally. A graceful GOAWAY from a provider (a load balancer rotating
connections) also lets in-flight streams finish while new calls open a new
connection.

Claude subscriptions are the exception. Their requests present themselves as
Claude Code, which offers only HTTP/1.1 and sends no warm-ups, so they use the
runtime's ordinary fetch (`anthropicMessagesFetch`). Anthropic API keys use the
shared connections.

The transport only adds the session and protocol to the fetch init: bodies,
headers, signals, streaming, retries and error responses are those of the
caller, and process-level wrappers such as tracing still see every call. An
origin that does not negotiate HTTP/2 refuses before any request byte is sent;
the request is then resent unchanged over pooled HTTP/1.1 (a one-shot stream
body goes over HTTP/1.1 directly until the origin's protocol is known), and the
origin stays on HTTP/1.1 for 30 minutes before HTTP/2 is tried again. Plain
`http:` URLs, `Request` objects and non-Bun runtimes pass straight through.
Bun does not speak HTTP/2 through an egress proxy: with `HTTPS_PROXY` (or a
`proxy` fetch option) it refuses the HTTP/2 attempt before opening the tunnel,
so proxied origins use HTTP/1.1 through the proxy, and `NO_PROXY` origins still
get HTTP/2.
Workspace OpenAI-compatible endpoints keep their own DNS-pinned transport.
`OPENGENI_MODEL_PROVIDER_HTTP2_ENABLED=false` sends every provider call over
pooled HTTP/1.1.

A provider can end an HTTP/2 call in two ways. It can reset one stream, which
fails only that call (`HTTP2StreamReset`, or `HTTP2RefusedStream` after a
response started). Or the shared connection is lost, by a dropped socket
(`ECONNRESET`) or a GOAWAY with an error (`HTTP2GoAway`), and every call in
flight on it fails together; with HTTP/1.1 only the affected socket's call
fails. All of these are classified as a lost connection, so each failed call
goes through its client's normal retry or turn recovery, exactly as for a
single reset socket. The transport does not resend them itself, because the
provider may have processed the request. Bun resends only a request the
provider declared unprocessed (a refused stream, or one above the last stream
id of a graceful GOAWAY) before any response started. HTTP/2 protocol
violations keep their own codes and are not treated as a lost connection.

`opengeni_model_transport_*` metrics use the same bounded labels for every
Responses provider: connection/input mode, first/later request, outcome and
fallback reason. They include wire versus full-input bytes, provider-reported
first-request cache ratio, and the interval from final normalized prefix to send.
Transport outcomes are not semantic model outcomes: HTTP reader cancellation is
`cancelled`, including when an SDK stops after `response.completed` before wire
EOF. Use the provider model-request lifecycle for semantic success or failure;
HTTP transport `completed` means a successful-status body reached EOF, not that
the model succeeded. The transport does not parse HTTP SSE a second time just
for telemetry.
Codex model-request receipts also separate `dispatchDelayMs` (audit start to
transport dispatch) from `transport.timing.transportPreparationMs` (transport
entry through body preparation/handshake to socket send) and
`transport.timing.sendToFirstEventMs` (socket send to the first protocol response
event). These intervals overlap; do not sum them. Receipts snapshot timing at
their own phase, so later metadata never changes a previously emitted receipt.
For a refused-continuation replacement, preparation restarts after fresh custody
admission; the rejected request's provider wait and settlement are not preparation.
`transport.timing.server` retains only finite, nonnegative, allowlisted fields
from `responsesapi.websocket_timing.timing_metrics.critical_path` with
`scope: "response"` and a matching response ID. Logical-turn cumulative totals
are not per-response latency and are excluded. Missing fields are unknown, not
zero. Timing frames remain out of the model/SSE stream and never affect dispatch
or retry policy.
Handshake-only warming sends no model request. Speculative `generate:false`
prewarm is not enabled: final tools/instructions emerge at request construction,
after startup preparation, and the remaining credential and custody checks
cannot be bypassed. These measurements keep that decision testable without
blocking a turn or sending a different prefix to the provider.
The October 18, 2026 comparison trace's `generate:false` warmup completed in
413 ms with no engine calls, no output tokens, and no cache read/write tokens.
That establishes request-state preparation, not inference prefill or a net
latency saving. The measured title/main contention is fixed without adding a
warmup request. Compare physical send-to-first-event clocks after that correction
before attributing a residual gap to client overhead or introducing speculation.

Azure API-key credentials use the `api-key` header for both HTTP and WebSocket
requests; Entra tokens retain bearer authentication and explicit caller-owned
Authorization headers remain unchanged. This avoids Azure deployments redirecting
bearer-key upgrades to a credential-bearing query URL. The socket transport never follows
redirects: a 3xx upgrade refusal selects the existing HTTP path for that turn,
just like a 4xx refusal other than 429. Rate limits, server errors, and connection
failures retain the existing retry budget. A new turn can try WebSocket again.
Azure documents Responses WebSocket support for API keys and Entra ID in its
[WebSocket guide](https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/websockets);
HTTP API-key header authentication is shown in its
[Responses guide](https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/responses).

Pricing is keyed by product model ID. A tiered schedule selects the greatest
`minimumInputTokens` threshold not exceeding the current input count. Billing
classification comes from the accepted policy: `external` usage must not spend
Opengeni model credits; `opengeni_credits` usage follows configured pricing and
margin rules. Each price entry can distinguish uncached input, cache reads,
cache writes, and output through `inputMicrosPerMillionTokens`,
`cachedInputMicrosPerMillionTokens`, `cacheWriteMicrosPerMillionTokens`, and
`outputMicrosPerMillionTokens`. Cache writes fall back to the ordinary input
rate only when an older override omits the dedicated field.

The built-in schedules use a 5% Opengeni markup (`marginBps: 500`). Insights
keeps three amounts separate for every authoritative model call:

- estimated provider USD is the upstream list price or Gateway-reported cost,
  before Opengeni markup;
- equivalent Opengeni credit price is the same captured rate with markup,
  including a comparison for externally billed Codex-subscription calls;
- Opengeni credit price is the actual credits-path price and remains zero for
  externally billed calls.

`OPENGENI_CREDIT_MARGIN_BPS_OVERRIDE` optionally replaces the margin for every
provider-rate model credit calculation, including explicit
`OPENGENI_MODEL_PRICING_JSON` and registry rates that declare their own
`marginBps`. Those rates remain provider costs, not fixed customer tariffs.
Unset preserves existing per-price behavior; direct fixed credit prices are
not margin-derived and are unchanged.

Production and staging use `OPENGENI_CREDIT_MARGIN_BPS_OVERRIDE=0` as verified
November 3, 2026. Historical tables and debit examples above retain their
then-configured margins; they are not a promise of a current 5% charge.

GPT-5.6 Sol uses OpenAI's list price, reviewed December 28, 2026: $5 input,
$0.50 cached input, $6.25 cache write and $30 output per million tokens. Its
>272K-input tier applies OpenAI's 2x input and 1.5x output multipliers to the
whole request. OpenAI's earlier promotional price ($4, $0.40, $5 and $20) has
ended, but Azure still lists it, so GPT-5.6 Sol on Azure keeps that rate.
To charge a different rate, set `OPENGENI_MODEL_PRICING_JSON`.

`OPENGENI_MODEL_PRICING_JSON` accepts either a flat price or a complete
`{ default, inputTokenTiers }` schedule. Use the complete schedule when an Azure
deployment uses Data Zone or another SKU whose rates differ from the built-in
Global Standard defaults. Historical facts retain the price known at call time;
they are not recomputed after an operator changes the override.

Insights comparisons use `configuredModelListPricingSchedules` and
`calculateModelListUsageCostBreakdown`. Newly reviewed GPT-6.1 Sol, GPT-6.1
Terra, Grok, and Claude rates live only in `reviewedModelListPricing`, not debit
defaults. These
project reviewed upstream rates
onto recognized Codex, SuperGrok, native Claude, and curated Gateway/OpenRouter
product routes without adding comparison-only prices to debit authority or
changing frozen execution-definition hashes, including bare built-in models.
New bare rates require a configured model on the official OpenAI API route;
custom proxies and Azure do not inherit them by matching a model name.
Registry prices and explicit
product-ID overrides still win. External metering never becomes a credit debit.
When a model has no debit price, its usage record's equivalent credit cost is the
reviewed list rate's equivalent-credit comparison, so list-priced subscription
calls still report what they would have cost.

Forward fact writers may use `calculateModelListUsageCostSnapshot` with
`priceContextKnown: true` only after establishing the request's price provenance
(including geography and service tier). Its nullable `listByClassMicros`
contains integer `uncachedInput`, `cacheRead`, `cacheWrite`, and `output` costs
summing to **upstream** `providerCostMicros`, before markup. The separate
`creditCostMicros` remains an equivalent-credit comparison, not charged-class
attribution. Existing debit/totals-only helpers keep their result shapes.

Class snapshots require observed input/output/read/write counters on every
provider request. Positive native Claude writes additionally require preserved
`inputTokensDetails.cache_write_tokens_5m` and `cache_write_tokens_1h` counters
whose sum equals `cache_write_tokens`. Reviewed native default rates support
mixed TTLs; a single explicit override supports only its declared TTL, not an
inferred second price. Unknown counters, TTL, dedicated positive-class prices,
or latency modifiers produce a null split. Fractional latency scaling uses
deterministic largest-remainder rounding to preserve the total and sets
`listByClassApprox: true`. Gateway-reported scalar cost has no authoritative
class attribution and must retain a null split in the writer. Never run this
forward helper to reprice historical facts lacking captured class costs.

The added Standard rates were reviewed on 2026-10-03 against
[OpenAI pricing](https://developers.openai.com/api/docs/pricing),
[xAI model pricing](https://docs.x.ai/developers/models/grok-4.7),
[Claude pricing](https://platform.claude.com/docs/en/about-claude/pricing), and
the public [Gateway](https://ai-gateway.vercel.sh/v1/models) /
[OpenRouter](https://openrouter.ai/api/v1/models) catalogs. GPT-6.1 Sol uses a
5% cache-read rate and the exclusive 272K long-context boundary; native Grok
4.5–4.7 comparison schedules preserve the established inclusive 200K boundary.
Gateway's separate greater-than-200K schedule must not replace the native one.
GPT-6.1 Terra was reviewed on 2026-10-27 against the same OpenAI pricing page:
half of GPT-6.1 Sol's Standard rates, with the same 5% cache-read rate and
exclusive 272K whole-request boundary, and no Ultrafast tier.
GPT-6.2 Astra and GPT-6.2 Sol were reviewed on 2026-11-18 against the same
pricing page and their model pages: Astra $8 / $0.40 cached / $10 30-minute
cache write / $40 output, Sol the same as GPT-6.1 Sol, both with the exclusive
272K whole-request boundary (2x input and cache, 1.5x output). They replace
GPT-6 Astra as defaults and Codex models; GPT-6 Astra keeps its built-in rate so
deployments, Azure deployments and recorded usage that name it stay priced.
GPT-6.3 Astra was reviewed on 2026-12-11. Its Standard short-context and
long-context rates match GPT-6.2 Astra, including 30-minute cache writes. Fast
is 2× Standard on either side of the 272,000-input-token boundary. No Azure SKU
price has been verified for GPT-6.3 Astra; the public API rates are not used as
an Azure estimate.
The reviewed native Claude models have no
long-context premium. Claude 1-hour native cache writes use 2x base input,
rather than the normal 5-minute 1.25x rate. The curated OpenRouter free variant
has an explicit zero list price, not an unknown price.

Unknown future models, alternate/custom endpoints, unpinned Gateway custom
routes, and Azure SKU-specific rates are not inferred from similar names. Use
an exact provider-reported cost or an explicit reviewed operator price for
these cases. This audit is bounded to the supported code catalog and reviewed
native profiles; it does not read or mutate a deployed catalog or reprice old
usage facts.

### Price audit (llm-prices canary)

Opengeni debit authority is the unchanged hand-maintained `defaultModelPricing`
map in `packages/config/src/billing/reviewed-pricing.ts` (plus registry /
`OPENGENI_MODEL_PRICING_JSON` overrides). New comparison-only rates live in
`reviewedModelListPricing` and reach callers only through provider-gated list
resolution. The canary inspects both tables without promoting comparison rates
to debit authority. Do not generate either map from an external feed.

When you add a billed model or want to verify list rates are still current:

```bash
bun run check:model-pricing
```

That fetches [llm-prices.com](https://www.llm-prices.com/current-v1.json) and
compares Standard short- and long-context rates for the allow-listed GPT-6.2,
GPT-6.1, GPT-6, and GPT-5.6 product ids. Treat mismatches as a prompt to re-check OpenAI (or the provider)
and update `defaultModelPricing` — not as automatic truth to import.

Not covered by the llm-prices canary: cache-write rates, Azure SKU-specific
overrides, Fast/priority multipliers, Fireworks GLM defaults, the provider-pinned
Gateway snapshots, and the `marginBps` markup.
Gateway catalogue tests pin the exact Baseten/Wafer rates and caching claims;
offline llm-prices coverage uses
`scripts/fixtures/llm-prices-current-v1.sample.json`.

### Single model calls

Session titles and the public OpenAI-compatible Chat Completions endpoint share
one provider-neutral request path, `runSingleModelCall` in
`packages/runtime/src/single-model-call.ts`: one nonstreaming or streaming
model request with no tools, on the model's own wire (Responses, Chat
Completions or native Claude Messages). Usage settles through the same
`settleModelUsage` pricing as turns. Subscription routes keep titles on the
turn's account: Codex subscription turns title with `codex/gpt-6-luna`, and
Claude subscription turns with Claude Haiku 5.5. Endpoint parameters, billing
and subscription admission are in [`chat-completions.md`](chat-completions.md).

## Google Antigravity subscription (experimental, disabled by default)

This is a personal subscription, not Vertex AI, AI Studio, a hosted agent or an
imported CLI login. Opengeni signs the person in through the OAuth client of
Google's own Antigravity CLI and then talks to the service the way that CLI does.
The deployment supplies that client's id and secret; neither is part of the
source. Whether Google permits a client other than its own to use a consumer
subscription is a decision for the deployment's operator.

On a managed deployment, set the same configuration for the API and worker:

- `OPENGENI_ANTIGRAVITY_SUBSCRIPTION_ENABLED=true` (absent or false by default).
- `OPENGENI_ANTIGRAVITY_OAUTH_CLIENT_ID` and `OPENGENI_ANTIGRAVITY_OAUTH_CLIENT_SECRET`
  for the OAuth client. Keep the secret in the server secret store.
- `OPENGENI_ANTIGRAVITY_OAUTH_REDIRECT_URI`: the redirect registered with that
  client. It is usually a page Google hosts that shows a code to copy, so no
  Opengeni route receives the redirect. An HTTPS URL, or a loopback HTTP URL, without
  credentials or a fragment.
- `OPENGENI_ANTIGRAVITY_CLIENT_VERSION` and `OPENGENI_ANTIGRAVITY_CLIENT_BUILD`: the
  release (`1.2.3`) and build number of the CLI the deployment presents itself as
  in its `User-Agent`. They have no defaults and must follow the CLI's releases.
- `OPENGENI_ANTIGRAVITY_SUBSCRIPTION_MODELS`: comma-separated approved Gemini
  slugs without the `antigravity/` prefix, as the CLI lists them (for example
  `gemini-4-neon-high`). Review the deployment context budget for those models:
  discovery does not establish a token window.
- Configure the normal managed authentication, shared state-signing and
  environment encryption keys. Apply the subscription migrations before
  enabling any connections.

From Models, the signed-in account owner opens Google's sign-in page (authorization
code with S256 PKCE, the single `flexible-api` consent scope) and pastes the code
it shows, or the whole address it ends on, back into Models. Opengeni then performs
the CLI's sign-in sequence: it narrows the grant with two refresh requests (account
services, then the AI Code scope the model service needs), reads the profile and
licenses, and loads the assigned project and available models. It does not enroll a
new project. Only allowed, discovered models are selectable. Reconnect to refresh the
model list. Never share a personal connection with other users.

### What is sent

Every request to Google leaves through one small HTTP/1.1 client
(`packages/antigravity-subscription/src/wire.ts`) that writes requests the way Go's
`net/http` does, so they match what the CLI sends: method, host, path and query, the
header names in Go's order (`Host`, `User-Agent`, `Content-Length`, the rest sorted,
`Accept-Encoding: gzip`), no ALPN (so HTTP/1.1) and gzip request bodies with Go's
gzip header. Sign-in and profile calls carry Go's default `User-Agent`; calls to the
service carry the CLI's (`antigravity/cli/<version> (aidev_client; os_type=…; arch=…;
cl=<build>; auth_method=consumer)`) and `X-Aicode-Account-Track: consumer`. The first
generate request of a turn is preceded by the calls the CLI makes at the start of a run
(account and tier checks, admin controls, quota, model list, experiments and
configuration, and, for a new conversation, the trajectory ACL), and the configuration
is re-read once a minute while a turn runs. Nothing is imitated that is not needed:
telemetry (`play.googleapis.com`) and the CLI's self-update are never sent.

A generate request is the CLI's: `project`, `requestId`
(`agent/<conversation>/<epoch ms>/<trajectory>/<step>`), `request` (`contents`,
`systemInstruction`, `tools` with Gemini Schema `parameters`, `labels`,
`generationConfig` with the model's own output limit and thinking level, `sessionId`),
`model`, `userAgent` and `requestType`. A tool's result is sent back in a `model`
content, as the CLI does, and a model turn's thought signature is replayed on its text
and function calls. One Opengeni conversation is one CLI conversation: its identifiers
derive from the session, so every turn names the same one. Sampling settings, stop
sequences and token limits chosen by Opengeni callers are not sent, because the CLI
sends none. The CLI's analytics fields not needed to continue a conversation are
sent with its fixed values.

Because every request has the CLI's order and shape, Google's implicit prompt caching
sees the same prefix it would see from the CLI: `contents`, `systemInstruction` and
`tools` stay append-only across a conversation and the per-request fields (`requestId`,
`labels`) come after them. `apps/worker/test/prompt-prefix-invariant.test.ts` covers
this route.

The `antigravity/<slug>` route uses the normal subscription custody and
account-choice machinery. The agent keeps its existing Chat Completions
history; the adapter projects Gemini contents, client functions, inline
images and signed calls into the request. Opengeni executes the tools. Earlier
history is not rewritten. The provider is global, so this route is not eligible
for EU-only inference. No hosted search, credit opt-in, separate API key or
alternate model is added by the transport.

The transport can refresh and resend once on an HTTP 401. A 403, 429, dropped
connection or partial response does not trigger a blind SDK retry. Keep the
flag off to disable new use; disabling the flag does not delete stored grants.
Disconnect in Models before disabling if the stored connection should be removed.

## Cursor subscription (experimental, disabled by default)

A person can run chats on Composer, GPT-6.3 Astra, Claude Opus 5.6 and Grok 5 with one
or more of their own Cursor accounts. Cursor's software runs the model; Opengeni keeps the chat,
the tools, approvals and goals. Nothing runs in Cursor's cloud.

Set the same configuration for the API and worker of a managed deployment:

- `OPENGENI_CURSOR_SUBSCRIPTION_ENABLED=true` (false by default).
- `OPENGENI_LOCAL_ENGINES_URL`: the private engine service
  ([`scripts/local-engines`](../scripts/local-engines/README.md)), ending in `/v1`.
  Keep it reachable only from the API and worker.
- `OPENGENI_LOCAL_ENGINES_KEY`: 64 hex characters, shared with that service.
- `OPENGENI_CURSOR_SUBSCRIPTION_USER_IDS` (optional): user ids separated by commas.
  Only they may connect and use Cursor accounts. Unset means everyone.

On Kubernetes, `localEngines.enabled` with a pinned `localEngines.image.digest` runs
the service and sets its URL. It is one pod that holds open chats in memory: a
restart cuts answers in progress, and the next message rebuilds the chat from
Opengeni's history. The image is published by `.github/workflows/local-engines-image.yml`.

The owner signs in on Cursor's page from Models. Cursor makes a personal key that
they can revoke in Cursor's settings. Opengeni encrypts and stores it; the engine
service stores no account and gets the leased account's key with each request.

- Only the models above are offered, and only those the account lists. The list is
  read at sign-in, and again at most once an hour when the owner opens Models.
- A plan has one monthly allowance for Cursor's own models and Grok, and one for
  other makers' models. When an allowance is used up, Cursor bills more only if
  the account allows additional usage. Opengeni can't see or change that setting.
- Every model runs at standard speed. Except for Composer, the chat's thinking
  level is passed on.
- GPT-6.3 Astra and Claude Opus 5.6 have the same context limits and automatic
  summary points as on a Codex or Claude subscription. Astra uses Cursor's smallest
  context (272K) and Opus its largest (1M), which costs the same per token. The
  other models have 128,000 tokens.
- Accounts are personal. A chat moves between its owner's Cursor accounts, never
  to someone else's account or to another provider.
- A used-up allowance rests the refused model on that account, until the reset time
  when Cursor gives one. A short rate limit rests the whole account briefly. An ended sign-in asks the owner to sign in
  again. An error without one of these reasons leaves the account alone.
- Cursor reports no remaining allowance through its SDK. Models shows what is left
  of the month from an address Cursor does not document, or "Unknown" when that
  fails. The number never decides which account is used.
- Most accounts can't replace Cursor's own system prompt. Opengeni's instructions
  are sent as an always-on project rule, which ranks below it.

## Claude Code engine (experimental, disabled by default)

Claude Opus 5.6 and Sonnet 5.6 can also run in Claude Code's own software on a Claude
subscription, on the same private engine service as Cursor. Each appears a second time in the model menu, as
"<model> · Claude Code", with the id `claude/claude-code/<model>`.

- `OPENGENI_CLAUDE_CODE_ENGINE_ENABLED=true` (false by default). Needs
  `OPENGENI_CLAUDE_SUBSCRIPTION_ENABLED`, `OPENGENI_LOCAL_ENGINES_URL` and
  `OPENGENI_LOCAL_ENGINES_KEY`.
- `OPENGENI_CLAUDE_CODE_ENGINE_USER_IDS` (optional): user ids separated by commas.
  Only they see and use these models. Anyone else is refused when they start a chat, send a
  message, change the model or save an automation with one. Unset means everyone.

There is no second sign-in. Opengeni chooses and renews the connected Claude account
as for its direct Claude models, and sends that account's token with each request. The
service hands it to the CLI as `CLAUDE_CODE_OAUTH_TOKEN`. Limits, cooldowns, model access,
account switching, usage and prices are shared with the direct models.

The CLI gets no tools or settings of its own: only Opengeni's tools, through Opengeni's
approvals. Chat titles and context summaries go straight to Claude on the same account, so a summary
does not use the chat's prompt cache. The model's thinking is not shown in the chat.

The CLI adds a message that describes the machine it runs on, and has no switch for it. Opengeni
tells the model that it describes the engine service, not the chat's workspace.

## Evidence-bounded Grok 4.5 support

Grok 4.5 is supported only as an explicitly configured deployment through
xAI's official API:

```text
product model:  xai/grok-4.5
alias:          grok-4.5
provider:       xai
upstream model: grok-4.5
base URL:       https://api.x.ai/v1
wire API:       responses
credential:     deployment API key
billing:        deployment / Opengeni credits
context:        500,000 tokens
```

The evidence-backed definition exposes reasoning (`low`, `medium`, `high`,
default `high`, required), function calling, structured output, text/image
input, text output, hosted web search, and SSE as runnable. X search, code
execution, Responses WebSocket, and priority service remain non-runnable until
their Opengeni contracts exist. Realtime audio is unsupported for this model.

Standard pricing below 200,000 input tokens is $2/M input, $0.30/M cached input,
and $6/M output. At 200,000 or more input tokens it is $4/M input, $0.60/M
cached input, and $12/M output.

Source support does not make Grok visible by default. The host must configure
the xAI registry provider and an authorized API key. No authorized xAI
credential was available during this implementation, so tests prove parsing,
routing, catalog projection, capability gating, and the exact 199,999/200,000
pricing boundary—not live entitlement or production inference.

Cursor model availability is not a raw xAI credential path. Cursor Cloud
Agents and its SDK are a separate agent-runtime integration with Cursor-owned
credentials and billing; Cursor subscription capacity is not modeled as an
xAI/OpenAI inference credential.

## Verification

Provider architecture changes should run, at minimum:

```bash
bun test packages/contracts/test/contracts.test.ts
bun test packages/config/test/model-providers.test.ts
bun test packages/runtime/test/model-providers.test.ts
bun test apps/api/test/model-catalog.test.ts
bun test packages/sdk/test/client-coverage.test.ts packages/sdk/test/contract-parity.test.ts
bun run check:docs-refs
```

Run the package-local typechecks for every affected package and the workspace
typecheck before release. Database-backed policy persistence tests require the
repository PostgreSQL test database. Live provider checks require an
already-authorized credential and must keep secrets out of logs and fixtures.

## Ownership boundaries

- The provider architecture owns normalized product/provider/deployment
  identity, credential and billing classification, capability metadata,
  availability projection, and the per-turn policy snapshot.
- Codex subscription account selection, leases, token refresh, allocator
  eligibility, capacity waiting, and portable compaction mechanics remain in
  their dedicated lifecycle/capacity owners.
- Health scoring and fleet pressure are observations consumed by the catalog,
  not computed here.
- Tool capability metadata never grants or discovers tools.

## Native Claude Messages

Self-hosted deployments can also run Claude on Amazon Bedrock with the pod's AWS
identity; see [Amazon Bedrock](./amazon-bedrock.md).

Workspace and organization Models support **Anthropic API** keys and **Claude subscription**
sign-in as separate connections. **Sign in to Claude** opens Claude's approval page;
paste its authorization code back into Opengeni. This grants model and profile
access, enables direct usage checks and reset times, and stores an encrypted refresh
token for automatic renewal. Account files and terminal commands are not needed.
**Sign in again** reconnects through the same flow while retaining native access policy.
The disclosed **Use a setup token** option accepts `claude setup-token` credentials,
which allow model calls but cannot query current usage or renew automatically.
Replace expired or revoked setup tokens through the connection's actions menu. Named
Opus/Sonnet choices add models without requiring model IDs; other IDs remain
available under the model disclosure. Workspace setup creates a workspace-owned connection;
organization setup creates a separate connection for shared workspaces. The two
scopes never borrow or overwrite each other’s credentials. Both use existing encrypted
connection storage and model access policy. Add exact upstream
model IDs to each connection; connecting alone does not validate model entitlement
or make a paid model call. Subscription usage consumes the connected plan's limits;
API-key usage is billed by Anthropic. Neither uses Opengeni credits.

A Claude model's efforts, limits and wire features come from its resolved
profile: a [live model definition](#live-model-definitions) when one names the
model, else the compiled profile. A new Claude model therefore needs no code:
define it under `claude/<upstream id>`.

The `anthropic-messages` protocol is implemented by
`packages/runtime/src/anthropic-messages.ts`, through the existing Agents SDK
model interface and instrumented transport. It posts full projected history to
`/v1/messages`, without remote conversation or thread state. Tool calls/results,
parallel calls, images, streaming text, signed thinking and redacted thinking are
preserved. Initial system/developer history items join the top-level system field
in order; later system items keep their conversation position. Tool names unsupported on the wire receive stable reversible names.
Native OpenAI hosted tools and opaque compaction tokens are not compatible;
ordinary function tools and Opengeni's text compaction remain available.

Claude Fable 5.2, Opus 5.5 and Sonnet 5.5 can write a progress update before a tool call
as its own `thinking` block. For those models requests use
`thinking.display: "updates"` (beta `thinking-display-updates-2026-08-18`):
reasoning blocks come back empty, and only progress updates carry text. That
text is Anthropic's summary of the update, not the words the model wrote, and it
can claim things the model never said. It therefore stays a reasoning item,
streamed as reasoning and shown as a thought: it is never an assistant message,
never `agent.message.completed` or `turn.completed.reply`, and never counts as
visible text for `wait_for_input` or final-answer checks. The model writes a
note longer than a sentence or two before a tool call this way, so an answer
written just before `wait_for_input` would reach the person only as that
summary. `wait_for_input` therefore takes a `reply` argument, shown verbatim as
the agent's message (see [run lifecycle](./run-lifecycle.md)), and the prompt
asks for it whenever the turn answers the person. When a person's turn asks to
wait without a `reply` and the response holds a progress update, or the turn
has no visible text, the wait is refused (at most twice per attempt) so the
model passes its answer in `reply`; if it still passes none, nothing is
recorded as the reply. A `text` block is always recorded verbatim. Progress
updates are marked `providerData.anthropic.progressUpdate` on the reasoning
item. `display: "updates"` stays on: under `"omitted"` the notes would be
empty and under `"summarized"` they would be summaries mixed into reasoning,
so no display mode returns them verbatim, and because a summary is only ever a
thought it cannot replace a reply. Replay sends
each signed block back unchanged in its original position, so history bytes
match what Claude returned; history stored while updates were briefly recorded
as assistant messages replays the same signed block. Other APIs never see a
summary: newly stored ones are reasoning items left out of their requests, and
the text parts of summaries stored as assistant messages during that window are
left out of other APIs' requests and the Chat compaction transcript. Stored
history is not rewritten. Other Claude models keep
`display: "summarized"` and their existing reasoning items.

Native Claude HTTP and SSE errors retain status and bounded retry/request
metadata. Documented tier-spend proof and configured-spend HTTP 400 prefixes
become terminal quota; ordinary throttling remains recoverable. General billing
refusals remain terminal payment errors and do not imply exhausted credits. An unrecognized
SSE error type has no synthetic HTTP status and grants no automatic recovery.
Only the provider error envelope's type/message is retained as UTF-8-bounded
4 KiB `turn.failed.detail`, with a bounded request ID. Outgoing requests, echoed
request fields, arbitrary body fields and headers are excluded; generic exception
text and serialization remain structural.

A Claude response that ends before it is whole records its stop reason, whether
the final `message_delta` came, each block's type and whether it was closed, and
the request ID (`turn.failed` or recovery `detail` and `requestId`, or the worker's
"Claude response with tool calls was cut off" log line), never its content. One cut
off with a tool call continues the turn; see "Cut-off tool calls" in
[run lifecycle](./run-lifecycle.md).

Claude subscription connections require `OPENGENI_CLAUDE_SUBSCRIPTION_ENABLED=true`;
the deployment default is off. Anthropic API-key connections are independent of
this flag. When off, subscription setup endpoints and catalog/credential resolution
are disabled, and subscription setup is hidden from model settings. Stored credentials
are retained. Anthropic API keys, Codex, SuperGrok, OpenRouter and Vercel are unchanged.

`OPENGENI_CLAUDE_CODE_API_KEY_ENABLED=true` adds a "Claude Code (API key)" row to Connect
provider (default off). It opens the same Anthropic API-key connection as the Anthropic row,
with a short explanation that some Claude plans include monthly API credits and how to claim
them and create the key. It is display only: it adds no provider, credential kind or
billing path, and it is independent of `OPENGENI_CLAUDE_SUBSCRIPTION_ENABLED`.

Workspace Claude custom models use `/v1/workspaces/:workspaceId/model-providers/
:providerKind/custom-models` (`anthropic` or `claude_subscription`) and the shared subscription account APIs for Claude. Anthropic API keys keep the
workspace connection create/rotate/revoke API. Model IDs are scoped under
`workspace-anthropic/` and `workspace-claude-subscription/`; organization models use
`organization-anthropic/` and `organization-claude-subscription/`. As with
Gateway, OpenRouter and Opper custom models, anyone who can start chats in a
shared workspace adds and removes its custom model entries; connecting a key or
subscription for the workspace stays with admins. Custom models use
immutable generations: retiring one prevents fresh selection while preserving
accepted execution history. Connection/model allowlists still govern execution.

Connecting a Claude account (an Anthropic API key, or a subscription by sign-in or
setup token) adds the default models `CLAUDE_DEFAULT_CONNECTION_MODEL_IDS`
(Opus 5.6, Sonnet 5.6 and Haiku 5.5) for that scope and connection kind, but only
when the scope has never had a model of that kind, active or removed. A configured
or trimmed list is never changed, and a removed default stays removed. Migration
`0684` adds Haiku 5.5 where Claude models of a kind were already in use and Haiku
5.5 was never added or removed there. Workspace model policy still decides who may
pick each model.

Check data retention before using Opus 5.6 on an Anthropic API key. Anthropic
lists it among its Covered Models, which need 30-day retention. An organization
on standard retention already meets that. One with a zero-data-retention
arrangement needs to be eligible to use Opus 5.6 under it, or to turn on 30-day
retention for the workspace the key belongs to; otherwise the Claude API answers
Opus 5.6 requests with a 400 `invalid_request_error`. Sonnet 5.6 and Haiku 5.5
are not Covered Models. See Anthropic's
[model-specific data retention requirements](https://platform.claude.com/docs/en/manage-claude/api-and-data-retention#model-specific-data-retention-requirements)
(checked 2026-12-22).

Workspace API-key credential rotation and disconnect/reconnect preserve the
previous connection's model access policy, including deny-all restrictions and
its policy revision. Credential management does not grant permission to reset
administrator-owned access rules.

Registry providers can set `anthropic.auth` (`api-key` or `oauth`), `cacheTtl`
(`5m`, `1h`, or `off`), `maxOutputTokens`, and `streamIdleTimeoutMs`. API keys use
`x-api-key`; subscription tokens use Bearer authentication and the OAuth beta.
Up to four cache breakpoints cover tools, instructions, the prefix before the
latest assistant reply, and current history. The previous prefix remains directly
addressable when a large tool batch exceeds the server's 20-block lookback.
The instructions split into a session-independent prefix block (identity, the
contract's non-workspace modules, Codemode/code-search directives) and a
workspace/session tail; the prefix gets its own breakpoint so a cold session
reuses it, and the tools breakpoint yields when all five would apply. The
workspace environment, sandbox environment and attachment modules then render
after the other contract modules for every provider. Each agent supplies its
own shared prefix (`packages/runtime/src/system-prompt-cache-prefix.ts`). Its
[prompt epoch](prompt-epochs.md) records the split or the choice of one block;
neither changes the instruction text.
Signed thinking is never marked; canonical history is unchanged. One TTL applies
to every marker: mixed TTLs and `scope: global` are not implemented. This is not
a guarantee of a hit: prefix changes, expiration and minimum cache sizes still apply.
Inline Claude images use a request-only raster projection with both dimensions
bounded to 2,000 pixels from their first use. The bound does not depend on image
count, so crossing the many-image threshold never changes an older image's cached
representation. Images within both dimension and encoded-byte limits remain
byte-identical. Resized images preserve orientation and aspect ratio, use lossless
PNG when it fits both the original byte size and the 512 KiB base64 limit, and
otherwise use WebP with deterministic quality steps. Image payloads never grow.
Dimension notes describe the transport image; coordinate tools must also account
for any provider-side resizing. Original uploads, retained artifacts and canonical
history stay unchanged. Replays produce
the same projection. A run holds the projected images of its latest request until
the next one, so a picture is encoded once per run however many other chats share
the worker; a first request encodes up to four at a time. URL images keep their
existing provider-managed behavior.
Usage includes fresh input, cache reads, cache writes and output. Per-response SDK
usage preserves reported 5-minute and 1-hour creation counts separately; downstream
durable telemetry and UI currently show aggregate writes. Registry pricing has one
cache-write rate, which must match its configured TTL (do not use a 5-minute write
price with `cacheTtl: "1h"`). Managed connections use 5-minute caching and external
billing; Opengeni does not debit these tokens as credits.
Managed Claude connections use per-model native profiles from
`claudeNativeModelProfile` in `packages/config/src/models/claude-models.ts`. Opus, Sonnet and Haiku 5.5
expose low, medium, high, xhigh and max, with medium as the new-selection default.
Supported adaptive models use a 1M context window, 872k safe input, 800k compaction
threshold and up to 128k output; the native request includes the 1M-context beta.
Opus 5.5 instead defaults to compaction at 300k tokens and Haiku 5.5 at 95k, with the
same 1M/872k/128k context/input/output limits. Workspaces can override each exact model's threshold
under Models → Context & compaction; see [the preference contract](context-compaction.md#workspace-preferences).
Haiku's reviewed comparison rates change strictly above 100,000 prompt tokens
(including cached input): $0.10/$0.50 input/output per million below or at that
boundary, $0.50/$2.50 above it. Five-minute cache writes are 1.25× base input,
one-hour writes 2×, and cache reads 10%, at both tiers. The threshold is not a hard
price guarantee. [Official Haiku specifications](https://platform.claude.com/docs/en/models/haiku-5-5/overview)
and [effort levels](https://platform.claude.com/docs/en/build-with-claude/effort)
were checked on 2026-10-08. Comparison prices never alter debit authority.
Smaller models retain their own output ceiling. Unknown IDs keep conservative
200k context / 168k input / 150k compaction / 32k output and no adaptive thinking.
Registry providers can explicitly declare additional verified model capabilities
and lower request defaults. Native xhigh is never silently downgraded to high;
unsupported effort on a known adaptive model is rejected before network I/O.
Historical models requiring fixed thinking budgets are not enabled through
adaptive-thinking controls. Invalid streams fail closed, incomplete tools
are never executed, and truncated compaction summaries are rejected. The adapter
does not silently retry failed requests or rotate credentials, except that an
organization Anthropic API connection with several keys sends a request refused
for lack of credits again on the session's next key (below).
HTTP error details are read for at most 5 seconds (or the shorter configured
stream idle timeout) and 64 KiB. A stalled or broken diagnostic body does not
hide the HTTP status, request ID or Retry-After header; caller cancellation
interrupts the read.

HTTP and SSE permission failures remain access errors, separate from expired
credentials. A provider `model_access_suspended` rejection reports the validated
UTC suspension deadline when present and stops automatic retry; reconnecting
does not lift a provider suspension. Native `stop_reason: "refusal"` is a terminal
policy rejection even when HTTP is 200 and content is empty. It uses the existing
policy-refusal presentation, never completes an empty successful response, and
never executes tools from refused output. These failures retain the request ID
without persisting arbitrary provider explanation text.

### Several Anthropic API keys for an organization

An organization's Anthropic API connection can hold several API keys, for
example one per Anthropic organization whose credits it uses. The connection's
own key is the first member, unchanged: an organization with one key works
exactly as before, and model ids stay `organization-anthropic/…`. Organization
admins add further keys under Models on the Anthropic API page, or through
`/v1/organizations/:organizationId/model-providers/anthropic/api-keys` (list,
add, rename, remove, and `serve-again`). Adding a key checks it with
Anthropic's free `GET /v1/models` and records the Anthropic organization from
its `anthropic-organization-id` header; no model request is sent. Keys are
stored encrypted on the connection row (`api_key_members`) and never returned.
The connection's own key is replaced or disconnected through the connection;
replacing it gives it a new member id (`primary-v<version>`).

These keys serve only `organization-anthropic/` models. Claude subscription
models (`claude/…`, `organization-claude-subscription/…`) never use them, and
no route ever falls back from one to the other.

Each session keeps one key: the runtime orders the keys by rendezvous hashing
of the session's prompt cache key over the member ids
(`anthropicApiKeyOrder`), and sends with the first key that still serves.
Anthropic's prompt cache, signed thinking and server search results belong to
the key's Anthropic organization, so a session moves only when its key can't
serve it; adding or removing a key moves only the sessions that ranked it
first. Only the `x-api-key` header differs between keys; the request body is
the one the session would send with any key.

When Anthropic refuses a key because its organization can't pay (HTTP 402, a
`billing_error`, a spend-limit error, or HTTP 400 "credit balance is too low"),
the same request goes to the session's next key, and the worker records the
refusal (`api_key_credit_refusals`), so later turns leave that key out. A
refused key stays out of ordinary allocation until an admin chooses **Serve
again**, or a parked turn proves it can serve by completing a real request.
When every key is refused, the first request is not sent and the resulting
`anthropic_api_keys_out_of_credits` refusal parks the turn. On the existing
capacity recheck timer it reads current keys; if they are all still marked
refused, that exact turn may try them in its usual key order. Rate limits and
overload keep their ordinary handling. Nothing buys credits, enables top-ups or
extra usage: each key's spending is governed by its own Anthropic
organization's billing settings.


### Claude subscription request identity

OAuth requests use a pinned Claude Code profile in
`packages/runtime/src/claude-code-identity.ts`. Models default to Claude Code
2.1.285 / Agent SDK 0.3.276. A model that release doesn't support names the
first pinned release that does (Claude Fable 5.2 uses 2.1.321 / Agent SDK
0.3.321 with Stainless SDK 0.128.0). Existing models never move to a newer
release, because the version sits in the billing system block at the start of
every cached prefix. The profile sets `beta=true`, CLI user-agent,
the release's Stainless SDK version, macOS/arm64 and Node v26.3.0 headers, `x-app: cli`, and
the captured v2d dispatch selector. These are compatibility headers, not a
statement about the actual worker runtime. API-key requests do not use this profile.

Subscription setup creates a stable installation device ID and uses an empty
account UUID, the fallback used by Claude Code for inference-only setup tokens.
Both are encrypted with the token; API reads return neither. Existing explicit
account/device bundles remain supported. Registry OAuth providers supply the
same fields through `anthropic.identity`. Never hardcode a user's account IDs into source or borrow
another connection's identity. The worker passes its stable session cache key to
native Claude, preserving session identity across turns and activity retries;
prompt IDs persist through the run's tool loop and client request IDs are fresh.

Billing attribution is a system text block. Its `cc_version` suffix follows the
locally inspected 2.1.285 fingerprint calculation; previous request and prompt
IDs describe this request sequence. **The `cch` checksum is not implemented:** its
algorithm has not been verified. No captured checksum is replayed. A single
user-approved nonstreaming Opus 5.5 probe on 2026-09-30 returned HTTP 200 and the
requested text with this profile and no `cch`. Omission therefore did not prevent
that request; this does not establish a universal requirement or the cause of
the earlier HTTP 429. The profile is not a byte-exact reproduction. Separately,
98 completed captured response streams passed offline adapter replay. A user-requested
full local Opengeni session subsequently completed an SSB population chart with
streaming tool loops, signed thinking, cache reads/writes, and retained PNG/SVG/CSV
artifacts using this profile without `cch`.

The profile enables `claude-code-20250219` and `oauth-2025-04-20`. Thinking requests
also enable interleaved thinking, thinking token counts, effort, and thinking
display updates betas. The profile keeps the adapter's per-model display:
`updates` for models that write progress updates and `summarized` for the others.
One-hour caching adds the extended cache TTL beta;
mid-conversation system messages add their existing beta. Thread, advisor,
inline-tool, context-management, global-cache-scope and fallback-credit flags
are not advertised without those features. Normal agent calls stream; title and
compaction calls remain nonstreaming. The default output ceiling remains 32k,
within the adapter's conservative context budget, rather than copying 128k from
an unrelated request. No live subscription probe is part of these tests.

Mid-conversation system blocks must follow a user and precede an assistant (or
end the request). The adapter groups retained system inputs at that boundary
within each assistant-delimited phase, including after portable compaction;
canonical roles and exact content remain unchanged.

Machine-only system phases after an assistant receive a request-local user-role
transport anchor identifying machine origin and the absence of human input.
It adds no durable history, human intent or authority; system content remains
system-role and stays after the same assistant. Tool pairing still validates
before projection.

HTTP and SSE failures retain
only the provider error envelope's type/message in a UTF-8-bounded 4 KiB
`turn.failed.detail`, plus the bounded provider request ID. Malformed/non-JSON
bodies expose status only. Outgoing requests, arbitrary body fields and headers
are not diagnostics; generic exception text and serialization remain structural.

### Claude subscription usage

Model responses, including quota errors, report observed 5-hour, weekly and optional
model-specific usage windows. The worker saves these through the existing connection
RLS boundary, fenced against credential replacement, without changing credential or
admission versions. Settings reuse the shared usage meters, reset times and refresh
controls. Past reset times invalidate the displayed balance until Claude reports
another reading; missing windows are never shown as zero usage.

Setup tokens have `user:inference` scope. The separate `/api/oauth/usage` endpoint
requires `user:profile`, so inference-only tokens update their readings through model
responses. Browser sign-in requests `user:inference user:profile` using the installed
Claude Code OAuth client and PKCE. Manual refresh reads that endpoint without making model calls; a scope
error retains the readings and disables further unsupported refreshes until the
credential is replaced. Browser sign-in credentials can refresh usage directly.
A read-only quota check runs after sign-in so the connection initially shows
provider readings when available.

Sign-in attempts reuse encrypted, expiring OAuth pending states. They bind the exact
human, browser session, scope and current connection generation. The one-use code
is spent once; a committed connection has a secret-free, generation-fenced replay
receipt. Authority is freshly checked after exchange, before individual account writes.
Organization attempts require organization administration and are not readable from
a shared workspace's runtime scope.

`packages/db/src/subscription-core-claude.ts` binds Claude to the shared core's
credential operations. The core serializes renewal across replicas,
re-reads the captured generation and writes only encrypted token material. Renewal
keeps connection identity, admission/credential generations, access policy and usage
cache. Each physical Claude model request resolves its original binding before
dispatch, including title and compaction requests; replacement credentials are never
lent to an older turn. Missing, disconnected or replaced bindings stop dispatch;
the previously captured token is never used as a fallback. Claude supports multiple independent accounts in workspace, organization and
explicit private user pools. Account rows, naming, primary selection, rotation
settings and access policy reuse the Codex/SuperGrok settings experience. Browser
sign-in discovers the provider account UUID, email and plan; setup tokens remain
inference-only and do not expose profile details. Replacing a token targets one
exact account generation and preserves its access policy.

The worker uses provider-neutral account selection, credential leases and
durable same-turn capacity wait/resume protocol. Quotas and cooldowns apply to
the exact upstream model: an Opus restriction need not block Sonnet. A manual
pin or primary-only pool never silently borrows another subscription. Typed
401 authentication failures permit one serialized rejected-token renewal per
account generation on the accepted turn; persistent authentication failures
require reconnect. Typed 429 refusals record the exact response/token/model
and wait or select another permitted account. Permission, suspension, safety,
validation and ambiguous transport errors never rotate the pool. Tool results
and conversation history remain on the same accepted logical turn.
Catalog loading is offline, so Claude renewal failures do not
block turns using another provider. Invalid refresh grants require sign-in again;
transient failures retain credentials and existing usage readings.

Cached usage reads are available to workspace readers; live refresh requires
connection-management permission. Organization usage follows the existing
organization provider administration boundary. Credentials and identities are
never returned in usage responses.

#### Limit resets, limits and service state

Claude offers some plans limit reset grants. The usage refresh reads
`/api/oauth/usage?cedar_ember=1&skip_spend=1` the way Claude Code does, presenting
its CLI surface (user agent `claude-cli/<version> (external, cli)`): with any other
user agent Claude reports the program ineligible (`surface`) and lists no grants.
Only usage reads and claims present that surface; model requests keep their own
identity, so cached prefixes are unaffected. While the account is at a limit, a
second read (`?at_wall=1&skip_spend=1`) adds the at-limit reset program; its
failure never fails the reading.

Grants are stored with the connection's quota (`providerDetails`, each part
stamped with its observation time, so a model response never erases what a usage
read stored). The usage API returns them as `limitResets` (and `wallReset`), and
the account page lists each grant with its name, the limits it clears, the resets
left, its expiry, and whether it can be used now or why not, in Claude Code's terms.

A claim (`requestSubscriptionCoreClaudeLimitResetClaim`) reads the account's
organization from the OAuth profile and sends
`POST /api/organizations/{organization}/reset_rate_limits` with
`{ program: "cedar_ember", grant_id, request_id }`. The request id is the caller's
idempotency key: Claude settles each id once, so an unsettled claim (`retryable`)
is retried with the same id and can never use two resets. Setup tokens cannot claim
(no `user:profile`).

A `reset` answer is recorded on the stored quota at once: the readings of the
windows it cleared are forgotten, and each exhaustion or cooldown ends whose claim
names only those windows and was observed before the reset. A limit the reset did
not clear, a block without a claim and a later refusal stand. Usage read before the
reset, however late it arrives, is not merged. Every claim that reached Claude is
then followed by a usage read past the refresh throttle. That answer leaves out a
window that has not started again, which in an ordinary reading ends nothing. After
a claim Claude's own reset status in the same answer decides instead: an older block
of a limit it does not list as exhausted ends. This also covers `already_used` and a
claim whose answer was lost, where Claude may have used the grant all the same.
Waiting turns are woken after every settled claim (`reset` or `already_used`), and
after any other whose reading ended a block.

Opengeni never claims a grant on its own. Claude Code itself only offers a reset
to the person at the limit; grants are scarce and expire, and whether one is worth
spending depends on how soon the limit resets anyway, which is a person's call.

The rest of the usage body is decoded too: the `limits` list with each scoped
limit's share of the weekly limit (`weekly_scoped_shares`), paid usage credits, and
the weekly limits of other Claude surfaces (shown for information; they never decide
placement). Usage credits ("extra usage") come from two parts of the body: the
setting, `extra_usage_state` (`enabled`, `disabled`, `not_configured`) in the reset
programs' `event_props`, and the `extra_usage` object (whether the credits can pay
right now, and the month's cap and spend in cents). Opengeni's reads skip spend
reporting as Claude Code's reset check does, and such reads answer
`extra_usage: null` whatever the setting, so a null object is never read as "off":
without the setting the state is unknown. The account rows, the account page, the
pooled-limits card and the organization's Claude heading show when usage credits
are on. Opengeni only reads this state; it never turns usage credits on, buys
credits or changes auto-reload. `seven_day_overage_included`, as model responses name it, is the
weekly Fable limit (the usage endpoint reports the same limit as a scoped `limits`
entry): it limits only Fable models, and a reading of either name ends a block
claimed under the other. From model response headers Opengeni keeps the service
state: fallback availability and percentage, why paid overage is off
(`overage-disabled-reason`), surpassed warning thresholds, upgrade paths,
`retry-after`, and the slow tier and grace zone.

The slow tier and grace zone are reduced service, neither exhaustion nor plain
availability. A response served in the grace zone (not refused) or by the slow tier
blocks nothing but marks the connection constrained until the limit it passed
resets: placement prefers accounts with plain capacity, then constrained ones, then
paid extra credits, and a bound session moves to an account with plain capacity
when one can serve. A refusal because the slow tier's slots are busy rests the
connection as a short rate limit (the slow tier's `retry-after`), not as the weekly
limit. Claude sends these headers only to requests that opt in, which Opengeni's
model requests do not do today.
