---
"@opengeni/react-native": patch
"@opengeni/react": patch
---

A native voice call that fails (for example a microphone the person did not allow) now ends in a `failed` phase instead of reading as idle, which the call screen showed as "Connecting…". The call screen shows "Call failed", the reason, and Close plus Open settings when the microphone was not allowed (`microphoneFailure` on the call, `onClose` and `onOpenSettings` on `OpenGeniNativeCallView`); a call that fails while minimized says so on its pill. At accessibility text sizes the call screen scrolls as one column and its controls become rows with the label beside the button, so text stacks instead of overlapping and labels wrap only between words; the title grows like a heading. New message keys: `native.realtime.callView.failed`, `native.realtime.callView.close`, `native.realtime.callView.openSettings`, `native.realtime.agentCall.callFailed`.
