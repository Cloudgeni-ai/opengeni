# EU-only inference

EU-only inference keeps every model call for an organization's workspaces on
routes that process data in the EU. It is enforced on the server and fails
closed. This page is the canonical home for the residency record, the setting
and its enforcement points; other docs link here.

"EU" follows GDPR: EEA processing counts the same as EU processing, so a
provider's EU data zone (Azure Data Zone EU, Bedrock `eu.` inference profiles)
qualifies even when it can include Norway or Switzerland.

## Residency record

Every model route carries a `ModelResidencyV1` record
(`packages/contracts/src/model-residency.ts`), resolved onto
`ConfiguredModel.residency` in `packages/config`:

| Field | Meaning |
| --- | --- |
| `geography` | `eu`, `us`, `global`, `other` or `unknown` |
| `deploymentType` | `azure_regional`, `azure_data_zone`, `azure_global`, `bedrock_regional`, `bedrock_geo_profile`, `bedrock_global_profile`, `gateway`, `subscription`, `provider_default`, `self_hosted` or `unknown` |
| `regions` | Provider regions where the endpoint or processing lives, when known |
| `evidence` | `source` (`operator_declaration`, `provider_documentation`, `provider_api`, `built_in_rule`, `admin_declaration`, `none`), a `reference` to check, and `verifiedAt` |

Rules:

- EU status comes only from this record (`isEuResidency`), never from a model
  id, label or provider name. A route without a record is `unknown`, and
  unknown is never EU.
- An `eu` claim needs an evidence source other than `none` with a reference,
  and one of the deployment types that can be EU: `azure_regional`,
  `azure_data_zone`, `bedrock_regional`, `bedrock_geo_profile`,
  `provider_default` or `self_hosted`. Gateways, subscriptions, global routing,
  `unknown` and any type added later can never be EU.
- An Azure or Bedrock `eu` claim must list its regions, and every region must
  be on the code-owned EEA (plus Switzerland) list for that cloud
  (`EU_AZURE_REGIONS`, `EU_AWS_REGIONS`). The United Kingdom is not in the EEA.
- An `eu` claim must also fit its route (`modelResidencyRouteProblems`): a
  Bedrock upstream id with a non-EU inference profile prefix (`us.`,
  `us-gov.`, `apac.`, `jp.`, `au.`, `ca.`, `global.`, any case), a
  `bedrock_geo_profile` whose id does not start with `eu.`, an endpoint on a
  known global host (`NON_EU_MODEL_HOSTS`, exact host match ignoring a
  trailing dot), or a deployment-path endpoint (`.../deployments/{name}`,
  Azure's form) whose deployment is not the model's upstream id is wrong. Such
  an endpoint runs its deployment whatever model the request names, so only
  that one model can be EU on it; this includes the built-in Azure provider
  configured with `OPENGENI_AZURE_OPENAI_ENDPOINT` and
  `OPENGENI_AZURE_OPENAI_DEPLOYMENT` and no base URL. Every resolver, including built-in models, treats
  such a claim as unknown. The path is read the way the provider reads it
  (`modelEndpointDeployment`): segments percent-decoded, empty segments
  dropped, `deployments` in any case. A deployment path whose name can't be
  read is never EU. Once a segment holds or hides `deployments` (in any case,
  percent-encoded, or inside a longer segment), the name and every later
  segment must be plain `[A-Za-z0-9._-]+` and not `.` or `..`, with no second
  marker; anything else (a missing name, `..%2F`, `%5C`, `;`, `deployments;`)
  is unknown.
  `OPENGENI_MODEL_PROVIDERS_JSON`,
  `OPENGENI_BUILTIN_MODEL_RESIDENCY_JSON` and the catalog upsert refuse it; a
  stored database document is never refused for it, so a later release that
  adds a host or prefix cannot take the catalog down. Names only ever reject a
  claim, never grant one.
- Operators declare residency only on deployment registry providers
  (`kind` `api-key` or `anonymous`), in `OPENGENI_MODEL_PROVIDERS_JSON` or the
  database catalog's `registryProviders`: `residency` on the provider applies to
  its models, and `residency` on a model overrides it. Operator evidence is
  `operator_declaration` or `provider_documentation`.
- Residency is part of the transport. In database catalog mode the host
  `OPENGENI_MODEL_PROVIDERS_JSON` entry that owns an `api-key` provider's
  endpoint supplies its residency. The database document must make the same
  claim (geography, deployment type and regions) for each model; evidence and
  dates come from the host, so re-verifying never needs a database change. A
  one-sided or different claim makes that provider's routes unknown (and logs
  a warning once) without failing the rest of the catalog; the catalog upsert
  refuses it. For `anonymous`
  providers the database document owns the endpoint and its residency.
