---
"@opengeni/contracts": patch
---

New `@opengeni/contracts/workspace-busy-send` entry point with `resolveWorkspaceBusySend`, so code that only needs the workspace's "Send while the agent works" setting doesn't load the whole package. The package root exports it as before.

The phone app uses it: Send in a chat while the agent works now follows that workspace setting, as on the web. With "Queue" the message waits for the current turn and Steer is offered beside Send; with "Steer" the agent reads it at once and Queue is offered beside Send. Before, the app always queued. A chat opened from another workspace follows that workspace's setting.
