---
"@opengeni/contracts": minor
"@opengeni/config": minor
"@opengeni/db": minor
"@opengeni/core": minor
"@opengeni/sdk": minor
---

Allowed models can include newer versions. An organization's or workspace's model list gains an optional `includeNewerModels` switch, off by default, so every saved list keeps its exact meaning. When its owner turns it on, a listed model also allows the newer models the deployment catalog declares as replacing it (the new optional `supersedes` field on catalog models), only on the same provider route, credential source, billing, cost class and residency. The organization and workspace lists are each checked with their own switch. Workspace catalog models report `newerVersionOf`, and Allowed models shows the newer versions a list allows as checked and locked.
