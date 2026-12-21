# @opengeni/network

## 6.61.1

## 6.61.0

### Patch Changes

- e78588c: OpenAI-compatible endpoints (workspace and organization) take two optional request options: `authHeader` (`authorization_bearer`, the default, or `api_key_header` to send the key as `api-key`) and `apiVersion` (a validated `api-version` query parameter on every request). Both are additive; an endpoint without them behaves as before. Migration 2080 adds the two nullable organization endpoint columns.

  The Azure OpenAI connection accepts the resource endpoints Azure AI Foundry shows (`RESOURCE.cognitiveservices.azure.com`, `RESOURCE.services.ai.azure.com`, optionally with a project path) and stores them as the resource's v1 endpoint. A Foundry inference base URL ending in `/models` keeps that path.

  Organization Azure OpenAI accounts can sign in with the host's managed identity: `OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_AUTH=managed_identity` (user-assigned through `AZURE_CLIENT_ID`, system-assigned otherwise). There is no fallback to another credential, and startup refuses the setting without `OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED=true`. `OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ALLOWED_RESOURCES` limits the deployment's identity to named Azure OpenAI resources, checked on save and on every request. A managed identity endpoint that refuses the identity (400, 401 or 403, such as a wrong `AZURE_CLIENT_ID`; a 404 stays temporary because the instance metadata service answers 404 while it updates) is now a non-retryable rejection: setup answers 422 and runs fail as unavailable instead of being retried.

## 6.60.0

## 6.59.1

## 6.59.0

## 6.58.0

### Minor Changes

- 7dcc7cc: Model provider HTTP calls now share one warm, multiplexed HTTP/2 connection per provider origin on Bun (`modelProviderFetch` and `withModelProviderConnections` in `@opengeni/network`). A cheap unauthenticated `HEAD /` keeps a recently used connection open across quiet spells shorter than the shortest provider idle cutoff, so the first call after a pause no longer pays a new TCP and TLS handshake. Origins that do not negotiate HTTP/2 fall back to pooled HTTP/1.1 before any request byte is sent. Request bodies, headers, streaming, cancellation, retries and error responses are unchanged. `OPENGENI_MODEL_PROVIDER_HTTP2_ENABLED=false` sends every provider call over pooled HTTP/1.1.

## 6.57.0

### Patch Changes

- f1a565d: Two transient failures before the first model call no longer leave a message unanswered. A database login refused with 28P01 (invalid password, as during an app-role password rotation) now retries the turn with backoff instead of parking the session until someone acts or failing the turn. One failed lookup of the internal tools address (`OPENGENI_MCP_INTERNAL_URL`) is looked up again with a short bounded backoff instead of failing the turn; a persistent failure still fails as before. Both orchestrator engines get both fixes.

## 6.56.1

## 6.56.0

## 6.55.1

## 6.55.0

## 6.54.0

## 6.53.1

## 6.53.0

## 6.52.0

## 6.51.1

## 6.51.0

## 6.50.0

## 6.49.0

### Minor Changes

- 566b2c2: Google Vertex AI can be connected under Models, for a workspace or the whole organization, so Gemini usage is billed to a Google Cloud project and draws on its credits. Connect provider has a Google Vertex AI step that takes a service account key file, the project and the region. It is saved as an OpenAI-compatible endpoint at the project's Vertex AI address; the key file is stored encrypted and never sent anywhere, Opengeni exchanges it with Google for short-lived access tokens and signs each request with one. A key file is accepted only for a Vertex AI address, and a Vertex AI address only with a key file. Gemini models on Vertex AI accept images, are recorded with implicit prompt caching, and start with the low, medium and high reasoning levels (medium by default). Output token counts now include thinking tokens for Chat Completions servers that report them outside the completion count, as Vertex AI does.

### Patch Changes

