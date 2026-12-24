---
"@opengeni/api-router": patch
---

A connector tool call made through the API or an app now uses one account from start to finish. If a different account is connected to the same connection while the call is running, the call ends with an error that the connection needs attention, and calling again uses the new account. An approval is also for the account it was given for: after a different account is connected, the call asks again. Reconnecting the same verified account does not interrupt a call or end an approval.
