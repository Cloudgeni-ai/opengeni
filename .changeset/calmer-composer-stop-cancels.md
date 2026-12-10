---
"@opengeni/contracts": patch
"@opengeni/sdk": patch
"@opengeni/react": patch
"@opengeni/react-native": patch
---

Stop ends what a chat is doing without pausing it. The new session control action `stop` (SDK: `stopSession`) ends the running response as stopped, closes open questions and approvals, pauses an active goal, stops the sub-chats and background commands it started and returns waiting messages to the composer of whoever sent them. The chat stays idle and nothing starts again until a new message.

In `@opengeni/react` the send button is the Stop control: while the chat works and the box is empty it shows a round Stop, typing brings Send back (Send queues), and Escape stops. `StopButton` is deprecated and renders nothing; remove it from custom composers. The composer is rounder, its + and send buttons are round, and it grows to 9 lines on desktop and 5 on phones before it scrolls (`--og-composer-max-lines`). `realtimeVoiceProps.modelMenu` accepts `"context"`: the voice button has no caret and its settings open on right-click or long-press, upward from the button. In `@opengeni/react-native` the one trailing button is Stop while it runs and Send once you type, and Stop uses the new action.
