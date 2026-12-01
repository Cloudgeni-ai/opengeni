---
"@opengeni/contracts": patch
---

Setup-card refusal texts no longer name the product or use "Chrome profile" jargon. `userSetupCardShownMessage` takes where the person reads the chat (`setupCardReader(surface, personSurface)`): a person reading it where the card shows, for example inside a host app, gets no chat link, also for a scheduled or automation run in a chat the person last wrote to from a host app; others get the link as before. The unposted text names the deployment's own extension install link.
