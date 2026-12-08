---
"@opengeni/db": patch
"@opengeni/runtime": patch
---

A sandbox checkpoint that this deployment's Modal credential is not allowed to delete (its workspace or environment differs from the one it was made in, as after staging's move off the shared `main` environment) no longer retries forever. After 5 refusals in a row it becomes `delete_fenced`: checkpoint GC stops claiming it and the `OpenGeniSandboxCheckpointDeletionFailed` alert resolves, while the info-level `OpenGeniSandboxCheckpointDeletionFenced` shows for an hour after more become fenced. Any other deletion failure resets the count and retries as before. The fence itself is unchanged. The migration owner lists fenced checkpoints with `opengeni_private.list_fenced_sandbox_checkpoint_artifacts_v1` and resolves them with `opengeni_private.resolve_fenced_sandbox_checkpoint_artifacts_v1`: `requeue` hands them back to GC once the credential owns their binding again, and `deleted` records objects an operator deleted with the owning credential. `@opengeni/runtime` exports `ModalCheckpointBindingFencedError` for the refusal.
