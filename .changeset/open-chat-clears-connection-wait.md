---
"@opengeni/react": patch
---

An open chat stops saying "Waiting on you" as soon as the connection card it waited on is settled. `useSession` now reads the chat again when a connection notice is posted or withdrawn, because the server sets and clears `awaitingConnectionSince` with those events and no other event carries it. Before, the header kept the stale wait until the page was reloaded, even after the sidebar had cleared.
