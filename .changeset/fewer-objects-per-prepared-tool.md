---
"@opengeni/tool-gateway": patch
"@opengeni/runtime": patch
---

A running turn with hundreds of tools needs less memory: what a tool needs only when it is called is now made at the call, instead of once per tool for the whole turn. Calls behave as before.
