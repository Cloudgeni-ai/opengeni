---
"@opengeni/react-native": patch
"@opengeni/react": patch
---

Photos that couldn't be uploaded are now also listed on the meetings screen, with Retry and Remove, so they can be reached when their meeting is gone or their details are damaged. A photo that is still waiting is listed there too when no listed meeting shows it. The recorder counts them too. `retryPhoto` and `removePhoto` of `MeetingRecorder` are optional: an app that builds the recorder itself without them shows no Retry or Remove.
