---
"@opengeni/runtime": patch
---

Checking a model request's tools against the prompt epoch that froze them no longer rebuilds every schema when both sides are equal, and a settled epoch is parsed once.
