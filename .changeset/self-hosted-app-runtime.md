---
"@opengeni/contracts": patch
"@opengeni/config": patch
---

Self-hosted installs can run Site SQL, live hints and app server code with the Helm chart's `appRuntime`: the Sites gateway on open-source workerd in the cluster, with app server code in a separate locked-down runner pod. Off by default; hosted Opengeni is unchanged. Its image, `ghcr.io/cloudgeni-ai/opengeni-app-runtime`, ships with every release (amd64 and arm64) like the other images, and the chart uses the release it ships with. See `docs/self-hosted-app-runtime.md`.

- `@opengeni/contracts/cluster-local` adds `isClusterLocalServiceHostname`.
- `OPENGENI_SITES_GATEWAY_INTERNAL_ORIGIN` may use plain `http://` on a cluster-local `<service>.<namespace>.svc` name.
