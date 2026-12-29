# Stateless typed decisions

`POST /v1/workspaces/{workspaceId}/decisions` uses the deployment's configured
public decision model, or its shared decision model when no public override is set.
It creates no session, turn, checkpoint or turn audit. There is
no chat fallback and no caller-selected model or provider credential.

## SDK

```ts
import { OpenGeniClient } from "@opengeni/sdk";

const client = new OpenGeniClient({ baseUrl, apiKey });
const result = await client.decide(platformWorkspaceId, {
  tenantLabel: "customer-42",
  input: { text: "Please send the invoice." },
  questions: {
    billing: { type: "predicate", instructions: "Is this about billing?" },
    category: {
      type: "choice", instructions: "Pick the best category",
      criteria: { sales: "A new purchase", support: "Help with an existing purchase" },
    },
    urgency: { type: "score", instructions: "How urgent?", criteria: ["Low", "High"] },
  },
}, { signal });

const answer = result.answers.billing;
if (answer.type === "refusal") console.log(answer.reason);
else console.log(answer.probability);
console.log(result.id, result.model, result.usage);
```

Predicates return a probability from zero to one; choices return an allowed key;
scores return a value on the zero-based criteria scale. Every answer can instead be a typed
refusal. The existing provider adapter validates all answers. A malformed answer
fails the request, but any usage already reported by the provider is retained.
The SDK does not silently retry a failed decision call.

## Images

Questions can be about pictures. Send each image once in `assets`, under a name,
and write that name where the image belongs: in `input`, or in a question's
`instructions` or `criteria`. Predicate, choice and score questions are unchanged.

```ts
const result = await client.decide(platformWorkspaceId, {
  input: "A photo from the site walk: image:frame",
  assets: {
    frame: { type: "image", format: "jpeg", dataBase64: jpegBase64 },
  },
  questions: {
    ladder: {
      type: "predicate",
      instructions: "Is a ladder visible in the photo?",
      criteria: { true: "A ladder is visible", false: "No ladder is visible" },
    },
  },
});
```

- An asset is `{ type: "image", format: "jpeg" | "png", dataBase64 }`, where
  `dataBase64` is the whole file in standard base64 without a `data:` prefix. Its
  first bytes must match the format.
- Names are 1–64 letters, digits, `.`, `_` or `-`. Every asset must be referred
  to: a name that appears nowhere in `input` or the questions is refused, as the
  providers do.
- Each image may be up to 4 MiB and a request's images up to 12 MiB in total,
  decoded (about 16 MiB as base64). That fits within the API's ordinary 32 MiB
  request body limit, so the route needs no larger one.
- Image input is billed by the provider as input tokens. It appears in
  `usage.inputTokens` and settles exactly like text-only calls, with the same
  `tenantLabel`.

The OpenAI and OpenRouter-shaped adapters accept images, which covers OpenAI,
Azure OpenAI, OpenRouter and Azure AI Foundry decision models. OpenRouter-shaped
endpoints receive the `assets` map as is and resolve each name where it is
written. OpenAI-shaped endpoints receive the input as a user message whose text is
followed by each image as a data-URL part, introduced by a text part holding its
name. When the configured decision model cannot read images (the direct Jev
client), a request with assets fails before any provider call with 400
`invalid_request_error`, code `unsupported_parameter` and `param: "assets"`.
An endpoint that rejects images for a particular model answers like any other
provider rejection (502). Invalid assets fail with 400 `invalid_value` and a
`param` naming the asset field, such as `assets.frame.dataBase64`.

## Authority, funding and configuration

The same API key and `sessions:create` authority as chat completions apply.
The workspace and account come from the authenticated grant, not from a label.
API-key authentication is reused within a request; revocation, expiry and scope
are rechecked on each new request, as on chat completions.

The product should call as itself in a platform workspace. Deployment credentials
pay the upstream provider. Decision calls bypass agent allowance admission and
do not debit customer credits; an exhausted customer allowance does not block
them. An optional `tenantLabel` (1–256 characters) is reporting-only: it neither
selects a customer workspace nor changes the payer. It is returned in the answer
and on the platform's usage events (`listUsageEvents`). Do not put secrets in it.

Configure the API process using the existing [decision-model settings](decision-models.md),
also used by worker code search and tool discovery. To select a different model
for product calls without changing agent decisions, set the public category:

```dotenv
OPENGENI_PUBLIC_DECISION_MODEL_PROVIDER=openrouter
OPENGENI_PUBLIC_DECISION_MODEL_ID=typesafe/jev-1.13
OPENGENI_PUBLIC_DECISION_MODEL_API_KEY=<server-side credential>
```

Optional `OPENGENI_PUBLIC_DECISION_MODEL_BASE_URL`,
`OPENGENI_PUBLIC_DECISION_MODEL_ENDPOINT` and
`OPENGENI_PUBLIC_DECISION_MODEL_AUTH` have the same provider, endpoint and
authentication semantics as the shared category, including Azure `deployment_identity`.
Leave **all** public settings unset to retain the shared model. Setting any public
field selects that category as a whole: it never inherits an agent key, base URL
or authentication mode. Partial/missing configuration returns 503. The default
auth mode for an explicit public category is `api_key`. No per-request model
selection is exposed, and `tenantLabel` does not route calls.

