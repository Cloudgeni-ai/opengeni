---
"@opengeni/react": patch
---

In a narrow composer a voice call that says "No sound from your microphone", "Reply not played", "Tap to hear replies" or that the camera isn't allowed no longer pushes Send and End call out of the row. The microphone's mute button stays; the other call buttons, attach and the model picker are back when the words go. An "End call" label of more than 12 characters shows only its icon beside a call's words, and so does every label beside the longer words about the camera. Below 360 px, the arrow for the voice menu also waits until the words are gone (unless its menu is open), and so does the microphone's mute for the 8 seconds that the camera's words are shown.

While the browser blocks the sound of replies, the voice button now ends the call at every width. It used to turn the sound on, and with `modelMenu="none"` nothing ended the call. The sound is turned on with "Tap to hear replies" beside it, or with "Resume audio" in the voice menu. The button's accessible name is "End call" there, no longer "Resume voice audio", and the text key `realtime.realtimeControl.resumeVoiceAudio` is gone: remove it from your own translations.

With `modelMenu="split-desktop"` in a wide composer that follows its container, the voice button is round at its right end when no arrow follows it.
