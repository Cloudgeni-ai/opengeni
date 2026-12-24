---
"@opengeni/contracts": patch
"@opengeni/db": patch
"@opengeni/runtime": patch
---

After "Let the agent decide", the agent is again always told to choose for itself and say what it chose. An approved step that never ran, because its turn could not resume, now says so instead of leaving its outcome unknown, and so does a question that closed before anyone answered it.
