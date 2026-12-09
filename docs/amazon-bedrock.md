# Amazon Bedrock

A self-hosted Opengeni can run Claude and Amazon Ergo on Amazon Bedrock in your own AWS account,
with credentials from the pod's AWS identity and no stored keys. Model traffic
goes from the worker to `bedrock-runtime` in the region you choose, or to your
VPC endpoint.

Opengeni sends the native Anthropic Messages format to Bedrock's
`/anthropic/v1/messages` route and signs each request with AWS Signature
Version 4. The Messages transport is the one used for Anthropic's API
([Native Claude Messages](./model-providers.md#native-claude-messages)), so
tool calls, adaptive thinking, prompt caching, images and streaming behave
the same way.

Amazon Ergo 1.0 runs on Bedrock's OpenAI-compatible
`/openai/v1/chat/completions` route with the same signing, credentials and
attribution. Opengeni sends it the Chat Completions format it uses for other
OpenAI-compatible providers ([model providers](./model-providers.md)). In the
model list it is a second provider, `bedrock-chat`, next to Claude's
`bedrock`; both are labelled Amazon Bedrock.

## Configure

| Variable | Meaning |
| --- | --- |
| `OPENGENI_BEDROCK_REGION` | Turns Bedrock on, for example `eu-west-1`. Requests, discovery and STS use this region. |
| `OPENGENI_BEDROCK_ENDPOINT_URL` | Optional `https://` `bedrock-runtime` endpoint, such as a VPC interface endpoint URL. |
| `OPENGENI_BEDROCK_MODELS` | Optional comma-separated inference profile ids (`eu.anthropic.claude-opus-5-5`, `global.anthropic.claude-sonnet-5-5`), model ids or inference-profile ARNs, including application inference profiles. `<application profile ARN>=<profile id>` names the model an application profile copies, for when discovery is off. |
| `OPENGENI_BEDROCK_MODEL_DISCOVERY` | `false` turns model discovery off. On by default. |
| `OPENGENI_BEDROCK_ATTRIBUTION_ROLE_ARN` | Optional per-user cost attribution (see below). |

Models are offered as `bedrock/<profile id>`, or `bedrock/application-inference-profile/<id>`
for an application profile. With discovery on, Opengeni lists the Claude models the
account offers in the region at startup and every 15 minutes
(`ListInferenceProfiles`, `ListFoundationModels`): system inference profiles
(`global.` and the region's geography), on-demand models and application
inference profiles. Discovery lists Claude models Opengeni has a native profile
for, and Amazon Ergo's `global.amazon.ergo-1.0` and `us.amazon.ergo-1.0`
profiles (Bedrock offers Ergo on no other profile or in-Region id);
`OPENGENI_BEDROCK_MODELS` adds other Claude ids. A listed model can still be refused
if IAM or model access does not allow it.

For a Bedrock-only deployment, set the default and the allowed list to Bedrock
models. No OpenAI key is needed then; with any other allowed model (or no
allowed list, which means the built-in OpenAI models) it still is:

```sh
OPENGENI_BEDROCK_REGION=eu-west-1
OPENGENI_OPENAI_MODEL=bedrock/eu.anthropic.claude-opus-5-5
OPENGENI_OPENAI_ALLOWED_MODELS=bedrock/eu.anthropic.claude-opus-5-5,bedrock/eu.anthropic.claude-sonnet-5-5
```

A `bedrock/<profile id>` default works without listing it in
`OPENGENI_BEDROCK_MODELS`. Workspace and organization model access policy
applies to Bedrock models like any other deployment model.

When `OPENGENI_OPENAI_ALLOWED_MODELS` names any `bedrock/` model, it bounds
what discovery adds: people can choose only the Bedrock models it names, the
default and the ids in `OPENGENI_BEDROCK_MODELS`. Discovery then only supplies
application profile names and the models they copy. Without a `bedrock/` entry
in the allowed list, every model discovery finds is offered.

## AWS identity on EKS

Credentials come from the AWS SDK default chain, in its order: environment
variables, shared config and profile (including SSO), web identity (IRSA),
container credentials (EKS Pod Identity, ECS task role) and the EC2 instance
role. The SDK refreshes temporary credentials before they expire, so long
sessions keep working. The API and worker pods use the chart's one service
account (`serviceAccount` in `deploy/helm/opengeni/values.yaml`).

Configured Bedrock models are selectable in the model picker without a prior
identity check. Credentials are fetched when a request is sent, so a pod that
cannot get them fails that turn with "Amazon Bedrock could not get AWS
credentials for this deployment (…)", and IAM or model-access refusals show
Bedrock's error.

- **IRSA:** create an IAM role trusted by the cluster's OIDC provider for
  `system:serviceaccount:<namespace>:<service account>` and set
  `serviceAccount.annotations."eks.amazonaws.com/role-arn"` to its ARN.
  The chart sets `AWS_ROLE_SESSION_NAME` to the release's full name
  (`opengeni` for a release called `opengeni`, `prod-opengeni` for one called
  `prod`), so the pod role's calls show in CloudTrail and CUR as one
  principal, `assumed-role/<pod role>/<release full name>`. Without it the AWS SDK
  names each session `aws-sdk-js-session-<time>` and picks a new name at every
  credential refresh. Set `config.AWS_ROLE_SESSION_NAME` to choose another
  name, or to `""` to leave it unset. Per-user attribution (below) names its
  own sessions and is not affected.
- **EKS Pod Identity:** install the Pod Identity Agent add-on and create a
  pod identity association for the namespace and service account. No
  annotation is needed.

The pod role needs this policy. Cross-region profiles run in several regions,
so the foundation-model resources use a wildcard region:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "InvokeClaude",
      "Effect": "Allow",
      "Action": ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
      "Resource": [
        "arn:aws:bedrock:*::foundation-model/anthropic.claude-*",
        "arn:aws:bedrock:*:<account id>:inference-profile/*anthropic.claude-*",
        "arn:aws:bedrock:*:<account id>:application-inference-profile/*"
      ]
    },
    {
      "Sid": "InvokeErgo",
      "Effect": "Allow",
      "Action": ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
      "Resource": [
        "arn:aws:bedrock:*::foundation-model/amazon.ergo-1.0",
        "arn:aws:bedrock:*:<account id>:inference-profile/*amazon.ergo-1.0"
      ]
    },
    {
      "Sid": "ListModels",
      "Effect": "Allow",
      "Action": ["bedrock:ListInferenceProfiles", "bedrock:ListFoundationModels"],
      "Resource": "*"
    }
  ]
}
```

Without the `ListModels` statement, discovery fails (logged as a warning) and
only `OPENGENI_BEDROCK_MODELS` and a `bedrock/` default are offered. An
application profile is offered only once its base model is known, from
discovery or from `<ARN>=<profile id>` in `OPENGENI_BEDROCK_MODELS`, so it is
always priced. An application profile used as the default or an allowed model
must name its base this way, so it is offered even when discovery fails. Anthropic models also need model access for the account (the
Anthropic use-case form and model agreement in the Bedrock console).

Anthropic models on Bedrock are sold through AWS Marketplace. The first call
to each model subscribes the account to it. A role that can't subscribe gets
`AccessDenied` ("not authorized to perform the required AWS Marketplace
actions"); such failed calls show in CloudTrail but not in CUR.

The simplest fix is to have an administrator call each model once (for
example in the Bedrock console playground) before people use it. To let
Opengeni subscribe on first use instead, grant the Marketplace actions to the
role that makes the first call: the pod role, or the attribution role when
per-user attribution is on. The subscription completes in the background, so
calls can still fail with `AccessDenied` for a while after the first one.

```json
{
  "Sid": "SubscribeToModels",
  "Effect": "Allow",
  "Action": [
    "aws-marketplace:ViewSubscriptions",
    "aws-marketplace:Subscribe",
    "aws-marketplace:Unsubscribe"
  ],
  "Resource": "*"
}
```

## Private networking

Create interface VPC endpoints for `com.amazonaws.<region>.bedrock-runtime`
(model calls), `com.amazonaws.<region>.bedrock` (discovery) and
`com.amazonaws.<region>.sts` (IRSA and attribution). With private DNS on, the
standard hostnames resolve to the endpoints and nothing else is needed. Without
private DNS, set `OPENGENI_BEDROCK_ENDPOINT_URL` to the runtime endpoint URL;
discovery and STS always use the standard regional hostnames, so turn discovery
off and list models in `OPENGENI_BEDROCK_MODELS` in that case.

## Per-user cost attribution

AWS records the caller of each Bedrock request in CUR 2.0's
`line_item_iam_principal` column when the data export includes **Include caller
identity (IAM principal) allocation data**. For an assumed role it is the session
ARN, including the session name
([AWS](https://aws.amazon.com/blogs/aws-cloud-financial-management/track-amazon-bedrock-costs-by-caller-identity-with-iam-based-cost-allocation/)).

With `OPENGENI_BEDROCK_ATTRIBUTION_ROLE_ARN` set, the worker and API assume that
role from the pod role for each person and sign their requests with it, so each
request shows as
`arn:aws:sts::<account id>:assumed-role/<role name>/og-user-<user id>-<hash>`.
The session name is `og-`, the person's stable Opengeni user id (`auth_users.id`
in the Opengeni database) and a short hash, never their email; an id too long
for STS's 64-character limit is replaced by a digest of it. Sessions last an
hour (the role-chaining limit) and are renewed before they
expire. Everything a person started is attributed to them: their agent turns
(including context compaction), the chat titles those turns generate, and
model calls they make through the API, including an agent's calls during
their turn. Work started by no person (such as scheduled runs without an
initiating human, or calls with an API key or service account) uses the pod
role. Converse `requestMetadata` is not used: it reaches invocation logs, not
CUR.

The attribution role carries the same `InvokeClaude` and `InvokeErgo`
statements as above. Its
trust policy lets the pod role assume it:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::<account id>:role/<pod role>" },
      "Action": "sts:AssumeRole",
      "Condition": { "StringLike": { "sts:RoleSessionName": "og-*" } }
    }
  ]
}
```

