---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/react": minor
"@opengeni/react-native": patch
---

Stop ends what a chat is doing without pausing it. The new session control action `stop` (SDK: `stopSession`) ends the running response as stopped, closes open questions and approvals, pauses an active goal, stops the sub-chats and background commands it started and returns waiting messages to the composer of whoever sent them. The chat stays idle and nothing starts again until a new message.

In `@opengeni/react` the send button is the Stop control: while the chat works and the box is empty it shows a round Stop, typing brings Send back (Send queues), and Escape stops. `StopButton` is deprecated and renders nothing; remove it from custom composers. The composer is rounder, its + and send buttons are round, and it grows to 9 lines on desktop and 5 on phones before it scrolls (`--og-composer-max-lines`). `realtimeVoiceProps.modelMenu` accepts `"context"`: the voice button has no caret and its settings open on right-click or long-press, upward from the button. In `@opengeni/react-native` the one trailing button is Stop while it runs and Send once you type, and Stop uses the new action.

Default change in `@opengeni/react`: `ChatComposer` and `useChatComposerController` now default `runControl` to `"stop"` (it was `"pause"`). That adds Stop-in-Send and a window-level Escape listener to composers that did not set it; Escape is left alone while a menu, dialog, popover, autocomplete or IME composition is open, or another text field has focus. Pass `runControl: "pause"` to keep the old behaviour.

New in `@opengeni/react`: `ChatComposer` `idleAction` (takes Send's place while the box is empty and nothing runs, for example voice) and `actionsEnd` (right before Stop and Send); `primary` on the realtime voice controls (a filled round button like Send); `useSettlingStop` (keeps Stop showing "stopping" until the run is seen to end); and optional `EmbeddedSessionClientLike.stopSession` (without it, Stop pauses the conversation instead).