- Each built-in OpenAI or Azure model is its own deployment, so
  `OPENGENI_BUILTIN_MODEL_RESIDENCY_JSON` maps model ids to declarations
  (`{"gpt-eu": {...}}`). An undeclared built-in model uses the rule below, and
  a key that is not a configured built-in model logs a warning at startup (in
  code catalog mode, where the environment lists the built-in models).
- Every other provider kind uses a code-owned rule with `built_in_rule`
  evidence and cannot declare its own: Codex, SuperGrok and Claude
  subscriptions, the Anthropic API, OpenAI API keys (`api.openai.com`), Vercel
  AI Gateway and OpenRouter are not EU; Opper and customer Azure OpenAI
  connections are unknown. The built-in Azure provider without a declaration is
  unknown, because GlobalStandard deployments may process in any Azure region.
- A declared record's geography, deployment type and regions (sorted and
  deduplicated) are part of the model's definition version, so moving a route
  fails accepted turns instead of silently moving them. Re-verifying evidence
  does not change the digest. Built-in rules and undeclared routes do not
  change existing digests. Enforcement checks `isEuResidency` on the live
  record at every call and never relies on a matching definition version.
- Clients receive `ClientModel.residency` without the evidence reference, which
  may name internal resources.

Declaration example (a registry provider in the deployment catalog):

```json
{
  "id": "azure-eu",
  "api": "responses",
  "wireProfile": "azure-openai",
  "baseUrl": "https://example-neu.openai.azure.com/openai/v1",
  "residency": {
    "geography": "eu",
    "deploymentType": "azure_data_zone",
    "regions": ["swedencentral"],
    "evidence": {
      "source": "operator_declaration",
      "reference": "Deployment gpt-eu on example-neu, sku DataZoneStandard",
      "verifiedAt": "2026-10-26"
    }
  },
  "models": [{ "id": "azure-eu/gpt-eu", "upstreamModelId": "gpt-eu" }]
}
```

