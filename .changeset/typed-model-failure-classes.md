---
"@opengeni/runtime": patch
"@opengeni/codex": patch
"@opengeni/worker-bundle": patch
---

Model request failures are now classified once, at the provider boundary, into a closed class (`classifyModelProviderFailure` in `@opengeni/runtime`), and the worker maps that class to its recovery policy instead of matching error text. An HTTP 408 with which a provider says it timed out before answering now retries the same turn within the ordinary provider recovery budget instead of failing it. The six-hour offline wait for an unreachable model endpoint now also requires the worker's own connectivity check to find the machine offline; an online machine whose endpoint refuses connections (for example a misconfigured custom endpoint) keeps the ordinary short budget and fails within about two minutes.