The pod role also needs `sts:AssumeRole` on the attribution role. If assuming it
fails or STS does not answer within 10 seconds, that person's request fails
with the role name and STS error; it does not fall back to the pod role.

### Reading the costs in CUR

- **Create the export with caller identity.** Billing and Cost Management Data
  Exports run in `us-east-1`. Choose CUR 2.0 and turn on **Include caller
  identity (IAM principal) allocation data** (`INCLUDE_IAM_PRINCIPAL_DATA`)
  when you create the export: it cannot be added later, so an existing export
  without it needs a new one. The first files can take most of a day to arrive.
- **The month is filled in.** An export created mid-month backfills that whole
  billing period, with caller identity from the 1st. AWS has no caller-identity
  data before 8 April 2026.
- **Claude is billed as AWS Marketplace software, not `AmazonBedrock`.**
  `line_item_product_code` is a Marketplace product code, the description reads
  `AWS Marketplace software usage|<region>|Output Tokens - Standard`, and usage
  types look like `EU-MP:EU_output_tokens_standard-Units`, priced per million
  tokens. Filtering on `line_item_product_code = 'AmazonBedrock'` finds no Claude
  usage. Filter on the principal instead; there is one line per usage type
  (input, output, cache read, cache write) per person per day. Match the
  attribution role's ARN, not just `og-user-`, so a pod-role session name that
  happens to contain it isn't counted as a person. In Athena (on Redshift, use
  `LEFT(line_item_iam_principal, <prefix length>) = '<prefix>'` instead of
  `starts_with`):

  ```sql
  SELECT line_item_iam_principal, line_item_usage_type,
         SUM(line_item_usage_amount) AS million_tokens,
         SUM(line_item_unblended_cost) AS cost
  FROM <your CUR 2.0 table>
  WHERE billing_period = '2026-12'
    AND starts_with(line_item_iam_principal,
      'arn:aws:sts::<account id>:assumed-role/<attribution role>/og-user-')
  GROUP BY 1, 2 ORDER BY cost DESC
  ```

