---
"@opengeni/api-router": minor
"@opengeni/config": minor
"@opengeni/contracts": minor
"@opengeni/db": minor
"@opengeni/react": patch
"@opengeni/site-gateway": minor
---

App server code is now admitted and metered per workspace. A run starts only when the app's organization has the paid or card-verified standing sandbox compute uses (a paid plan, bought credit, a past payment, a deployment without subscription plans, or a verified card); otherwise it is refused with 402 `payment_required` before it starts. Each run is metered under three new Site platform meters, `server_run_ms`, `server_host_calls` and `server_outbound_bytes`, with monthly allowances and prices (`OPENGENI_SITES_PLATFORM_ALLOWANCE_SERVER_*`, `OPENGENI_SITES_PLATFORM_PRICE_MICROS_PER_*_SERVER_*`); credits mode refuses new runs past an allowance without credits, and the platform brake pauses them. The API no longer sends an app's code with every run: the gateway keeps the code of recent runs and answers 409 `code_required` for code it doesn't hold, and the API then sends the run again with it (a gateway from before this change gets the code again after its 400, and with every run for five minutes).
