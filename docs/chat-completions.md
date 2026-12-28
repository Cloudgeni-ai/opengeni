# Single model calls (Chat Completions)

For the deployment's typed decision model, use the adjacent
[decisions endpoint](model-inference.md); for embeddings, the
[embeddings endpoint](embeddings.md).

Opengeni exposes a stateless, OpenAI-compatible Chat Completions endpoint for
single model calls: one request, one model response, no tools and no agent
loop. It routes the call through the workspace's model catalog, so one client
can reach every connected provider (API keys, gateways, and subscription
accounts) with the same request shape. Anything agentic (tools, multi-step
work, sandboxes, history) uses sessions instead.

## Endpoints

| Route | Purpose |
| --- | --- |
| `POST /v1/workspaces/{workspaceId}/chat/completions` | One model call; JSON or server-sent-event streaming. |
| `GET /v1/workspaces/{workspaceId}/models` | The workspace models the caller may use, in OpenAI list shape. |

Both require a credential with `sessions:create` in the workspace (the same
permission as composer transcription). A stock OpenAI client works when
pointed at the workspace base URL:

```ts
import OpenAI from "openai";

const client = new OpenAI({
  apiKey: process.env.OPENGENI_ACCESS_KEY,
  baseURL: `${process.env.OPENGENI_URL}/v1/workspaces/${workspaceId}`,
});
const completion = await client.chat.completions.create({
  model: "codex/gpt-6-luna",
  messages: [{ role: "user", content: "Translate to Norwegian: good morning" }],
});
```

`model` is a workspace catalog model ID (as returned by `/models`); omit it to
use the workspace default for new work. A model the caller cannot use returns
`404 model_not_found`, exactly like an unknown one.

Each `/models` entry also carries `capabilities`, an Opengeni extension to the
OpenAI list shape, so a client can check at startup what a model accepts:
`input_modalities` (for example `["text", "image"]`; image parts need
`image`) and `structured_output` (whether `response_format: json_schema` is
accepted). Calls that need a capability the model lacks are refused with
`400 unsupported_content` or `400 unsupported_parameter`.

## Supported request

- `messages` with roles `system`, `developer` (treated as system), `user` and
  `assistant`. User messages may contain `text` and `image_url` parts (image
  parts only for models with image input); other roles take text.
