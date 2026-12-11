---
"@opengeni/browserd": patch
---

On Windows, computer use lists a Store app once, by its visible frame, instead of also listing its hidden content window at a stale position. A window Windows keeps cloaked (on another virtual desktop, or whose app is suspended) is listed as not on screen, and observing it is refused with how to bring it to the front, instead of returning a picture of whatever lies where it last was.

A click on a window's close or minimize button is now confirmed when the window closes or minimizes during its animation, instead of being reported as an unknown outcome because another app was already in front.
