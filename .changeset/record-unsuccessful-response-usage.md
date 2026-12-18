---
"@opengeni/runtime": patch
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

Record the usage a provider reports for a failed or incomplete Responses request. The provider bills these tokens, but they were dropped because the request failed before its usage reached the turn. Each such response now leaves one Insights call fact, marked failed or incomplete (new nullable `model_call_facts.response_status`), with the provider-cost estimate and no credit charge. Retries are separate responses and are never double counted.
