---
"@opengeni/react-native": patch
---

On phones, the chat's jump buttons and status chips float over the conversation instead of taking their own rows. Back to your message and Jump to latest are small round buttons stacked at the right edge, and the Goal, agents and commands chips sit at the bottom-left over the messages with no band behind them. `MessageTimeline` adds `floatingLeading` (controls floating at its bottom-left) and `overlayScrollEdge`, and its content keeps a constant bottom inset that clears them. `SessionComposer` adds `scrollEdge` to leave its scroll-edge fade to the host.
