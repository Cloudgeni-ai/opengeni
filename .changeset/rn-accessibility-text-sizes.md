---
"@opengeni/react-native": patch
---

Make the native UI hold up at the largest accessibility text sizes. Small glyphs next to text (session rows, work groups, landmarks, cards, inbox, model picker, meetings and composer chips) now scale with the system font scale through a new `scaleWithText` prop on `Icon` and `AgentIcon`. Meaningful one-line labels use the new `LabelText`, which wraps instead of truncating once the font scale reaches `ACCESSIBILITY_FONT_SCALE`. At those sizes the composer's model pill moves to its own line above the toolbar and shows its whole name. Controls with fixed heights now use minimum heights, and small controls get at least a 44 pt touch target through `touchTargetSlop`. The default text size looks the same as before.
