---
"@opengeni/api-router": patch
"@opengeni/contracts": patch
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/observability": patch
---

Opengeni now takes GitHub App webhooks as large as GitHub sends them (25 MB); it refused those over 1 MiB, so automations missed events such as a push or pull request with a large payload. A large delivery is cut down to the fields Opengeni reads before it is stored, and large deliveries share a fixed amount of memory per API replica. Deliveries refused before verification are counted in `opengeni_github_webhook_refused_total` and logged with their size, and a redelivery refused as too large is given up and counted as `too_large`. Other webhook routes keep their 1 MiB limit. A proxy in front of the API that limits request bodies has to let 25 MiB through. A host that calls the GitHub webhook intake itself passes `receive` the webhook `acceptGitHubWebhook` returned, instead of the headers and body.
