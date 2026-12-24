---
"@opengeni/react-native": patch
---

Saved data that can't be read at launch is read again instead of leaving the app on its loading screen. A recording that fails turns the microphone off, keeps its audio and lets the next recording start, and cancelling dictation always closes the microphone.
