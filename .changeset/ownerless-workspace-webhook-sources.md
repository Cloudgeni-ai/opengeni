---
"@opengeni/db": patch
---

A workspace-level caller, such as an organization API key, can create a webhook event source again. The source belongs to the workspace and is shared with everyone in it, as the API already intended; before, the database refused a webhook without an owner and the request failed with a 500. An ownerless webhook must stay shared with the workspace.
