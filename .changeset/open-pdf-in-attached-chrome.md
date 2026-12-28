---
"@opengeni/browserd": patch
---

A PDF now opens in the person's own Chrome, as the first page, in a new tab and in a tab that is already open. Chrome briefly ends the extension's control of a tab when its PDF viewer takes over, and opening a PDF then failed although it had loaded. The controller now attaches to the tab again and continues on the new page. The same applies when another extension's frame ends control while a page loads.
