---
"@opengeni/desktop": patch
"@opengeni/react": patch
---

In the desktop app, the Settings shortcut (Command+, or Ctrl+,) and menu item now also leave Settings again. They return to the page Settings was opened from, however many settings pages were opened since; a chat reopens where it was being read, with its draft. When the window is hidden or behind another app they only show Settings, and an open dialog keeps Settings open. The back link in Settings returns to that same page.
