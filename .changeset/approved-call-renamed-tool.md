---
"@opengeni/runtime": patch
---

A tool call that waited for approval while its tool was renamed runs once it is approved. Before, the resumed turn looked the tool up only by the name the call was made with, so the approved call did not run and its result said the tool was missing. The call still reaches only the same tool on the same account.
