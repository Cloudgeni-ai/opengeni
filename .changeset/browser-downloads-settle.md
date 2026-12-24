---
"@opengeni/browserd": patch
"@opengeni/contracts": patch
"@opengeni/db": patch
---

A browser download whose connection breaks off now ends as cancelled. Before, it could stay "in progress" for good, and then every later download in that browser stayed "in progress" too, even with all its bytes there, until the browser was restarted. A download that stalls no longer holds back the others either. When a download can't be saved yet or at all, the refusal now says which state it is in and what helps.
