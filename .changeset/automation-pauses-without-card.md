---
"@opengeni/db": patch
"@opengeni/api-router": patch
---

An automation on the Free plan now pauses itself after three runs in a row were refused because the organization has no verified card and its card-free sandbox time is used up. Its owner gets one notice saying that the organization's owner must add a card and that the automation must then be resumed.
