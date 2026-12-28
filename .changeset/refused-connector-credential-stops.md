---
"@opengeni/db": patch
"@opengeni/runtime": patch
"@opengeni/contracts": patch
"@opengeni/core": patch
"@opengeni/react": patch
"@opengeni/observability": patch
---

When a connected service keeps refusing the saved key, Opengeni now stops trying it, shows the account as needing reconnecting and tells the person once. Before, every message tried the refused key again and nobody was told. It takes two refusals at least ten minutes apart, so a passing fault, a short outage or one tool that isn't allowed doesn't disconnect anything. Connections that an embedding product sets up for its users work as before. The notice, also the one for a refused sign-in, now uses the name the workspace gave the connector, so two connections to the same service can be told apart. Its origin has that name in a new optional `connector` fact. A new key for your own account now also saves when you added that account in another workspace; before, it could not be found.
