---
"@opengeni/react": patch
"@opengeni/react-native": patch
---

A turn that asks for approval before its first step (no tool call or text yet) no longer shows the "Approval needed" notice as a separate warning box above the approval card. Like any other waiting turn, it now opens its work row, which reads "Waiting for you", and the notice returns as the quiet recorded line once someone decides. The rule is in the shared timeline grouping, so web and React Native both follow it; approval notices now carry `approvalTurnId` to group with their turn.

On React Native, the approval card's six-line clamp with "Show all" now engages on iOS. It used to count lines once and key that count by the width from `onLayout`, which arrives after iOS has already reported the text's lines; iOS reports again only when the text is laid out again, so the count never matched and the text was never clamped. The visible text is now always clamped until opened, and a hidden, unclamped copy at the same width counts the lines on each of its own layout passes, so the clamp also follows rotation, resizing and text size changes.
