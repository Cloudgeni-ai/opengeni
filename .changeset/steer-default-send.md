---
"@opengeni/contracts": minor
---

Steer is now the default for what Send does while the agent works. A workspace that never saved `busySend` reads as `steer`, so the console's Send steers a working agent and Queue stays beside it and on Cmd/Ctrl+Enter. A workspace that saved `busySend: "queue"` keeps Queue, and an admin can switch back in Workspace settings. Embedding hosts that pass their own `busySend` to the composer are unchanged. Nothing the model sees changes: only the resolved Steer or Send is recorded.
