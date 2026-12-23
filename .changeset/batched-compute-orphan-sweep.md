---
"@opengeni/db": patch
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

The five-minute check for abandoned Opengeni compute sandboxes reads which sandboxes are still in use in batches of up to 200 per workspace, for workspaces with more than one, instead of checking each one separately. Every sandbox the batch does not show as in use still gets the same exact check right before its enrollment is revoked, its group ended or the sandbox deleted.
