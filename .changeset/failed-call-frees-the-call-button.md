---
"@opengeni/react-native": patch
---

On the phone, a call that fails while it is hidden behind the chat no longer leaves the chat's call button green. The button turns back to normal and the pill says "Call failed". Pressing either shows why. `useNativeAgentCall().sessionId` is null once a call has failed.
