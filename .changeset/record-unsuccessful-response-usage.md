---
"@opengeni/runtime": patch
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

Record the usage a provider bills for Responses requests that do not complete. A failed or incomplete response's reported usage was dropped because the request failed before its usage reached the turn, and a request interrupted after the provider created it (cancelled, disconnected, or superseded by new user input) was recorded with zero tokens or not at all. Each such call now leaves one Insights call fact marked `failed`, `incomplete` or `interrupted` (new nullable `model_call_facts.response_status`), with the provider-cost estimate and no credit charge. An interrupted call reports no usage, so its fact records a local estimate of the request and streamed output, marked by the new nullable `model_call_facts.usage_estimated`. Retries are separate responses and are never double counted.