- `max_tokens` / `max_completion_tokens`, `temperature`, `top_p`, `stop`,
  `reasoning_effort` (clamped to the model's supported efforts), `verbosity`.
- `response_format: { type: "json_schema", json_schema: { name, schema, strict? } }`
  for models that declare structured output. `text` is accepted as a no-op.
- `stream: true`, with `stream_options.include_usage` for a final usage chunk.
  Its `usage`, like a non-streamed response's, includes `cost` (see Billing).
- `tenantLabel`: optional reporting label (1–256 characters) for the
  [stateless usage event](model-inference.md#stateless-usage-events). It never
  selects a workspace, model or payer and is not sent to the provider. Do not
  put secrets in it.

Some backends do not take every control. The Codex subscription backend
ignores `temperature`, `top_p` and the output-token limits (its request
allowlist drops them, as for agent turns) and honors `json_schema` output on
reviewed GPT-6 models. A provider that cannot apply `stop` refuses it with
`400 unsupported_parameter`.

Refused with `400 unsupported_parameter` naming the parameter: `tools`,
`tool_choice`, `functions`, `function_call`, `web_search_options`, `audio`,
`prediction`, `tool`/`function` messages and assistant `tool_calls`,
`logprobs`/`top_logprobs`, `logit_bias`, non-zero penalties, `n > 1`,
`store: true`, non-text `modalities`, and `response_format: json_object`
(use `json_schema`). Unknown fields are ignored, as OpenAI clients expect.

Errors use the OpenAI error envelope
(`{ "error": { "message", "type", "code", "param" } }`). In a stream, a failure
before the first output chunk is a normal JSON error response; a failure after
output started is sent as an in-band `error` event, and the stream then ends
without `[DONE]`. A client disconnect cancels the upstream request.

A provider can also answer `200` and say inside the answer that it failed or
was aborted, for example with `finish_reason: "error"`. That is returned as an
error too: `429 provider_rate_limited` or `400 provider_rejected_request` when
the failure names that cause, otherwise `502 provider_error`. On a stream,
discard the text already received. Usage the provider reported with such an
answer is billed like any other usage, and OpenAI clients retry `429` and `502`
by default, so set the client's retry limit if a repeated call matters. A
failure the provider sends as a stream error event, or as a failed Responses
answer, is returned as `502 provider_error` and its usage is not billed. An
answer that gives no finish reason, or one Opengeni does not know, is still
returned with `stop`.

## Execution

The API process handles the call directly: no session, turn, Temporal workflow
or sandbox is created, and prompts and outputs are not stored. One shared
runtime function, `runSingleModelCall` (`packages/runtime/src/single-model-call.ts`),
makes the request on whichever wire the model uses (Responses, Chat
Completions, or native Claude Messages). Session title generation uses the same
function.

Workspace and organization model credentials apply exactly as for turns.
Subscription-backed models are supported:

- **Codex:** the call takes a sessionless `completion` operation lease on an
  eligible shared Codex connection and reserves each upstream request against
  it, like transcription. A single call only runs on an account whose included
  usage is known to be available; it never spends paid extra usage, and
  returns `429 subscription_usage_exhausted` when no account qualifies.
- **Claude subscription:** the call uses the workspace's Claude connection
  credential selection, as turns do.
- **SuperGrok:** not offered. SuperGrok runs only on the shared subscription
  core, whose single-call `completion` operation is Codex-only, so `/models`
  omits SuperGrok subscription models and a call naming one returns
  `404 model_not_found`.

An unavailable subscription returns `503 subscription_unavailable` or
`503 subscription_reconnect_required`.

## Billing

- Admission only requires a positive credit balance for credit-billed models;
  it is never sized from `max_tokens`.
- Actual usage is settled once per call, keyed by a server-generated request
  ID (`model_call:{requestId}`), with the same pricing and attribution as turn
  model usage. Subscription and customer-credential calls cost no Opengeni
  credits but still record usage.
- `usage.cost` is what the call charged in Opengeni credits, in US dollars
  (a number, as OpenRouter returns it): `0` for subscription and
  customer-key calls apart from the bring-your-own-key platform fee. It is on
  non-streamed responses and on the final usage chunk of a stream with
  `stream_options.include_usage`. Settlement completes before that response
  or chunk is sent; if it fails, `cost` is left out rather than reported as
  `0`. Agent turns report their cost as `usage.creditsMicros` on the turn's
  terminal event; see [what a turn cost](workspace-integrations.md#what-a-turn-cost).
- There are no endpoint-specific rate limits; provider limits surface as
  `429 provider_rate_limited`.

## Structured outputs that never match

Newer Claude models can stop without an output that matches the requested JSON
schema. The call then returns `502 schema_enforcement_failed` and none of the
partial output. The request itself was valid: retry it a limited number of
times, and make a field optional or nullable when the input may lack its value.
On a stream, discard the text already received.

## Title generation

Session titles are a single call made by the worker with the turn's own
provider route. On a subscription the title stays on the same account:

- Codex subscription turns title with `codex/gpt-6-luna`.
- Claude subscription turns title with Claude Haiku 5.5 on the turn's
  credential.
- Other turns use the configured title model as before.

The title call's `agent.model.usage` event records `purpose: "session-title"`,
so readers can tell it from the turn's own (`main`) calls.

## Code map

| Concern | Source |
| --- | --- |
| Wire parsing and response shapes | `apps/api/src/model-calls/chat-completions.ts` |
| Routes and streaming | `apps/api/src/routes/chat-completions.ts` |
| Model resolution, admission, subscriptions, settlement | `apps/api/src/model-calls/service.ts` |
| Count of answers without a finish reason | `apps/api/src/model-calls/missing-finish-reason-metric.ts` |
| Provider-neutral single call | `packages/runtime/src/single-model-call.ts` |
| Admission and settlement | `packages/core/src/billing/model-call-admission.ts`, `packages/core/src/billing/model-usage-settlement.ts` |
| Title route | `apps/worker/src/activities/agent-turn/session-title.ts` |
