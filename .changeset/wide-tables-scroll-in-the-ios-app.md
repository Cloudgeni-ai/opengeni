---
"@opengeni/react-native": patch
---

Tables, code blocks and formulas wider than their message scroll sideways again on iOS. Since a tap on a message shows its copy and time, the message held every touch, and React Native on iOS does not scroll inside a view that holds the touch. While a reply is still being written, its tables also keep their columns and scroll position instead of being rebuilt with every new piece of text.
