---
"@opengeni/react-native": patch
---

The session composer's round buttons (Send, Pause or Resume, the call button, and the dictation strip's Cancel and Stop and transcribe) are now each a whole 44 pt touch target and accessibility frame around the unchanged visible circle. Before, they were 34–36 pt with `hitSlop`. The composer's look and layout are unchanged.
