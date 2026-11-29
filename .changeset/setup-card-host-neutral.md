---
"@opengeni/contracts": patch
---

Setup-card refusal texts no longer name the product or use "Chrome profile" jargon. `userSetupCardShownMessage` takes where the person reads the chat (`setupCardReader(surface)`): a person reading it where the card shows, for example inside a host app, gets no chat link; others get the link as before. The unposted text names the deployment's own extension install link.
