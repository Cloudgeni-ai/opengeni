---
"@opengeni/core": patch
"@opengeni/api-router": patch
---

Only a signed-in person can approve or decline an outside client's sign-in to a workspace; an organization API key gets 403. Saving organization Knowledge needs a credential for every workspace, so an API key, personal key or connected agent limited to selected workspaces gets 403. Workspace Knowledge, signed-in people and credentials for every workspace are unchanged.
