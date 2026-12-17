---
"@opengeni/desktop": patch
---

The screen picker now treats every window of the app as its own, including a main window built from a `BaseWindow` with `WebContentsView`s. Before, only `BrowserWindow`s were left out of the window list and stepped aside, so in such an app a whole-screen picture showed the app's window with the open picker.

Taking a picture also asks the system once more when it gives the picked screen or window no picture (which can happen while it is still busy listing windows), instead of at once saying the source has gone, and every failed picture is logged with its kind and how long it took.
