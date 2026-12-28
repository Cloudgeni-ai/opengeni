---
"@opengeni/react": patch
"@opengeni/react-native": patch
---

Easier to read steps in a finished turn. A tool call that was declined, by the person or automatically, now shows both its action and its outcome in full: the outcome stays beside the action when both fit and moves to a line under it when they don't, on web and in the native timeline. On web, opening or closing a finished turn moves evenly whatever its steps' number and height: a taller turn takes a little longer (at most 360 ms), only the part in view travels, and steps that load after the turn opened grow it smoothly instead of moving the answer in one frame. Reduced motion still shows everything at once, and a running turn behaves as before. An older stored result whose error was kept only inside its text now shows as failed instead of done.
