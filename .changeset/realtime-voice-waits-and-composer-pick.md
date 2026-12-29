---
"@opengeni/api-router": minor
"@opengeni/core": minor
"@opengeni/db": minor
---

Realtime voice knows when the work it handed over is waiting, and that work uses the model picked in the composer. When a session's work waits for subscription capacity, an allowed model, an admission block or a paused chat, the live voice receives one notice with the reason and any known reset, and another when the work runs again, is replaced or ends. It covers waits that began before the call and reconnects, on every voice provider. Each voice delegation now uses the model, reasoning effort and speed currently picked in the call owner's composer, including a change during the call, admitted by the same function as a typed message, and counts as one agent run. A refused choice starts nothing and the voice receives the reason; it never falls back to another model. In a chat whose agent lacks the `privacyFacts` capability, these texts and the errors of failed delegated turns name no model, provider, subscription or account. Requests to the session agent are unchanged.
