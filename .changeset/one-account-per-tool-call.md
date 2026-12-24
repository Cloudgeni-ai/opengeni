---
"@opengeni/api-router": patch
"@opengeni/db": patch
---

A connector tool call made through the API or an app now uses one account from start to finish. If a different account is connected to the same connection while the call is running, the call ends with an error that the connection needs attention, and calling again uses the new account. A one-time approval is also for the account connected when it was given: after a different account is connected, that approval no longer works and the call needs a new one. A data sync of an app reads all its pages with one account, also for Fiken, X, Reddit and the Slack bot, and stops if the account changes or is disconnected while it runs. Reconnecting the same verified account with at least the same access does not interrupt a call or end an approval. Replacing a connection's API key, or reconnecting an account that could not be verified or that now has less access, counts as a change. If you connect another X or Reddit account, or disconnect one, while Opengeni is still using the old account or renewing its sign-in, your change is now kept.
