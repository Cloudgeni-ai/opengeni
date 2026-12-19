# Azure OpenAI and Azure AI Foundry on a self-hosted install

This guide is for operators who run Opengeni on Azure (a virtual machine or
AKS) and want agents to use models from their own Azure OpenAI or Azure AI
Foundry resource. It says which route to use for which model, how to sign in
without keys, and what to set. The reference for every route is
[Model and provider architecture](model-providers.md); this page only connects
the pieces for Azure.

## Pick a route

| What you want to use                                                                                                         | Route                                                                                                                                   | Signs in with                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| One deployment's Azure OpenAI models for the whole install                                                                   | Built-in provider (`OPENGENI_OPENAI_PROVIDER=azure`)                                                                                    | A key, or keyless with `OPENGENI_AZURE_OPENAI_AUTH_MODE`                                              |
| Azure OpenAI deployments (GPT and other models that support the Responses API) that an organization connects in the console | Organization **Azure OpenAI** connection (Models → Connect provider → Azure OpenAI)                                                     | A key, the organization's Entra app, or the install's own identity                                    |
| Other Foundry models (Mistral, Llama, DeepSeek, Grok and others) over Chat Completions                                       | **Custom endpoint** (OpenAI-compatible) pointed at the resource's v1 API or its model inference endpoint                                | A key, sent as an `api-key` header                                                                    |

The Azure OpenAI routes call the resource's
[Azure OpenAI v1 API](https://learn.microsoft.com/en-us/azure/ai-foundry/openai/api-version-lifecycle)
(`https://RESOURCE.openai.azure.com/openai/v1`) with the Responses API, so use
them for models that serve Responses. A custom endpoint uses Chat Completions
by default, which every Foundry chat model serves.

## Endpoints Azure shows

One Azure AI Foundry or Azure OpenAI resource has several addresses that share
its name:

- `https://RESOURCE.openai.azure.com` (the Azure OpenAI endpoint)
- `https://RESOURCE.cognitiveservices.azure.com` (the Cognitive Services endpoint)
- `https://RESOURCE.services.ai.azure.com` (the Foundry endpoint, also shown
  with a project path such as `/api/projects/PROJECT`)
- a deployment's Target URI, such as
  `https://RESOURCE.cognitiveservices.azure.com/openai/deployments/NAME/chat/completions?api-version=…`

The Azure OpenAI connection accepts any of them. The console and the API read
each one as `https://RESOURCE.openai.azure.com/openai/v1`, which is the host
Microsoft documents for the v1 API; a Target URI also fills in the deployment
name. The resource's deployments, keys and role assignments are the same on
every host.

## Sign in without keys: managed identity

On an Azure VM, VM scale set or AKS node pool with a managed identity, the
install can sign in to the resource as that identity. Give the identity the
**Cognitive Services OpenAI User** role on the Azure OpenAI or Foundry
resource (Access control (IAM) → Add role assignment). Opengeni requests
tokens for `https://cognitiveservices.azure.com/.default`.

For the **built-in provider**, set on the API and both workers:

```dotenv
OPENGENI_OPENAI_PROVIDER=azure
OPENGENI_AZURE_OPENAI_BASE_URL=https://RESOURCE.openai.azure.com/openai/v1
OPENGENI_AZURE_OPENAI_AUTH_MODE=managed_identity
# Only for a user-assigned identity; omit for the system-assigned one.
AZURE_CLIENT_ID=USER_ASSIGNED_IDENTITY_CLIENT_ID
OPENGENI_OPENAI_MODEL=your-deployment-name
```

For **organization Azure OpenAI connections** that sign in as the install's
own identity, set:

```dotenv
OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED=true
OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_AUTH=managed_identity
# Only for a user-assigned identity; omit for the system-assigned one.
AZURE_CLIENT_ID=USER_ASSIGNED_IDENTITY_CLIENT_ID
```

An organization admin then picks **This deployment's identity** when
connecting Azure OpenAI. Saving signs in once and refuses the connection if
the identity can't get a token. Leave `OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_AUTH`
unset to use AKS workload identity or an app registration instead
(`AZURE_TENANT_ID` and `AZURE_CLIENT_ID` with `AZURE_FEDERATED_TOKEN_FILE` or
`AZURE_CLIENT_SECRET`). Opengeni uses exactly the identity you choose: it never
tries the other one when the chosen one fails. On an install that serves
several organizations, every organization that picks this option signs in as
the same identity, so turn it on only where that is intended.

On AKS, the managed identity a pod reaches through the node's instance
metadata endpoint is the node pool's kubelet identity, which is user-assigned:
set `AZURE_CLIENT_ID` to its client ID and give it the role. Every pod on
those nodes can then use the role, so workload identity (one identity per
service account) is the narrower choice on a shared cluster, and the one to
use if your cluster blocks pods from the metadata endpoint.

## Other Foundry models through a custom endpoint

Connect a custom endpoint from **Models → Connect provider → Custom endpoint**
(for one workspace, or for the organization):

- **Base URL**: `https://RESOURCE.openai.azure.com/openai/v1` (or the same
  path on `RESOURCE.services.ai.azure.com`). Microsoft documents that the v1
  API serves Chat Completions for models from other providers too.
- **API key**: a key from the resource's Keys and Endpoint page.
- **Send the key as**: **api-key header**. Azure documents the `api-key`
  header for key sign-in.
- **API version**: leave it empty for the v1 API, which takes none.
- **Model ID**: the deployment name.
- **API format**: Chat Completions.

Foundry's older model inference endpoint
(`https://RESOURCE.services.ai.azure.com/models`) works the same way, with an
**API version** that its API reference asks for (for example
`2024-05-01-preview`; check Microsoft's reference for the current one). Over
the API, these are `authHeader: "api_key_header"` and `apiVersion` on the
custom endpoint (see
[A workspace's own OpenAI-compatible endpoint](model-providers.md#a-workspaces-own-openai-compatible-endpoint)).

A custom endpoint signs in only with a key: keyless sign-in is not available
there. Its requests are DNS-pinned to public addresses and refuse redirects,
so an Azure resource behind a private endpoint needs
`OPENGENI_MODEL_ENDPOINTS_ALLOW_PRIVATE_NETWORK_TARGETS=true` on a self-hosted
install.

## What it costs

Usage of every route on this page is billed to your Azure subscription and
uses no Opengeni credits. How Opengeni prices a connected model for its usage
reports (a catalogue model's list rate, your own rate, or unknown) is in
[What OpenAI, Azure OpenAI and endpoint models you connect cost](model-providers.md#what-openai-azure-openai-and-endpoint-models-you-connect-cost).