- af6bda6: Azure Blob object storage can sign in with an Entra identity instead of Shared Key. Set `OPENGENI_OBJECT_STORAGE_AZURE_AUTH` to `deployment_identity` (workload identity federated token or client secret from `AZURE_TENANT_ID`/`AZURE_CLIENT_ID`) or `managed_identity` (system- or user-assigned managed identity) together with `OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME`. Server-side blob calls then use a bearer token for `https://storage.azure.com/.default`, and every presigned upload and download URL is a user-delegation SAS signed with a cached user delegation key that is refreshed an hour before it expires and always outlives the SAS it signs. With the account's Shared Key access disabled, attachments, uploads, downloads, artifact and site paths and sandbox materialization keep working. `shared_key` stays the default and is unchanged; a mode that cannot work fails at startup with a configuration error naming what is missing.
- 30c013a: A model response stream now counts as progressing only when an event carries model output: a content delta (text, reasoning, tool-call arguments), a finished output item, a partial image, the end of the response, or untyped data such as a chat-completion chunk. Status, structural (`response.output_item.added`, part added or done) and unknown event types keep only the silence bound alive. Before, every event except seven keepalive names counted as progress, so a wedged Codex WebSocket response that kept sending such events ran until the 30-minute whole-request deadline instead of failing after the 10-minute progress bound. Codex HTTP SSE still keeps only the silence bound. Every stream timeout now records what the stream sent (event and progress counts, the latest event type, and the time since progress), and the worker logs each failed or timed-out model request (`model request did not complete`) under the attempt's hashed `correlationId`, with reviewed public fields for the timeout class, transport and stream counts.

## 6.48.0

### Patch Changes

- 01ca9c3: A pooled database connection no longer keeps alive the async context of the query that opened it or last used it. On Bun, a socket's handlers and a timer's callback capture the async context active when they are created. A connection opened or re-armed inside an agent turn therefore pinned that turn's whole per-turn state (model request bodies, tool results, the model-context snapshot cache) until the connection retired, up to the pool's maximum lifetime. Under session churn this showed up as a turns worker whose post-GC heap and external memory kept rising. Connections now open their sockets and arm their idle, lifetime and reconnect timers outside the caller's context; query results still resume in the caller's context.

  `undiciFetch` and the pinned request adapter likewise dispatch outside the caller's context, so a keep-alive socket pooled by Undici's global dispatcher no longer pins the caller that opened it.

- 062843d: `ws` is now 8.23.0 (was 8.21.1), which fixes GHSA-37g9-w4hg-h9qr: a peer could exhaust memory by making `ws` queue automatic pong replies without limit.

## 6.47.0

## 6.46.1

## 6.46.0

## 6.45.1

## 6.45.0

### Minor Changes

