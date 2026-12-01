---
"@opengeni/worker-bundle": patch
---

The single-node secret generator also writes a `kustomization.yaml`, so `kubectl -n opengeni apply -k <dir>` (kubectl 1.21 or later) creates all four Secrets in one step; `--kustomization-only` adds it to a directory generated earlier without rotating its credentials. The previous Garage command mixed `--from-env-file` with `--from-file`, which kubectl rejects, and the deployment planner's OpenSandbox variant mixed in `--from-literal`; the planner now merges OpenSandbox's keys into the runtime Secret afterwards and stops if they are unset. The self-host guide, chart README and small profile now send one-machine trials to `values.single-node.example.yaml` (no per-pod caps) and keep the small profile for small clusters.
