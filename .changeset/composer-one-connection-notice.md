---
"@opengeni/react": patch
"@opengeni/sdk": patch
---

When the connection drops, the composer shows one line under it that names the real cause: "Opengeni is updating" only when Opengeni answers with its maintenance marker, "You're offline" when the device has no network, and otherwise "Reconnecting…". The duplicate reconnecting banner inside the composer is gone. The startup screen, Site live labels and the action notice follow the same rule. Session event streams accept `onReconnectError` so a host can see why a stream is reconnecting.
