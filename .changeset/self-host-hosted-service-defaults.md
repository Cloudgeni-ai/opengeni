---
"@opengeni/api-router": patch
"@opengeni/core": patch
"@opengeni/worker-bundle": patch
---

A self-hosted deployment without `OPENGENI_PUBLIC_BASE_URL` no longer hands out Connected Machine commands that point at the hosted Opengeni service. The install scripts it serves (`/install.sh`, `/install.ps1`) default to the address the request reached, and the `connected_machine_enroll_token` and `sandbox_provision` tools refuse with a message naming the setting instead of returning a command for `app.opengeni.ai`. Deployments that set the public base URL behave as before. The control worker also says once which endpoint Knowledge text is embedded by, and its warning for a missing embedding credential now names the settings to set.
