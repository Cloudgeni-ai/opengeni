---
"@opengeni/config": minor
"@opengeni/core": patch
"@opengeni/network": minor
"@opengeni/runtime": patch
---

A model server on the same computer works with locally run Opengeni without other setup. The single-machine and local Kubernetes profiles accept `http` and private, LAN and localhost OpenAI-compatible model endpoints, through the new `OPENGENI_MODEL_ENDPOINTS_ALLOW_PRIVATE_NETWORK_TARGETS`, which covers model endpoints only (other integrations keep their own setting). When Opengeni runs in a container, a `localhost`, `127.0.0.1` or `::1` model URL is dialed at the computer it runs on, keeping its URL and `Host` header: at `OPENGENI_MODEL_ENDPOINTS_LOCALHOST_ADDRESS` (the Kubernetes local profiles set the node's IP), or at `host.docker.internal` in a Docker container where it resolves. If nothing answers there, connecting explains that the model server must listen on more than the computer's own localhost. `@opengeni/network` adds `modelEndpointFetch`, `modelEndpointPrivateNetworkAllowed`, `modelEndpointLocalhostReroute` and `LocalhostRerouteUnreachableError`. Hosted deployments are unchanged and stay public-HTTPS-only.
