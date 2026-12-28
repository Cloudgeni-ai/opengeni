---
"@opengeni/react": minor
---

While a voice call reconnects, the main button of `RealtimeVoiceControl` is now End call, with its red phone. It used to be "Retry voice connection", so a person who wanted to hang up had to open the menu, and pressing where End call had just been started another try instead. The call keeps trying by itself, and "Retry connection" is still in the voice menu.

The button still retries when the call waits for the person: when the microphone isn't allowed, is missing or can't be used.

For hosts: during a reconnect the main button now calls `onStop` instead of `onRetry`, and its accessible name is "End call". Tests that press it to retry should use "Retry connection" in the menu. With `modelMenu="none"` there is no menu, so the call only retries by itself.
