# Embeddings

`POST /v1/workspaces/{workspaceId}/embeddings` is a stateless, OpenAI-compatible
embeddings endpoint on an organization's own OpenAI model or Azure OpenAI
embeddings deployment. It creates no session or turn. For chat models use
[chat completions](chat-completions.md); for typed judgments use
[decisions](model-inference.md).

## Request and response

The request is the OpenAI embeddings request:

| Field | Type | |
| --- | --- | --- |
| `model` | string | An embedding model, `organization-azure-openai/<deployment>` or `organization-openai/<model>`. |
| `input` | string or string[] | 1 to 2,048 non-empty strings. |
| `dimensions` | integer | Optional; forwarded unchanged. |
| `encoding_format` | `"float"` or `"base64"` | Optional; forwarded unchanged (the provider's default is `float`). |
| `tenantLabel` | string | Optional, 1–256 characters, reporting only (as on decisions). |

Other OpenAI fields (such as `user`) are accepted and ignored; nothing but the
fields above reaches the provider. The response is the provider's answer
exactly as it sent it, byte for byte: `object`, `data[]` (one entry per input,
in input order, with `index` and `embedding`), `model` (the model the provider
reported, for Azure the deployment's base model) and `usage`
(`prompt_tokens`, `total_tokens`). Opengeni never parses vectors into numbers
and writes them out again, so they are not rounded, normalized or re-encoded.

```ts
import { OpenGeniClient } from "@opengeni/sdk";

const client = new OpenGeniClient({ baseUrl, apiKey });
const result = await client.embed(workspaceId, {
  model: "organization-azure-openai/text-embedding-3-large",
  input: ["first passage", "second passage"],
  dimensions: 512,
  encoding_format: "float",
  tenantLabel: "customer-42",
}, { signal });
const vectors = result.data.map((entry) => entry.embedding);
```

A stock OpenAI client also works with its base URL set to
`/v1/workspaces/{workspaceId}`. Note that OpenAI's SDK asks for `base64` by
default and decodes it itself; pass `encoding_format: "float"` to receive
arrays of numbers.

## Limits and errors

A request may carry at most 2,048 inputs and 3,000,000 characters in total;
beyond either the answer is 400 `invalid_value` with `param: "input"`, before
any provider call. The providers' own token limits (8,192 tokens per input and
300,000 per request for OpenAI's embedding models) are checked by the provider
and answered as 400 `provider_rejected_request` with its message.

| Status | `code` | When |
| --- | --- | --- |
| 400 | `invalid_value` | The request does not validate. |
| 400 | `model_not_embedding` | The model is a chat model, or not an organization OpenAI or Azure OpenAI model. |
| 400 | `provider_rejected_request` | The provider refused the request (400, 404, 413 or 422), for example an input over its token limit. |
| 404 | `model_not_found` | No such embedding model, it was removed, or the workspace's model policy or the connection's access does not allow it. |
| 422 | `region_restricted` | The workspace is EU-only and the route has no EU record. |
| 429 | `provider_rate_limited` | The provider is rate limiting. Its `retry-after-ms` and `retry-after` headers are passed on. |
| 502 | `provider_error` | Any other provider failure (including 408 and 5xx, with the provider's retry headers when it sent them), a revoked connection, or an answer without one embedding per input. |

Opengeni does not retry: a retried request would be a second billed request.
Clients keep their own retry budget and honour the passed-on headers.

## Models

An organization owner or admin adds the embeddings model or deployment in
Organization settings › Models: open OpenAI or Azure OpenAI, choose
**Embeddings** above the add field, and enter the model id or deployment name.
That saves an organization custom model with `kind: "embedding"`, the same as
this signed-in request:

```http
POST /v1/organizations/{organizationId}/model-providers/azure_openai/custom-models
{ "operationId": "<uuid>", "upstreamModelId": "<deployment name>", "kind": "embedding" }
```

The upstream id is the exact Azure deployment name (or OpenAI model id). Before
saving, the API checks it with a one-word embeddings request using the
organization's key or Microsoft Entra ID sign-in, and prices it from the base
model Azure reports (for example `text-embedding-3-large`). Only OpenAI and
Azure OpenAI accept `kind: "embedding"`; other providers answer 422. Embedding
models are never offered to agents, chat completions or model pickers, and a
chat model is refused by this endpoint.

Calls go to `<resource>/openai/v1/embeddings` (Azure's v1 route, with the
deployment name as `model`) or `https://api.openai.com/v1/embeddings`, signed
like the organization's chat models: Azure's `api-key` header, an Entra bearer
token, or OpenAI's bearer key. A missing or revoked connection fails closed and
never falls back to the deployment's own credentials.

## Authority, funding and usage

The same API key and `sessions:create` authority as chat completions apply,
and every call is API use. Calls are admitted, metered and settled like a chat
completion on the same organization model: the organization's provider account
pays, no Opengeni credits are charged, and usage (input tokens) is recorded per
call with a list-price estimate when the model's price is known, under a
server-generated request id. `tenantLabel` is recorded with the usage, as on
decisions; it never selects a workspace or payer.
Read the [stateless usage snapshot](model-inference.md#stateless-usage-events)
on `model.cost`, not the deployment token-cap counter.
