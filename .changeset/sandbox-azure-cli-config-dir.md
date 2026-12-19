---
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

The `azure` sandbox preparation profile no longer saves the Azure CLI sign-in in the workspace. A managed sandbox's home directory is its workspace, so the CLI's default `~/.azure`, with the deployment's service principal secret and token cache in plain files, was saved in workspace archives and snapshots and restored into later sandboxes. The sign-in now lives in `/tmp/opengeni-azure-cli` on the sandbox, outside the workspace; a replaced or restored sandbox signs in again at the start of its next turn, and agent commands use that sign-in as before. Terminals use it too where the sandbox's commands run as root; on a sandbox whose commands run as another user the hook cannot tell login shells about the new directory, so `az` in a terminal there is not signed in until `AZURE_CONFIG_DIR=/tmp/opengeni-azure-cli` is exported in it. Connected Machines are unaffected.

At the start of a turn the hook removes the earlier sign-in files from `.azure` in the workspace when they name the deployment's service principal and nothing wrote them for 95 minutes, and leaves settings, extensions and other files alone. Archives and snapshots taken before the upgrade still contain the old copy. Modal's `snapshot_filesystem` persistence and Opengeni compute save the whole machine, so their copies contain the new directory too.

When the hook refuses to sign in (an `AZURE_CONFIG_DIR` inside the workspace, a sign-in directory it does not own, or an earlier sign-in it cannot remove), the turn starts without the sign-in and the agent is told not to run `az login` itself. A sign-in that the Azure CLI itself refuses, for example for a wrong secret, is now reported the same way; without a subscription configured it used to pass unnoticed.

**Operators who use the `azure` profile: rotate the service principal secret after upgrading.** New sandboxes sign in with the new secret. A sandbox that is already running keeps the environment it was created with, so it keeps the old secret until it is replaced: keep the old secret valid until the running sandboxes have been replaced, then revoke it. Leave `AZURE_CONFIG_DIR` unset in the sandbox environment. See "Azure CLI sign-in in sandboxes" in `docs/credentials.md`.
