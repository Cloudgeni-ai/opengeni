---
"@opengeni/sdk": patch
---

A GPT-Live call whose network connection is lost for good now reconnects. Every try used to wait for the old session to confirm that it had closed, which it can't do over a lost connection, so the call stayed at "reconnecting" and could not be hung up either.
