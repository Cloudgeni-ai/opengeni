# Decision models

Decision models are a shared category of typed inference, separate from chat and
the conversational model picker. A model judges common input against named
**predicate**, **choice** or **score** questions; it does not write an agent answer.
`@opengeni/decisions` owns the interface and OpenAI/OpenRouter HTTP adapters.
`@opengeni/jev` adapts its existing TypeSafe client to that interface.

Three consumers use it:

- The public [stateless decisions API](model-inference.md) exposes the same typed
  interface to authorized products, using the deployment's configured model.

- Tool discovery judges a candidate list built from keywords and, when an
  embedding model is configured, meaning, then resolves only exact authorized
  candidate identities. Only searches that are nothing but tool names bypass
  inference. Unconfigured, invalid, late or unavailable judgments recover through
  the best-match-first path with the other candidates shown. Cancellation
  propagates. See [tool search](tool-search.md).
- `code_search` uses the same interface for file, passage, symbol and evidence
  judgments. Its existing rubrics, workspace access and session-frozen offering
  remain. It does **not** silently substitute keyword scores after a refusal or
  outage; its existing error/recovery and breaker policy remain.

## Deployment configuration

Configure the shared model explicitly, on API and worker servers:

```dotenv
OPENGENI_DECISION_MODEL_PROVIDER=openrouter
OPENGENI_DECISION_MODEL_ID=typesafe/jev-1.13
OPENGENI_DECISION_MODEL_API_KEY=<server-side credential>
```

This enables paid selection for ambiguous tool searches. Code search also requires
its existing `OPENGENI_CODE_SEARCH_MODE` and workspace/session setting. No paid
model is configured by default. No customer key or subscription is borrowed.
Partial explicit configuration is unavailable; it never falls back to a different
credential. Configure the category as one deployment change.

