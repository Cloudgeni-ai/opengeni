---
"@opengeni/capabilities": patch
---

A call to an API integration that stops sending its answer partway now times out like any other call, and Stop ends it. A change whose answer can't be read or is too large, over REST or GraphQL, is reported as unconfirmed instead of failed, so it isn't repeated by mistake.
