---
"@opengeni/sdk": minor
"@opengeni/contracts": minor
"@opengeni/react": minor
"@opengeni/runtime": patch
---

Workspaces can have more than one cloud identity per cloud, each with a name and one default per cloud. Agents can pick a non-default identity per cloud in Can use (`cloudIdentities`). New SDK functions: `createWorkspaceCloudIdentity`, `updateWorkspaceCloudIdentity`, `removeWorkspaceCloudIdentity` and `listAgentCloudIdentities`; `verifyWorkspaceCloudIdentity` takes an optional identity id. Existing routes and the single-identity response fields keep working and act on the default. Sandboxes without the Azure CLI install it on first use when an Azure identity is set, and background commands still running after their turn keep renewed Azure and GCP identity files. New `@opengeni/react/ui/cloud-marks` entry point with the AWS, Azure and Google Cloud logos.
