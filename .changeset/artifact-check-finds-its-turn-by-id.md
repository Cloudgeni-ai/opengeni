---
"@opengeni/db": patch
---

An agent opening or editing a document, spreadsheet or presentation no longer waits longer the more the workspace has been used. Each access check read every turn attempt the workspace ever had; it now finds the running turn by ID.
