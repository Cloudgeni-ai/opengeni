---
"@opengeni/runtime": patch
---

A model route fallback now also moves a call when the provider opens a stream (HTTP 200 and its opening events such as `response.created`) and then fails it for exhausted credits or quota before any output, and records the route's exhaustion, as it already did for an HTTP 429. Non-streamed calls and session titles move on the same failures.