- **Names come from the Opengeni database.** The `<user id>` in
  `og-user-<user id>-<hash>` is `auth_users.id`, so
  `SELECT id, name, email FROM auth_users` gives the person behind each
  principal.
- **Usage nobody started** (scheduled runs without an initiating person, API
  keys, service accounts) shows under the pod role. On EKS with IRSA that is
  `assumed-role/<pod role>/<release full name>` (see
  [AWS identity on EKS](#aws-identity-on-eks)); group by role to include it
  whatever its session name.

## Amazon Ergo prompt caching

Bedrock caches Ergo's prompt prefix when a request asks for explicit caching
(`prompt_cache_options: {"mode": "explicit"}`) and marks content parts with
`prompt_cache_breakpoint: {"mode": "explicit"}`; explicit mode without a
marker caches nothing. Opengeni adds both, at the places it marks for Claude:
the system prompt, the end of the previous request's conversation and the
newest message. Entries last at least 30 minutes, are kept per region, and need
at least 1,024 tokens. Cache reads and writes come back in
`usage.prompt_tokens_details` (`cached_tokens`, `cache_write_tokens`) and are
billed at their own rates.

If Bedrock refuses the markers, the request is sent once more with only the
system prompt's marker, then with no cache fields, and that model keeps the
reduced form for an hour. A request that sets its own `prompt_cache_options`
or markers is sent unchanged.

## Prices, usage and residency

Usage is recorded at Bedrock's rate for the route: Anthropic's list price for
`global.` profiles, 10% more for geographic profiles (`eu.`, `us.`, …) and
in-Region model ids, and the rate of the profile an application profile copies.
Amazon Ergo 1.0 costs, per million tokens, $1 input, $3 output, $0.03 cache
reads and $1.25 cache writes on the global profile, and 10% more on the US
profile. It always reasons (`low` to `max`, default `medium`; reasoning is
billed as output), takes text only, and has a 1M-token context and 131,072
output tokens.
`OPENGENI_MODEL_PRICING_JSON` overrides a price by product id, for example
for negotiated rates. Residency follows the profile: `eu.` profiles and EU
in-Region models are EU, `global.` profiles are global
([EU-only inference](./eu-only-inference.md)). An application profile is
unknown unless it copies a global profile.

## Not supported

- Models other than Claude and Amazon Ergo. Bedrock's Converse API is not used,
  and other models on the Chat Completions route are not offered until their
  limits and prices are reviewed, so Llama, Nova, Mistral and other vendors
  cannot be selected.
- Anthropic's server-side web search. Bedrock does not offer it; Opengeni's own
  web search tool still works when a web search provider is configured.
- AWS access keys or Bedrock API keys entered in Settings → Models. Bedrock is a
  deployment route that uses the pod's AWS identity.
- Batch inference, provisioned throughput and Bedrock Guardrails.
- Anthropic beta features Bedrock does not accept. If Bedrock refuses a beta
  flag, the request is sent once more without the flags its error names (all
  of them if it names none), and that model leaves them out for an hour.
- AWS China regions (`cn-*`).
