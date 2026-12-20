---
"@opengeni/network": minor
"@opengeni/config": minor
"@opengeni/runtime": patch
---

Model provider HTTP calls now share one warm, multiplexed HTTP/2 connection per provider origin on Bun (`modelProviderFetch` and `withModelProviderConnections` in `@opengeni/network`). A cheap unauthenticated `HEAD /` keeps a recently used connection open across quiet spells shorter than the shortest provider idle cutoff, so the first call after a pause no longer pays a new TCP and TLS handshake. Origins that do not negotiate HTTP/2 fall back to pooled HTTP/1.1 before any request byte is sent. Request bodies, headers, streaming, cancellation, retries and error responses are unchanged. `OPENGENI_MODEL_PROVIDER_HTTP2_ENABLED=false` sends every provider call over pooled HTTP/1.1.
