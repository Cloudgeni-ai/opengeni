---
"@opengeni/api-router": patch
"@opengeni/db": patch
"@opengeni/runtime": patch
---

Files that finished browsers left on a Connected Machine are removed. A browser's profile folder goes when the browser ends, but one that ended while its machine was out of reach, or that was lost when its chat moved to another machine, kept its folder forever. Opening a browser on a machine now starts a background pass, at most every six hours per machine, that removes the folders of browsers whose record says they can never be used again. Open, saved and recoverable browsers keep theirs. The machine's agent needs this version too; older agents keep the folders.
