---
"@opengeni/worker-bundle": patch
---

Server images are smaller. The api, worker, web, artifact outbox and materializer images now start from a plain Debian base that carries the one distrusted Bun build, instead of the Bun image plus a second copied Bun: about 51 MB less compressed per server image and 71 MB less for web. The runtime dependency copy now skips native packages built for the other C library and type-only packages (worker closure 287 → 209 MB, api 129 → 115 MB), and the api and worker images load their native modules at build time so a wrong build fails the image. The api image bakes only the Connected Machine agent, which already embeds browserd and the computer helper, instead of standalone copies too (238 MB less); for a baked agent the install script finds no separate helpers and installs the agent alone. The web image no longer ships the public React demo (33 MB); `/react-demo` now answers 404. The desktop image no longer keeps the 146 MB Chrome installer in a layer, and the sandbox image drops its apt package lists after installing the Azure CLI.

The Helm chart adds a small install profile, `values.small.yaml`: one replica of each process with right-sized requests, about 0.5 CPU and 1.75 GiB requested in total instead of 3.2 CPU and 7.5 GiB. The highly available defaults are unchanged and remain the recommendation for production clusters.