- 1809c7c: A model server on the same computer works with locally run Opengeni without other setup. The single-machine and local Kubernetes profiles accept `http` and private, LAN and localhost OpenAI-compatible model endpoints, through the new `OPENGENI_MODEL_ENDPOINTS_ALLOW_PRIVATE_NETWORK_TARGETS`, which covers model endpoints only (other integrations keep their own setting) and keeps link-local and cloud metadata addresses refused. When Opengeni runs in a container, a loopback model URL (`localhost`, `127.0.0.1`, `::1`) is tried in the container first and, when nothing answers there, dialed at the computer it runs on, keeping its URL and `Host` header: at `OPENGENI_MODEL_ENDPOINTS_LOCALHOST_ADDRESS` (a hostname or IP; the single-machine profile sets the node's IP), or at `host.docker.internal` (Podman: `host.containers.internal`) where it resolves. Opengeni's own ports go straight to the computer, so a model server on 8000 is not shadowed by the API. A model server inside the container or sharing its network keeps working as before. If nothing answers on the computer either, connecting says to check the server runs and listens on more than the computer's own localhost. `@opengeni/network` adds `modelEndpointFetch`, `modelEndpointPrivateNetworkAllowed`, `modelEndpointLocalhostReroute` and `LocalhostRerouteUnreachableError`. Hosted deployments are unchanged and stay public-HTTPS-only.

## 6.44.0

### Minor Changes

- b2df3ed: OpenAI-compatible model endpoints can be connected without an API key, for servers such as Ollama, LM Studio, vLLM and llama.cpp that need none: `apiKey` is optional on `createOrganizationCompatibleEndpoint`, a workspace endpoint accepts an empty key, and such an endpoint's setup check, model listing reads and model calls carry no `Authorization` header. A key can be added later, or removed with an empty key, through `replaceOrganizationCompatibleEndpointKey`. Deployments that allow private network targets (`OPENGENI_INTEGRATIONS_ALLOW_PRIVATE_NETWORK_TARGETS`, usually self-hosted) also accept `http` and private, LAN and localhost base URLs, through the same DNS-pinned transport (new `requireHttpsUnlessPrivateNetworkAllowed` option and `allowsPrivateNetworkTargets` in `@opengeni/network`). Hosted deployments stay public-HTTPS-only and now explain that Opengeni's servers call the URL, so `localhost` and private addresses mean Opengeni's network, not the person's. The server decides which addresses it accepts (`compatibleModelBaseUrlRefusal` in `@opengeni/core`); `CompatibleModelBaseUrl` checks only the URL's shape.

### Patch Changes

- bf58405: Turns start faster. An OpenAI or Azure OpenAI turn now opens its model WebSocket while the rest of the turn is prepared, so the first model request no longer waits for its own handshake; nothing is sent to the provider until the real request, and a skipped warm-up is logged with its reason. Saving a turn's tool catalog no longer reads every entry back from the database and re-verifies it when the row was just inserted. The Console opened directly no longer downloads the chat's code, and the production web bundle budget is now checked in CI.

## 6.43.0

### Patch Changes

- e4b5533: A Codex WebSocket response that keeps sending only status events (such as `response.in_progress`) after the model stops making progress now fails within 10 minutes as a `progress_stream` timeout, and the turn recovers, instead of running to the 30-minute whole-request deadline. Status-only frames no longer count as progress; reasoning, output and tool-call events do. HTTP responses keep only the 5-minute silence bound. The SSE progress scanner the OpenAI-compatible idle timeout uses moves to `@opengeni/network/stream-progress` so both share it.
- 31d82e7: Persistent Responses WebSockets now send a protocol ping as each request starts and every 30 seconds while it streams, and record the answers. Each request's transport receipt carries `liveness` (pings sent, pongs received, time since the socket's last pong, socket age and the idle gap before a reused socket's request), and a Codex response timeout carries the same record as `socketLiveness` and `socketReused`. This is measurement only: a missing pong never closes, retires or retries a socket, a failed ping is ignored, and pongs never count as response progress or reset any timeout.
- 5932b7c: The stream progress scanner recognises a status or keepalive event by its SSE `event:` name, or by its top-level JSON `type` in any property order, so status frames such as `{"sequence_number":1,"type":"response.in_progress"}` no longer count as model progress and cannot hold off a progress deadline.
- bbb0e01: The stream progress scanner judges each SSE event when the blank line ends it, with its fields in any order, the way an SSE client dispatches it: an `event:` name after the data still marks a keepalive, multi-line data is read as one value, and a CRLF split across chunks no longer ends an event early.

## 6.42.1

## 6.42.0

## 6.41.0

## 6.40.0

## 6.39.0

## 6.38.0

## 6.37.3

## 6.37.2

## 6.37.1

## 6.37.0

### Patch Changes

- cf218c3: Report refused MCP destinations separately from connection failures. A native account that points to a blocked or unresolvable address now shows what went wrong in connection settings, while a temporary DNS failure still retries normally.

## 6.36.0

## 6.35.0

## 6.34.0

## 6.33.0

### Patch Changes

- d6b29a4: A Responses WebSocket response that contains a hosted web search, file search or code interpreter call no longer starts a continuation chain. The backend keeps those calls' results with the response it holds but leaves them out of the output item, so a continued chain caches the results while every later full request of the chat (a remote compaction checkpoint, a new connection) replays the item without them and misses the prompt cache from the first such call onwards. The next request now replays the call once, which misses only from that call, and every later request and checkpoint matches the cache again. `SERVER_HELD_RESULT_ITEM_TYPES` and `holdsServerOnlyResults` in `@opengeni/network/responses-replay` define the types.

## 6.32.0

## 6.31.1

## 6.31.0

### Patch Changes

- 8e1f06d: A request on a Responses WebSocket now continues the previous response after any item type, including hosted web searches, image generation, file search, code interpreter, computer, shell, apply_patch and MCP calls, instead of resending the whole input. The continuation check used to recognize only a fixed list of types, so every response containing another type ended the chain, and the backend's different rendering of the full input missed the prompt cache from the first differing item. One shared function (`replayedResponsesItem` in `@opengeni/network/responses-replay`) now defines what replay strips, a provider id and an output-only status. The Codex request normalizer applies it on replay, and the continuation check applies it to both sides before comparing. A real difference in content, action, arguments or a required status still sends the full request. The replay-status list moves to the same module; `@opengeni/codex` re-exports it unchanged.

## 6.30.1

## 6.30.0

## 6.29.2

## 6.29.1

## 6.29.0

## 6.28.0

## 6.27.1

## 6.27.0

## 6.26.0

## 6.25.0

## 6.24.1

## 6.24.0

## 6.23.0

## 6.22.0

## 6.21.0

## 6.20.1

## 6.20.0

## 6.19.0

## 6.18.0

### Patch Changes

- 917393e: A request that follows a client tool search on a Responses WebSocket now sends only its new items again. The Codex normalizer strips the replayed `tool_search_call`'s provider id and "completed" status, so the continuation check never recognized it and every request after a tool search resent the whole input. The check now treats those two fields of a `tool_search_call` the same way it already does for function calls; any other difference still sends the full request.

## 6.17.0

## 6.16.0

## 6.15.0

## 6.14.0

## 6.13.0

## 6.12.0

### Minor Changes

- 913e2b4: Allow deployment operators to permit exact private-network integration hosts, optionally restricted by port, without enabling private destinations globally. Apply the allowlist at DNS-pinned connection time across MCP and OAuth traffic.

## 6.11.0

## 6.10.0

### Patch Changes

- b5201d5: Dependency security updates: sharp 0.35.5 (bundled libvips fixes), Electron 44.10.1, @azure/msal-node 7.1.2, undici 6.29.1, @grpc/grpc-js 1.14.7, and patched transitive versions of dompurify, ip-address, js-yaml, proxy-addr, fast-uri, seroval, follow-redirects and body-parser. This clears the critical and most high advisories reported by `bun audit` for server and desktop code.

## 6.9.0

## 6.8.0

## 6.7.0

## 6.6.0

## 6.5.1

## 6.4.0

## 6.3.1

## 6.2.1

## 6.1.1

## 6.0.2

## 5.5.1

## 5.4.2

### Patch Changes

- a57cfa8: Support keyless built-in Azure OpenAI authentication with workload or managed
  identity and automatically refreshed Cognitive Services tokens. Preserve built-in
  model and reasoning settings, and enable reasoning effort for organization Azure
  OpenAI models using either API keys or Microsoft Entra ID.

## 5.3.1

### Minor Changes

- 4c6bf32: An organization's Azure OpenAI connection can now sign in with Microsoft Entra ID instead of an API key, so Azure resources that turn key authentication off can run agent turns. Admins choose the sign-in method when connecting: an API key (unchanged), the organization's own Entra app registration with a client secret, or, when the operator sets `OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED=true` and configures the standard `AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and `AZURE_FEDERATED_TOKEN_FILE` or `AZURE_CLIENT_SECRET` variables, the deployment's own workload identity. Tokens for the `https://cognitiveservices.azure.com/.default` scope are cached per credential and renewed before they expire. The upsert request accepts `authentication` in place of `apiKey`, connection responses report `authMethod`, and the client config reports `azureOpenAIDeploymentIdentity`. `@opengeni/network/azure-entra` exports the shared token source.

## 5.2.1

## 5.1.2

## 5.0.2

## 4.8.0

## 4.7.2

## 4.7.1

## 4.7.0

## 4.6.1

## 4.5.0

## 4.4.1

## 4.3.1

### Patch Changes

- d1de8b4: Honor explicit provider-dispatch catalog preparation even when all MCP servers
  are already connected. Keep eager schemas available before the first request,
  and join the same catalog completion fence before tool execution and cleanup.
  Use the shared transport's dispatch notification after admission and transport
  setup on both native subscription and generic model routes.
  Compile a tool's input and output validators together on its first call, before
  authorization or execution, instead of compiling every unused tool at startup.
  Malformed schemas now fail that tool's call rather than catalog preparation.

## 4.2.0

## 4.1.3

## 4.1.1

## 4.0.4

### Patch Changes

- 35dcfa0: Use Azure's API-key header for configured API-key credentials on HTTP and Responses WebSocket connections, while preserving Entra bearer authentication and explicit header overrides. Treat a redirected WebSocket upgrade as a refusal and use the existing turn-scoped HTTP fallback without following credential-bearing redirects.
- b1b51e2: Report HTTP response-reader cancellation separately from transport failure. A consumer that stops reading after a successful model terminal event no longer produces a false transport-failure metric.
- 1d24639: Reserve persistent Responses sockets for explicitly scoped conversation requests so title side requests cannot displace a warmed main connection or continuation chain. Add immutable request-receipt snapshots of local dispatch/socket timing and allowlisted response-scoped server timing, without changing model request content, prewarming, retries, or custody.
- a34aebb: Responses WebSocket requests continue the previous response on the same connection: when a request extends the last completed response exactly, it sends `previous_response_id` and only the new input items, and falls back to the full request otherwise or when the provider no longer holds that response. The transport now serves the OpenAI API (`/v1/responses`) and Azure OpenAI's v1 API (`/openai/v1/responses`) as well as the Codex subscription, with one connection per conversation (`OPENGENI_OPENAI_RESPONSES_WEBSOCKET_ENABLED`, default on). Other OpenAI-compatible hosts stay on HTTP. Each request's transport label and the model-request phase metrics say whether the input was full or incremental.

  Share lifecycle and failure policy in the network package. Use the JavaScript WebSocket implementation to release sent buffers, retain only continuation fingerprints, coalesce concurrent handshakes, and retire idle connections when credentials change. The existing durable model-step retry budget owns dropped responses; its final retry uses HTTP, with no additional retry budget or timer-based cooldown. HTTP remains selected through turn recovery and subsequent successful steps, but a new turn tries the socket again. Definitive continuation refusal settles and re-admits request custody before a full-input resend. Transport diagnostics distinguish first-request cache behavior and final-prefix startup overlap; no speculative model prewarm is sent.

## 3.4.0

## 3.3.0

## 3.2.2

## 3.1.2

## 3.0.0

## 2.0.1

## 2.0.0

## 1.4.4

## 1.4.3

## 1.4.2

## 1.4.1

## 1.4.0

## 1.3.0

## 1.2.0

## 1.1.0

## 1.0.2

## 1.0.0

### Major Changes

- Reset package versioning: every published `@opengeni/*` package now releases together at one shared version, starting at 1.0.0. Install all `@opengeni` packages at the same version. Earlier versions are retired.

## 0.3.2

### Patch Changes

- 3cc26b5: Identify the default pinned HTTP client with a User-Agent, preserve caller overrides, and show retryable MCP sign-in discovery failures in connection setup.

## 0.3.1

### Patch Changes

- 52cf486: Use protected-resource metadata prefix locations instead of guessing a metadata URL beneath the protected API route. Preserve explicitly advertised URLs and fail-closed metadata handling.
- 92cdc31: Follow the standard MCP authorization-server metadata discovery order so protected guessed routes cannot prevent discovery of valid OpenID metadata.

## 0.3.0

### Minor Changes

- 876396d: Support safe same-origin legacy MCP OAuth discovery when RFC 9728 Protected Resource Metadata is absent, and expose shared runtime/catalog discovery classifications.

## 0.2.3

### Patch Changes

- 16387c3: Keep ordinary MCP connections pinned to the complete vetted DNS answer under Bun and prefer IPv4 when a public dual-stack destination is available.

## 0.2.2

### Patch Changes

- 2f4ce5e: Add durable Seedance video generation with workspace model and funding policy,
  secure media references, retained video artifacts, sandbox materialization,
  OpenGeni-credit and workspace-gateway funding, and SDK/React playback surfaces.

## 0.2.1

### Patch Changes

- e2edfbc: Add provider-aware image generation with permanent verified artifacts,
  prompt-cache-safe history, sandbox materialization, and SDK/React rendering.

## 0.2.0

### Minor Changes

- 664c1d8: Bound MCP OAuth setup with an absolute server deadline, abort stalled response streams, and preserve safe stage-specific API error details in SDK clients.

## 0.1.2

### Patch Changes

- 4976e1c: Fix DNS-pinned OAuth response streaming under Bun and expose X as a built-in workspace social capability.

## 0.1.1

### Patch Changes

- 0d60720: Add capability-first session tool policies with omission-as-discovery defaults,
  explicit per-turn narrowing and child inheritance, secret-safe effective-policy
  projections, stable lazy `tool_search` catalogs, and matching API, SDK, React,
  worker, embedding, and audit contracts.

  Harden credential-bearing MCP and OAuth traffic with destination-bound
  credentials, single-resolution DNS-pinned transport, bounded catalogs, schemas,
  results, request and response bodies, and independently validated manual
  redirects. Extend renewable, session-bound Toolspace access to connected
  machines while dynamically fencing every call to the session's active attempt.
