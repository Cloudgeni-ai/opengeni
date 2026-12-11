---
"@opengeni/react": patch
"@opengeni/react-native": patch
---

The rolling activity line (the one-line "Working · 43s" step under a running turn) always shows its current step on one line. A step whose title could wrap, such as a host tool renderer's title with `whitespace-normal` or a long label shown while a renderer loads, grew taller than the line's window and showed as two half-cut lines. Nothing inside a step on that line wraps now, whatever the renderer draws, and a long title ends in an ellipsis. A title with nothing beside it also uses the whole line instead of stopping at three quarters of it; details that follow a title still keep a quarter. In `@opengeni/react-native`, a long compact title shrinks into the room the icon leaves, so its ellipsis shows inside the line, and a title the renderer drew itself is held to one line.