Workspace/deployment EU-only requirements and the existing
side-feature endpoint residency checks run before dispatch. Provider failures
are sanitized; rate limiting returns 429 and other decision failures return 502.

## Usage and receipt durability

The response and usage receipts identify the answering provider/model reported by
the adapter (the configured model when the provider omits it), alongside validated
answers, a server-generated request ID, and provider usage.
Unknown token counts/costs remain `null`, not zero.
Reported and estimated cost sources stay distinct. Existing canonical settlement
records token usage, a zero-credit `model.cost`, and (when known) provider cost
as `model.provider_cost` or `model.estimated_provider_cost` in USD micros.
It never borrows a conversational model's price for an unpriced decision.

Receipt writes run off the response path. Failed writes retry only database
settlement using the same idempotency identity; they never repeat the provider
call. Normal server shutdown drains pending writes. In-process composition hosts
must drain `routeDeps.decisions.flushUsage()` before closing their database.
Abrupt process loss before persistence can lose a queued receipt: this is not a
durable exactly-once queue. The response usage remains available to the caller.

## Stateless usage events

For new chat completions, embeddings and decisions, count the `model.cost`
events with `modelCall` in the billing usage feed (`billing:read`). Each
`sourceResourceId` identifies one response. Group by `tenantLabel` (optional),
`modelCall.kind` and `modelCall.model`. The event's `quantity` is still the
model credit charge in USD micros, often zero. A separate platform fee may
apply. The `modelCall` fields are reporting only:

- `inputTokens`, `outputTokens`, `totalTokens`, `cachedTokens`, `cacheWriteTokens`
  and `reasoningTokens` are normalized counts. Missing counts are null.
- `providerCostMicros` is the provider's reported amount (`costSource`:
  `provider-reported`) or the deployment's price estimate at settlement
  (`estimate`), in USD micros. Both are null when unknown. An estimate is
  not an invoice. Do not add the separate decision provider-cost event again.

`model.tokens` continues to count only usage subject to the deployment token
cap. Older events have no snapshot; their original token counts and prices
cannot be inferred from a zero charge. The recent billing endpoint returns
at most 100 events, not a full historical export.

The same snapshot covers calls Opengeni makes on its own and dictation:

- Each embeddings request Opengeni sends to index Knowledge, embed a Knowledge
  query or rank tools for tool search is one `model.cost` with quantity 0,
  `modelCall.kind` `embedding` and `modelCall.purpose` `knowledge_indexing`,
  `knowledge_search` or `tool_search`, recorded for the workspace the work was
  for. A call split into several provider requests (at most 64 texts each)
  records each request, so the count matches the provider's request count.
  Nothing is charged; `providerCostMicros` is the deployment's configured
  price, else the reviewed list rate of the embedding model at the deployment
  type its route records (OpenAI's own host, or an Azure global or Data Zone
  deployment), else null.
- Each speech-to-text (dictation) call is one `model.cost` with
  `sourceResourceType` `voice_transcription` and `modelCall.kind`
  `transcription`. `modelCall.model` is `<provider>/<model>`;
  `audioMilliseconds` is the length the provider measured, else the length the
  server sent; token counts are set when the provider reports tokens. A charged
  call's quantity is its credit charge; a call nobody is charged for (credit
  billing off, or the workspace's own key or subscription) records quantity 0.
- Each meeting transcript version is one such `model.cost`, with
  `sourceResourceId` `<recording>:<version>` naming the meeting. A charged one
  is its credit receipt. One nobody is charged for records quantity 0, the
  audio actually sent to the model as `audioMilliseconds` and the version's
  estimated provider cost (null for a model without a price). A retried
  version records once.
- A decision served by an Azure resource is recorded as `azure-openai/<model>`
  (`*.openai.azure.com`, `*.cognitiveservices.azure.com`) or
  `azure-ai-foundry/<model>` (`*.services.ai.azure.com`), whichever decisions
  API it speaks. The decision response's `model` still names that API.

## Latency verification

The opt-in API test measures end-to-end HTTP time minus provider time, with a real
API key, the full router, migrated PostgreSQL, residency reads and receipt writes.
The controlled HTTP provider simulates 265/484 ms responses; no paid inference is
used. It measures decisions and the unchanged chat-completions path separately,
after ten warmups and over 120 serial samples each. It is a local-stack overhead
measurement, not a production network or concurrency guarantee.

On November 7, 2026, the local serial run measured decision overhead of 8.1 ms
median / 13.7 ms p95, versus 28.2 ms / 37.9 ms for unchanged chat completions.
Provider time was 265.1 ms / 484.1 ms for decisions; total time was 273.3 ms /
492.0 ms. Fresh per-request key checks remained enabled: request-local caching
already met the overhead target without caching revoked authority across requests.

```sh
OPENGENI_TEST_PG_URL=postgres://... OPENGENI_REQUIRE_REAL_DB=1 \
OPENGENI_BENCH_DECISIONS=1 bun test apps/api/test/decisions-postgres.test.ts
```
