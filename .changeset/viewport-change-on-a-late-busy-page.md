---
"@opengeni/browserd": patch
---

Changing a tab's size now answers within its usual limit when the page starts heavy resize work a moment after the change. Before, the size could be sent a second time and the call waited until the page had finished.
