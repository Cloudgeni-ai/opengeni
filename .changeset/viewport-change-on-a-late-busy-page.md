---
"@opengeni/browserd": patch
---

Changing or resetting a tab's size now answers within its usual limit when the page starts heavy resize work a moment after the change, or when that work holds up the browser's own answer to it. Before, the call could wait until the page had finished, and could send the size a second time.
