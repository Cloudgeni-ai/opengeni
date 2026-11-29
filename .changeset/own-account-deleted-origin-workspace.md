---
"@opengeni/db": patch
---

A person whose "Only me" connection was made in a workspace that was later deleted can open their Personal workspace again. Deleting the workspace removes the connection but leaves its account record with no workspace, and the connector, integration, chat list and connection pages read that record and failed with an internal error. The owner's accounts now leave out records whose workspace is gone.
