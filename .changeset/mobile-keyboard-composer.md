---
"@opengeni/react-native": patch
---

With the keyboard up on iOS, the chat's composer (field, attach, model, dictate and send) sits right on top of the keyboard again, and the conversation fills the room above it. The screen's column now ends above the keyboard with a bottom margin instead of bottom padding: the composer floats at the column's bottom edge with absolute insets, which padding doesn't move, so it was left behind the keyboard under an empty band.
