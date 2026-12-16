---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/runtime": minor
"@opengeni/react": minor
"@opengeni/react-native": minor
"@opengeni/db": patch
"@opengeni/api-router": patch
"@opengeni/worker-bundle": patch
---

A tool result can ask the chat to draw one of the host's own components in the agent's answer. The result carries `_meta["opengeni/display"]`: `{ component, props, fallback?: { label, url } }`. The block is never model input; the turn records it as an `agent.toolCall.display` event, and `SessionConversation` and `NativeSessionScreen` draw it from their new `displayComponents` prop, after the turn's work row and before the final answer, outside the calm view's fold, on reload and for every reader. Props are untrusted JSON capped at 32 KiB; a bigger or malformed block is refused with a short note. Without a component for the key the fallback is drawn as a link, otherwise only the normal tool row. A component gets `send(text, { modelContext })`, and the composer's `send`, `sendToQueue` and `steer` accept the same per-send `modelContext`. A host that registers nothing sees no change. `ToolDisplayItem` joins the `TimelineItem` union (kind `"tool-display"`): an embedder that switches over it exhaustively needs a case for it.
