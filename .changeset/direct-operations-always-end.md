---
"@opengeni/runtime": patch
"@opengeni/config": patch
"@opengeni/core": patch
---

A Files, Git, Terminal, Browser or Computer request made straight to a sandbox now always ends. It stops after 10 consecutive failed sandbox provider calls (each retry waits longer, up to 5 seconds) or at a hard limit of 30 minutes, set with `OPENGENI_SANDBOX_DIRECT_OPERATION_DEADLINE_MS`; a large file export or import extends that limit to its own transfer limit. It then answers 503 `upstream_unavailable` with `details.code` `sandbox_direct_operation_abandoned`, and releases its hold on the sandbox so the background reconciler can settle anything it left running. Each stop is counted in `opengeni_sandbox_direct_operation_abandoned_total` and logged. Before, a terminal command whose sandbox process could no longer be read retried cleanup indefinitely and kept its sandbox held. `@opengeni/runtime` exports `DirectSandboxOperationBudget` and `SandboxDirectOperationAbandonedError`; `RoutingSandboxSession` accepts an optional `admitProviderCall`, and `SandboxChannelAService` optional `abandonSignal` and `extendDeadline` options.
