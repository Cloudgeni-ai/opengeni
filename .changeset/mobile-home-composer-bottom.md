---
"@opengeni/react-native": minor
---

`@opengeni/react-native/timeline` now exports `KeyboardLiftColumn` and `composerRestingBottom`, so a host screen can put a list and a floating `SessionComposer` in one column that follows the keyboard frame by frame, as the session screen does. The Opengeni iOS and Android app uses them for its Home, where the new-chat composer now sits at the bottom of the screen, just above the tab bar, with the person's chats above it.
