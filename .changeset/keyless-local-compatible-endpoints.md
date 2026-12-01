---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/core": minor
"@opengeni/network": minor
"@opengeni/runtime": minor
"@opengeni/db": patch
---

OpenAI-compatible model endpoints can be connected without an API key, for servers such as Ollama, LM Studio, vLLM and llama.cpp that need none: `apiKey` is optional on `createOrganizationCompatibleEndpoint`, a workspace endpoint accepts an empty key, and such an endpoint's setup check, model listing reads and model calls carry no `Authorization` header. A key can be added later, or removed with an empty key, through `replaceOrganizationCompatibleEndpointKey`. Deployments that allow private network targets (`OPENGENI_INTEGRATIONS_ALLOW_PRIVATE_NETWORK_TARGETS`, usually self-hosted) also accept `http` and private, LAN and localhost base URLs, and an operator-approved `host[:port]` in `OPENGENI_INTEGRATIONS_PRIVATE_NETWORK_ALLOWED_HOSTS` is accepted over `http` too, all through the same DNS-pinned transport (new `requireHttpsUnlessPrivateNetworkAllowed` option and `allowsPrivateNetworkTargets` in `@opengeni/network`). Hosted deployments stay public-HTTPS-only and now explain that Opengeni's servers call the URL, so `localhost` and private addresses mean Opengeni's network, not the person's. The server decides which addresses it accepts (`compatibleModelBaseUrlRefusal` in `@opengeni/core`); `CompatibleModelBaseUrl` checks only the URL's shape.