On an Azure OpenAI route the declared `deploymentType` also sets the price of
a model priced from a catalogue rate: `azure_data_zone` with `geography` `eu`
or `us` pays Azure's Data Zone Standard rate, `azure_global` and an undeclared
type pay the Global Standard catalogue rate, and `azure_regional` has no
verified rate, so it needs an explicit price. See
[What OpenAI, Azure OpenAI and endpoint models you connect cost](model-providers.md#what-openai-azure-openai-and-endpoint-models-you-connect-cost).

## Enforcement

The setting is read per workspace with `isWorkspaceEuOnly` (today it follows
the organization). When a workspace is EU-only, every model call must run on an
EU route, and nothing falls back to a route that is not EU.

- **Settings.** `settingsWithModelProviderCredentials`, the overlay every run,
  title, model call and compaction uses, reads the setting in the same
  transaction as its provider inputs and sets `requiredModelGeography: "eu"`
  on the run's settings before any overlay that resolves a route
  (`settingsWithInferenceResidency` does the same on its own). It is per-run
  only and never read from the environment. A failed read throws.
- **Resolution.** `resolveTurnModel` refuses a route whose live residency
  record is not EU, and refuses an unlisted model instead of using the legacy
  built-in client. The built-in fallback binding in `MultiProviderModelProvider`
  checks the built-in model's record the same way.
- **Transport.** Every provider adapter (OpenAI and Azure Responses and Chat,
  Anthropic Messages, Codex, SuperGrok, gateways) sends through
  `instrumentedModelFetch`, which checks each request before it is sent:
  - A client built from EU settings carries the requirement, so it refuses any
    request whose provider and request-body model are not an EU route
    (`euModelRoutes`), wherever it is used. When the URL calls a deployment by
    path (`/openai/deployments/{name}/`), that deployment must be an EU route
    too, because the provider runs it rather than the body's model; one
    whose name can't be read is refused. Clients for EU and other settings
    are never shared through the client cache.
  - The body's model is read from the object an SDK request body encodes, so
    a request is never buffered for the check; only other stream bodies are
    read from a copy.
  - The run's context (`withInferenceResidency`) adds the same check for
    clients built before the setting was known. A worker turn starts with an
    unresolved context that refuses every request until the claim binds it,
    and an EU context never widens again. A nested context applies on top of
    the contexts around it: their requirements combine, and it refuses while
    any of them is unresolved.
  - Other provider requests (images, audio, files) are refused under EU unless
    they are `GET` or `HEAD` reads such as model lists, with or without a
    body. Side features check their own routes before calling.
  - A refusal is final. The OpenAI SDK does not retry it and surfaces the
    typed error itself, not a connection error.
- **Worker.** Each attempt reads the setting again right after its claim and
  before any model call (`settingsWithTurnInferenceResidency`), so a setting
  turned on after the claim still applies. The narrowed settings replace the
  claim's for the rest of the attempt: resolution, run settings and every
  client built from them carry the requirement. A turn whose route is not EU
  fails once with `region_restricted`, not retryable, however an SDK wrapped
  the refusal. A turn already running keeps its route until its next attempt;
  the transport check still applies to every request it sends.
- **API.** The model-call API returns `422` with code `region_restricted`.

A refusal is `InferenceRegionRestrictedError` (code `region_restricted`), whose
message says the model is not supported in EU.

## Content between workspaces

Content from an EU-only workspace reaches another Opengeni workspace only when
that workspace is EU-only too: agents reading or messaging chats in another
workspace, and Opengeni's own MCP endpoints added to a workspace as a remote
MCP server, are refused with `422 region_restricted` otherwise, and fail
closed. EU-only covers Opengeni's own inference and content moving between
Opengeni workspaces. It does not cover outside agents an organization connects
itself (organization MCP clients, API keys, desktop clients): an
organization's API key handed to an agent and used directly, including inside
another Opengeni workspace's sandbox or behind a relay, counts as connecting an
outside agent and stays allowed. Saving that key as an MCP credential in a
workspace is checked both ways and refused when either side's EU-only content
may not reach the other. Details and enforcement points are in
[organization-tenancy.md](organization-tenancy.md).

## Recorded region

Every agent-session model call that writes a model-call fact (turn responses,
the aggregate billing fallback, compaction and session titles) records where
the route that served it processes data. Side-feature calls (decision models,
transcription, embeddings, web search and the standalone model-call API) record
it on `usage_events.processing_residency` instead (#6221). The worker resolves
the record from the route that actually served the call (the resolved
`ConfiguredModel.residency`, or `builtinModelResidency` for the built-in
fallback), never from a name, and stores its claim
(`ModelCallProcessingResidencyV1`: `geography`, `deploymentType`, `regions`,
never evidence) on the call's `model_call_facts.processing_residency` and its
durable `agent.model.usage` event as `processingResidency`. The independent
title freezes its accepted route's record in its request; a title whose route
was never resolved records `unknown`, not the turn's record. Facts rebuilt from
usage events keep the event's value. A new call whose route has no readable
record is recorded as `unknown`; null means only that the call was recorded
before calls carried one (migration 1030). A stored `eu` claim reads back as
`eu` only under the same rules as the route record (an EU-capable deployment
type and, for Azure and Bedrock, EU regions only); anything else reads as
`unknown`. Insights calls expose each call's `processingGeography`; it is
undefined in responses from servers older than this release.

## Side features

Every server feature that sends content to a model or AI provider outside the
chat model has its own routes, each with a residency record from the same
`ModelResidencyV1` types (`SIDE_FEATURE_ROUTES` in
`packages/config/src/side-feature-residency.ts`). A route's id names an
integration, never a region, and is never read for EU status.

- **Code-owned rules** cover providers with no EU option Opengeni can select:
  hosted provider search (OpenAI, Azure, Anthropic, SuperGrok `x_search`),
  SaaS search APIs (TinyFish, Parallel, Perplexity, Exa, Tavily, Brave),
  OpenAI hosted image generation, Vercel AI Gateway (images, video, live
  voice), the Codex and SuperGrok subscriptions, ElevenLabs, OpenAI
  transcription and OpenAI Realtime live transcripts, and the Jev decision
  model. None is EU.
- **Host-and-model rules** cover providers whose residency host lists the
  models it serves there: GPT-Live on the OpenAI API
  (`realtime_voice.openai_live`, the deployment's key or a workspace's own)
  is EU only on `eu.api.openai.com` and only for models OpenAI lists for
  `/v1/live/sessions` there (`residencyRegions` in
  `packages/config/src/realtime-model-capabilities.ts`; as of 2026-12-19
  `gpt-live-1` and `gpt-live-1.1`, not `gpt-live-1.2`). `api.openai.com` is
  US. When OpenAI lists another model there, the deployment sets
  `OPENGENI_GPT_LIVE_RESIDENCY_JSON` (model id to its listed regions, for
  example `{"gpt-live-1.2":["eu","us"]}`); a named model's list replaces the
  built-in one, so no release is needed. Boot rejects unknown models and
  regions. Operators cannot declare another host. See
  `docs/design/realtime-model-capabilities.md`.
- **Operator declarations** cover routes a deployment can place in the EU:
  Firecrawl, Jina and SearXNG search (self-hosted), Azure Live voice, Azure
  OpenAI and Azure Speech transcription, Azure OpenAI Realtime live
  transcripts (`transcription.azure-openai-realtime`, declared separately
  from batch transcription), Amazon Transcribe and its streaming live
  transcripts (`transcription.aws-transcribe` and
  `transcription.aws-transcribe-streaming`, see `docs/amazon-transcribe.md`),
  the Knowledge embedding endpoint, and
  a decision model on the OpenAI or OpenRouter decisions API at the
  operator's own endpoint (an Azure OpenAI or Azure AI Foundry resource:
  `decision_model.openai` or `decision_model.openrouter`). Each declaration describes one
  endpoint: it applies only when the call sends to that same origin, so a
  changed base URL, an Azure resource other than the declared one, or a
  missing endpoint is unknown. One Azure resource can hold an EU Data Zone
  deployment and a global one, so the Azure deployment routes
  (`realtime_voice.azure_live`, `realtime_voice.azure_live_1_2`,
  `transcription.azure-openai` and
  `transcription.azure-openai-realtime`) also name the `deployment`: the
  declaration applies only when the call names that same deployment
  (`OPENGENI_AZURE_LIVE_DEPLOYMENT`, `OPENGENI_AZURE_LIVE_1_2_DEPLOYMENT`,
  `OPENGENI_VOICE_INPUT_AZURE_DEPLOYMENT`). GPT Live 1 and 1.2 are declared
  separately, because one version can be in the EU while the other isn't.
  The check reads the configured deployment, never a model in the request
  body or a `?deployment=` query. These routes append their own path, so
  their endpoint (configured and declared) must be the bare resource URL: one
  with a path, query or `/deployments/` segment is unknown, and such a
  declaration logs a warning once. Without a matching declaration a route is
  unknown, so not EU. `OPENGENI_SIDE_FEATURE_RESIDENCY_JSON` maps route ids to
  `{ endpoint, deployment?, residency }` and is validated at boot; it rejects
  unknown routes, routes with a code-owned rule, non-http(s) endpoints and
  vendor default hosts. A missing deployment never stops the service: an Azure
  deployment route declared without a plain `[A-Za-z0-9._-]+` deployment
  boots, logs a warning once and stays unknown (EU-only workspaces see
  `region_restricted`), and a `deployment` on any other route is ignored with
  a warning:

  ```json
  {
    "web_search.searxng": {
      "endpoint": "https://search.internal.example",
      "residency": {
        "geography": "eu",
        "deploymentType": "self_hosted",
        "regions": ["fsn1"],
        "evidence": {
          "source": "operator_declaration",
          "reference": "SearXNG on the deployment's own host",
          "verifiedAt": "2026-10-26"
        }
      }
    }
  }
  ```

- **Vendor default hosts** of declarable routes keep a code-owned rule and
  cannot be declared: `api.openai.com` (US; an OpenAI decision model or
  embedder without a base URL sends there), `openrouter.ai` (global; an
  OpenRouter decision model without an endpoint sends there), `s.jina.ai`,
  `r.jina.ai` and `api.firecrawl.dev` (unknown).

Under EU (`settings.requiredModelGeography === "eu"` in a turn, or the
workspace's EU-only setting for work outside a turn), a side-feature call runs
only on a route whose record is EU for the endpoint it calls. The check runs
before any byte is sent (`assertSideFeatureRoute`, and `sideFeatureRouteFetch`,
which checks each request's own URL), refuses with
`InferenceRegionRestrictedError` (`region_restricted`), and never falls back to
another route. An unresolved run context, or a workspace whose EU-only setting
cannot be read, refuses too.

Provider-hosted tools run on the provider's own services, not on the model
route (Azure web search uses Grounding with Bing, outside the geo boundary).
Under EU the model transport therefore admits only tools Opengeni executes
itself, even on an EU model route: `function`, `custom`, `local_shell`,
`apply_patch`, `computer*`, Anthropic `bash_*`, `text_editor_*` and
`memory_*`, `tool_search` with `execution: "client"`, `shell` with no or a
local environment, `namespace` when every nested tool passes, and untyped
entries with `name` and `input_schema`. Every other entry, including types
added later, is refused unless its route's record is EU. Non-empty
`web_search_options`, `search_parameters`, `mcp_servers`, `plugins` and
`data_sources` body keys are refused too.

| Feature | Under EU |
| --- | --- |
| Session titles | Use the chat model's route checks (see Enforcement). |
| Meeting summaries | An ordinary chat on a subscription model. In an EU-only workspace only a model whose route is EU is chosen, before any session exists; with none, nothing starts (`region_restricted`). |
| Image generation | Off: no route is EU. The tool is not offered and refuses if called. |
| Video generation | Off. Funding options report "Not supported in EU"; the video Skill is hidden. |
| Web search | Hosted search is off. Provider search keeps only declared-EU providers, and failover skips the rest. Self-hosted SearXNG with a declaration stays on. |
| Live voice | Only a declared-EU Azure Live deployment. Admission refuses others with `422 region_restricted`; nothing substitutes another model. |
| Voice input and transcription | Only declared-EU Azure OpenAI, Azure Speech or Amazon Transcribe. Dictation fallback stays on EU providers; recordings and uploads are refused otherwise. The local diarizer stays on. |
| Live transcripts | The client connects to the provider with a secret the server mints, past the transport guard, so the mint itself is refused (`422 region_restricted`) unless the provider's live route is declared EU. Only Azure OpenAI Realtime and Amazon Transcribe streaming can be; OpenAI Realtime and ElevenLabs are refused. |
| Knowledge embeddings | Only a declared-EU embedding endpoint. Otherwise search falls back to keyword (`fallbackReason: "region_restricted"`) and indexing waits. The local deterministic embedder stays on. |
| Code search and tool routing | Only a declared-EU decision model endpoint. Otherwise code search is off and tool routing uses local ranking. |
| Site viewer conversations | Only EU models, for the model and its fallback. |
| Document parsing | Local OCR; no model call. |

### Availability

Clients read one list from `GET /v1/config/client?workspaceId=`:
`inferenceFeatures[]` holds `{ id, available, unavailableReason }` for
`web_search`, `image_generation`, `video_generation`, `realtime_voice`,
`voice_input`, `meeting_transcription`, `live_transcription`,
`knowledge_embeddings` and
`code_search`, with `unavailableReason: "region_restricted"` when the
deployment has a route for the feature but EU-only inference allows none of
them. A feature with no route here at all is `available: false` with
`unavailableReason: null`, so clients don't show it as an EU limit (media
and live voice always count as having one, since a person can connect a
subscription). The answer follows the routes the deployment is configured
to use (its search providers, embedder, decision model, voice and
transcription endpoints), so a declaration for an unused provider changes
nothing. Outside EU every entry is available; whether a feature is
configured is reported where it always was. Existing lists carry the same code: model
availability `reason: "region_restricted"` (client config and the workspace
model catalog), realtime catalog `unavailableCode`, recording models
`unavailableReason` (an entry keeps only the capabilities its region allows;
with none left it stays listed, switched off; `liveTranscript` is false when
every live route is refused, so recorders don't start one), video funding options `unavailableCode` (beside the
"Not supported in EU" `unavailableReason`), and agent capabilities `code`
(beside `reason`). Agents are not offered tools that are switched off, and the
session's effective tools omit them.

## In the app

- **Organization settings > Security & data** shows **EU-only inference** to
  every member. Owners and admins turn it on. Turning it off is offered only
  when the API answers `canTurnOff` (an owner or admin in a browser) and asks
  for confirmation first. A stale version (`409`) reloads the setting; while
  the deployment does not take changes yet (`503`) the app says so.
  Turning it off needs a recent sign-in: on `403` with
  `SIGN_IN_METHOD_REAUTHENTICATION_REQUIRED` the confirmation shows the
  server's message and offers **Sign in again** (the browser-account sign-in
  window, or sign out and back in), then **Turn off** again.
- Every model picker shows a model whose availability reason is
  `region_restricted` as **Not supported in EU** and does not let it be chosen.
- When a deployment lists the same model under one name more than once in a
  picker group (for example an EU route next to another route), each twin
  whose residency record names its geography shows it in brackets
  (**GPT-6.1 Sol (EU)**), and twins in the same place show their connection's
  name instead. `list_models` names such twins the same way for the agent.
- A feature reported with `region_restricted` (from `inferenceFeatures`, agent
  capabilities, live voice, transcription and live transcript models and
  errors, video funding) shows **Not supported in EU** and is switched off.
  Surfaces read the reason
  through one helper, `inferenceFeatureRestriction` / `regionRestrictedText` in
  `@opengeni/react`.
  A feature with no route at all (`unavailableReason: null`) keeps its usual
  unavailable state (hidden or off) and never says EU. When every voice model
  is `region_restricted`, live voice stays visible, switched off; with no voice
  model configured it is hidden as before. Fast code search shows when the
  deployment offers it or when `code_search` is `region_restricted`.
- The app reads these lists for the open workspace
  (`GET /v1/config/client?workspaceId=`), again when the workspace changes,
  when the window regains focus and after the setting changes.
- Names and labels never decide residency: a catalog label that says EU proves
  nothing, and the picker's **(EU)** comes only from the residency record.

### Recording the region

Usage events for side-feature calls (web search, live voice, transcription,
embeddings, decision models, credit-funded image generation) and for the
standalone model-call API (`/v1/chat/completions`, which has no model call
fact) record `processing_residency`: the route's geography, deployment type
and regions, never its evidence. A route whose record cannot be read is
recorded as unknown. The claim is the model-call fact's
(`modelCallProcessingResidency`, `ModelCallProcessingResidencyV1`), so the
same eu rules apply.
