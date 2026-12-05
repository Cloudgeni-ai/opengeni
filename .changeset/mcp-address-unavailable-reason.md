---
"@opengeni/runtime": patch
---

When a connector's address gives no answer, tool search now tells the agent why in plain words (the address could not be found, is not allowed, or refused or timed out), that it is not a sign-in problem, and that it is tried again on every turn, instead of a bare "could not connect (Error)".
