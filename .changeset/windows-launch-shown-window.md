---
"@opengeni/browserd": patch
---

A Windows launch now observes the window the app actually shows. A packaged app such as Calculator leaves its old frame parked off screen after being minimized, and an empty frame for a moment after it closes; launching it again could return that frame, or give up at once because the frame had nothing to read. The launch now looks at shown windows before parked ones, keeps waiting while it has found only parked or empty frames, and waits up to 5 seconds on Windows for the app's frame host to show it.
