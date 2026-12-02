---
"@opengeni/worker-bundle": patch
---

When the artifact materializer's startup identity probe or sandbox probe fails, its error now names the child's exit code or signal and carries up to 2,048 characters of its stderr on one line. Before, it said only "identity probe failed", so a sidecar that crashed at startup left no trace of why.
