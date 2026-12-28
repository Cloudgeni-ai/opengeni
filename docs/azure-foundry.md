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

The console's Azure OpenAI connection accepts any of them, and a Target URI
also fills in the deployment name. The API takes the resource endpoint only:
any of the three hosts, bare, with `/openai/v1`, or (on the Foundry host) with
a project path. It refuses other paths and query strings, so a Target URI is
not accepted there. Both store the endpoint as
`https://RESOURCE.openai.azure.com/openai/v1`, which is the host Microsoft
documents for the v1 API, and every request goes to that host. The resource's
deployments, keys and role assignments are the same on every host.

**Private endpoints.** Because requests go to `RESOURCE.openai.azure.com`, a
resource reached through a private endpoint needs that name to resolve to the
private address: link the `privatelink.openai.azure.com` private DNS zone to
the network the API and workers run in. An Azure AI Foundry (AI Services)
private endpoint registers its address in three zones
(`privatelink.cognitiveservices.azure.com`, `privatelink.openai.azure.com` and
`privatelink.services.ai.azure.com`); linking only the Cognitive Services or
Foundry zone is not enough, because the `openai.azure.com` name then resolves
to the public address and a resource with public access off answers 403.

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

To limit which resources the identity may be used for, list them by resource
name (the `RESOURCE` in `RESOURCE.openai.azure.com`):

```dotenv
OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ALLOWED_RESOURCES=contoso-ai,contoso-ai-eu
```

Saving a connection that uses the identity for any other resource is refused,
and an existing connection to a resource no longer listed stops working (it
never falls back to another credential). To allow every resource the identity
can reach, set `*`: any organization admin can then type any resource name and
spend against every resource the identity holds a role on.

The API and workers refuse to start while the identity is on and this setting
is missing, unless `OPENGENI_PRODUCT_ACCESS_MODE=local` (one organization,
where unset means `*`). When upgrading an install that never set it, set the
resource names before you upgrade. Releases before this check refuse `*`, so
set `*` together with the new release and remove it if you go back.

If the managed identity endpoint answers that the identity does not exist
(a wrong `AZURE_CLIENT_ID`, or a host without that identity), saving fails with
a message to check the deployment's configuration, and agent runs fail as
unavailable instead of being retried. That is an answer of 400, 401 or 403. A
timeout, 404 (the instance metadata service answers 404 while it updates), 429
or 5xx is temporary and retried.

**Keep sandboxes away from the identity.** On an Azure VM, any process that
can reach the instance metadata endpoint (`169.254.169.254`) can get tokens
for every role the VM's identity holds. Docker and local sandboxes run agent
commands on the same host, so block the metadata endpoint on **every**
network attached to sandbox containers before you turn on managed identity.
Opengeni checks this: while it signs in with `managed_identity`, it tries the
endpoint from inside every Docker sandbox after its networks are attached and
before any agent command, and refuses the sandbox if it answers. The error
names the rule to add; nothing else about the install stops working. A rule
that rejects answers the check at once, one that drops adds two seconds to
each new sandbox.

Sandbox containers start on Docker's default bridge (`docker0`), and
`OPENGENI_DOCKER_NETWORK` attaches them to one more network (`bun run dev`
sets it to the Compose project's network). A rule in Docker's `DOCKER-USER`
chain for a host whose sandboxes use only the default bridge:

```bash
# Single-bridge example: covers docker0 only.
sudo iptables -I DOCKER-USER -i docker0 -d 169.254.169.254 -j REJECT
```

Add the same rule for the bridge interface of each other network sandboxes
join (`docker network inspect <network>` shows it, usually `br-<id>`). If the
API and workers also run in Docker on that host, don't share a network with
the sandboxes, or the rule that blocks the sandboxes blocks them too. Make
the rules persistent the way your distribution saves iptables rules, and
check them from inside a sandbox started with the deployment's real
configuration: `curl -s -m 5 -H Metadata:true
"http://169.254.169.254/metadata/instance?api-version=2021-02-01"` should
fail. The resource allowlist above limits what organizations can configure; it
does not keep sandbox code away from the host's identity. With the
`local` sandbox backend, commands run as host processes and cannot be fenced
this way, so use Docker or a remote sandbox backend (such as Modal) on a host
whose identity holds roles. The API and workers themselves must still reach
the metadata endpoint. Keep the identity's roles to the minimum: **Cognitive
Services OpenAI User** on the resources Opengeni uses, nothing broader.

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
