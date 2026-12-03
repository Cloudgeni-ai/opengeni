---
"@opengeni/browserd": patch
---

Typing into a Tart virtual machine window now reaches the guest as the typed text. The CUA driver sent each character as a Unicode payload on the A key, which Tart passes to the guest as the key itself, so text arrived as a row of "a" while the receipt counted every character as sent. The pinned driver now types into Tart as physical US-keyboard keys, as it already did for Screen Sharing, the iOS Simulator and UTM, and every forwarded modifier carries its left key's device bit, which Tart reads instead of the general Shift or Control flag.
