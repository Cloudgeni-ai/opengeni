---
"@opengeni/worker-bundle": patch
"@opengeni/artifact-tool": patch
---

The artifact materializer child now starts reliably. Its `prlimit --as` was set to the configured memory budget (512 MiB by default), but `--as` caps virtual address space, and the compiled Bun runtime reserves about 450 MiB of address space before doing any work. That left only a few tens of MiB, so whether the native kernel could still be mapped depended on how many threads were running at that moment. On a busy node a fresh child sometimes failed its identity probe ("kernel_incompatible"), and the sidecar exited. The address-space limit is now the memory budget plus a 1 GiB runtime allowance, so the whole configured budget is usable as memory. When the runtime cannot load, the child's stderr now also gives the reason.
