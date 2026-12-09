---
"@opengeni/react": patch
"@opengeni/contracts": patch
---

An open chat stops saying "Waiting on you" as soon as the connection card it waited on is settled. `useSession` now reads the chat again when a connection card's notice is posted or withdrawn (other notices don't trigger a read), because the server sets and clears `awaitingConnectionSince` in the same commit. Before, the header kept the stale wait until the page was reloaded, even after the sidebar had cleared. `@opengeni/contracts` exports the notice helpers as the `@opengeni/contracts/connection-card-notice` leaf.