Public API calls can select a separate deployment-owned category through
`OPENGENI_PUBLIC_DECISION_MODEL_PROVIDER/ID/API_KEY/BASE_URL/AUTH` on the API
process. It uses these same adapters and residency rules without changing tool
discovery or code search. When every public setting is unset, public calls use
the shared category above. An explicit public category is complete and independent;
it never borrows missing credentials or endpoint settings from the shared category.
See [public decision configuration](model-inference.md#authority-funding-and-configuration).

| Provider | Model example | Endpoint | Optional base URL |
| --- | --- | --- | --- |
| `jev` | `jev-latest` (existing client alias) | Existing TypeSafe `/v1/systemone` | `https://api.typesafe.ai` |
| `openai` | `gpt-6-luna` | OpenAI `/v1/decisions` | `https://api.openai.com/v1` |
| `openrouter` | `typesafe/jev-1.13` or `openai/gpt-6-luna-decisions` | OpenRouter `/api/alpha/decisions` | `https://openrouter.ai/api/alpha` |

The override is `OPENGENI_DECISION_MODEL_BASE_URL`; adapters append their endpoint
path. Leave it unset for official endpoints. Model IDs are provider-native IDs,
not IDs resolved through the ordinary chat-model registry. OpenRouter's Decisions
models need not appear in its normal chat `/models` response.

A host that serves the `openai` or `openrouter` decisions API at another path takes
its exact URL in `OPENGENI_DECISION_MODEL_ENDPOINT` instead; the adapter posts there
and appends nothing. It replaces the base URL and does not apply to `jev`, whose
client posts to its own path.

The `openai` and `openrouter` adapters send images passed as
`DecisionOptions.assets` and set `acceptsImages`; the `jev` adapter does not.
The public API refuses images for a model without `acceptsImages` (see
[images](model-inference.md#images)).

### Azure OpenAI

An Azure OpenAI resource serves the same typed endpoint on its v1 API. Use provider
`openai`, the deployment name as the model ID, and the resource's v1 base URL:

```dotenv
OPENGENI_DECISION_MODEL_PROVIDER=openai
OPENGENI_DECISION_MODEL_ID=<deployment name>
OPENGENI_DECISION_MODEL_BASE_URL=https://<resource>.openai.azure.com/openai/v1
OPENGENI_DECISION_MODEL_AUTH=deployment_identity
```

`OPENGENI_DECISION_MODEL_AUTH=deployment_identity` signs each request with a
Microsoft Entra token for the deployment's own identity, so resources with key
sign-in turned off work. The identity is the standard `AZURE_TENANT_ID` and
`AZURE_CLIENT_ID` with `AZURE_FEDERATED_TOKEN_FILE` (a workload identity) or
`AZURE_CLIENT_SECRET`, the same one the deployment's Azure OpenAI chat route can
use, and it needs an Azure OpenAI user role on the resource. Tokens are cached and
renewed before they expire; a rejected token is dropped so the next request signs
in again. Without a usable identity, the decision model is not configured. The
default, `api_key`, sends `OPENGENI_DECISION_MODEL_API_KEY` as before.

### Azure AI Foundry

Azure AI Foundry serves decision models such as `Microsoft-Decision-1.1` on the
`openrouter` decisions API, at the resource's `/providers/microsoft/v1/systemone`
path (its `/openai/v1/decisions` route does not serve them). Use provider
`openrouter`, the deployment name as the model ID and that exact endpoint:

```dotenv
OPENGENI_DECISION_MODEL_PROVIDER=openrouter
OPENGENI_DECISION_MODEL_ID=<deployment name>
OPENGENI_DECISION_MODEL_ENDPOINT=https://<resource>.services.ai.azure.com/providers/microsoft/v1/systemone
OPENGENI_DECISION_MODEL_AUTH=deployment_identity
```

`deployment_identity` works as for Azure OpenAI above (the identity needs the
Cognitive Services User role on the resource); a key in
`OPENGENI_DECISION_MODEL_API_KEY` with the default `api_key` works too. Under
[EU-only inference](eu-only-inference.md), declare the resource's origin for the
`decision_model.openrouter` route in `OPENGENI_SIDE_FEATURE_RESIDENCY_JSON`, for
an EU Data Zone deployment:

```json
{
  "decision_model.openrouter": {
    "endpoint": "https://<resource>.services.ai.azure.com",
    "residency": {
      "geography": "eu",
      "deploymentType": "azure_data_zone",
      "regions": ["<region>"],
      "evidence": {
        "source": "operator_declaration",
        "reference": "<deployment> DataZoneStandard on <resource>",
        "verifiedAt": "<date>"
      }
    }
  }
}
```

Decision models judge on different scales, so the tool search load threshold that
suits one may load too many or too few tools with another. Measure the deployment's
catalog with the [evaluation harness](../scripts/tool-discovery-eval/README.md) and
set `OPENGENI_TOOL_SEARCH_LOAD_THRESHOLD` if it needs its own (see
[tool search](tool-search.md#configuration)).

Give the selector its own deployment rather than sharing one that serves the
agents' own model calls: a tool-search selection with 40 candidates is roughly
10 to 20 thousand input tokens, and a selection slower than 2.5 seconds sends a
second identical request, so its rate limit should be sized for that.

Legacy `OPENGENI_JEV_API_KEY/BASE_URL/MODEL/REQUEST_TIMEOUT_MS` still serve existing
code-search deployments when **no** shared category setting is present. They never
silently enable paid tool discovery. The existing Jev timeout/chunking/retries and
code-search breaker values are unchanged; no new cap, timeout or quota is added.
Embedders can pass a `DecisionModel` as `BuildAgentOptions.toolSearchDecisionModel`
and the same instance as `runCodeSearch({decisionModel, ...})`.

### Spoken stop

A live GPT-Live voice that is asked to be quiet sometimes goes on with its answer,
whatever its instructions say. With `OPENGENI_VOICE_SPOKEN_STOP_MODE` set to
`opt_in` or `default_on`, the client asks the API whether words spoken over
the voice only ask it to be quiet, and mutes the voice itself. The workspace
setting `voiceSpokenStopEnabled` turns it on or off for one workspace. With the
mode `off` (the default) nothing is checked and no API answer changes.

It has its own model, `OPENGENI_VOICE_SPOKEN_STOP_MODEL_PROVIDER/ID/API_KEY/BASE_URL/ENDPOINT/AUTH`,
and never borrows another category: the question and its limit
(`apps/api/src/spoken-stop.ts`) were measured with `gpt-6-luna`. The model must
return probabilities. Measure again on new sentences before changing the model,
the question or the limit. The deployment pays for the checks, one at a time
while someone speaks over the voice, and at most ten words each.

- "Stop" may go on as "stop the job", so the voice is muted when the words are
  complete: GPT-Live ends them with a lone space or full stop, 0.1 to 0.6 seconds
  after the last word. Without that, 1.2 seconds without another word will do.
- The call shows that the voice is muted, with a button that opens it at once
  without the server. A host with its own call controls passes
  `canShowVoiceQuiet` once it shows both; until then its calls are never muted. The person's own mute always wins.
- The voice is heard again for the reply to something else, for an answer,
  question or approval once the old answer has been silent for three seconds, or
  when the connection is replaced.
- It reads how loud the muted voice is where the browser has `AudioContext`.
  While the level can't be read (Safari may refuse it without a recent click, and
  React Native notices silence too late for it to help), time decides: the voice
  is heard again half a second after other words, or for an answer ten seconds
  after the mute, and some of the old answer may be heard.
- Words are judged and forgotten. The metrics carry none:
  `opengeni_realtime_spoken_stop_checks_total`, `_check_seconds`,
  `_mutes_total` by what ended the mute (`button_quick` within five seconds is the
  sign of a wrong one) and `_mute_seconds`.

## Verified boundaries (October 21, 2026)

- **OpenRouter typed endpoint:** live predicate/choice/score probes succeeded for
  both Jev and Luna. Tool-discovery evals ran on returned versions
  `typesafe/jev-1.13-20260917` and `openai/gpt-6-luna-decisions-20261006`.
  Jev was the stronger and cheaper selector on these catalogs; it is the recommended
  optional backend. No-model remains the free default. Measure a deployment's own
  catalog with the [tool search evaluation harness](../scripts/tool-discovery-eval/README.md).
- **Direct TypeSafe:** existing client is reused and mocked end to end; no direct
  key was available for this evaluation. OpenRouter Jev results are not a direct
  TypeSafe latency or billing measurement.
- **Direct OpenAI:** adapter matches the official typed contract and has mocked
  wire tests. No Platform key was available for a live successful call.
- **Codex subscription:** a real saved, unexpired local ChatGPT/Codex login was
  checked in place, not copied from a deployment host. The actual Codex models
  route returned 200 and entitled Luna. Ordinary Codex Responses with Luna returned
  200 and completed (1.62 s in one smoke probe). The same access token sent to
  Platform `/v1/decisions` returned 401, “A valid API key is required.” The correctly
  headed Codex `/backend-api/codex/decisions` request returned JSON 404. Thus ordinary
  Luna through Codex works, but the fast typed endpoint did not work on the tested
  routes. This is not a proof about every deployment account or future endpoint,
  and ordinary Luna prose/JSON judging is not presented as the Decisions API.

No successful live native-tool-search protocol matrix is claimed by these probes.
Native OpenAI/Azure/Codex discovery remains native; SDK replay and wire continuity
tests cover that separate boundary.

## Usage, failures and caches

Usage carries actual returned model/provider, nullable input/output tokens,
successful chunk count, nullable USD and its source. OpenRouter costs are reported
receipts; the direct Jev adapter retains the client's input-cost estimate. Direct
OpenAI cost is unknown unless the caller supplies an explicit estimate rate.
Published input pricing is not substituted for a missing billed receipt. HTTP
adapters record received usage before rejecting malformed answers; failed requests
without receipts have unknown cost, not zero. Partial successful code-search
stages are recorded even when a later stage fails. Historical replay never re-bills
or reruns inference.

`tool_discovery.*` and `code_search.decision_*` are deployment telemetry, **not
customer-credit debits**. The worker does not call model-usage settlement. The
usage-event debit trigger covers knowledge-query embedding events, not these
categories. External hosts may apply their own accounting policy. Code-search
metrics and event names now use `decision` rather than `jev`; update external
dashboards that consume the old names.

HTTP adapters distinguish unavailable/auth/billing/rate-limit/server failures from
rejected requests and never return raw provider bodies to the main agent. They
validate complete typed answers. No endpoint automatically falls back to chat
completions or another account. Selection cannot grant execution authority.

The configured backend does not change model-facing tool descriptions per turn.
Search selections are frozen on their originating call, then disclosed only after
its result. Native hosted search and historical definitions are preserved.
This draft's static prompt/control-schema changes cause one cache-prefix change at
upgrade; later results and catalog changes never rewrite earlier prompt items.

## Sources

- [OpenAI Decisions guide](https://developers.openai.com/api/docs/guides/decisions)
- [OpenRouter Decisions SDK contract](https://openrouter.ai/docs/client-sdks/typescript/sdks/decisions/README.md)
- [OpenRouter OpenAPI](https://openrouter.ai/openapi.json), operation-level server
  and `/api/alpha/decisions` path

The advertised roughly 150 ms / 10× speed claim is not the observed end-to-end
latency of our candidate batches. Use the measured numbers, not that claim, for
configuration decisions.
