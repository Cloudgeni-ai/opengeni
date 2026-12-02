---
"@opengeni/config": minor
"@opengeni/core": patch
"@opengeni/network": minor
"@opengeni/runtime": patch
---

A model server on the same computer works with locally run Opengeni without other setup. The single-machine and local Kubernetes profiles accept `http` and private, LAN and localhost OpenAI-compatible model endpoints, through the new `OPENGENI_MODEL_ENDPOINTS_ALLOW_PRIVATE_NETWORK_TARGETS`, which covers model endpoints only (other integrations keep their own setting) and keeps link-local and cloud metadata addresses refused. When Opengeni runs in a container, a loopback model URL (`localhost`, `127.0.0.1`, `::1`) is tried in the container first and, when nothing answers there, dialed at the computer it runs on, keeping its URL and `Host` header: at `OPENGENI_MODEL_ENDPOINTS_LOCALHOST_ADDRESS` (a hostname or IP; the single-machine profile sets the node's IP), or at `host.docker.internal` (Podman: `host.containers.internal`) where it resolves. Opengeni's own ports go straight to the computer, so a model server on 8000 is not shadowed by the API. A model server inside the container or sharing its network keeps working as before. If nothing answers on the computer either, connecting says to check the server runs and listens on more than the computer's own localhost. `@opengeni/network` adds `modelEndpointFetch`, `modelEndpointPrivateNetworkAllowed`, `modelEndpointLocalhostReroute` and `LocalhostRerouteUnreachableError`. Hosted deployments are unchanged and stay public-HTTPS-only.
