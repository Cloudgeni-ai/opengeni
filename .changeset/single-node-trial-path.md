---
"@opengeni/worker-bundle": patch
---

The single-node secret generator also writes a `kustomization.yaml`, so `kubectl -n opengeni apply -k <dir>` creates all four Secrets in one step. The previous Garage command mixed `--from-env-file` with `--from-file`, which current kubectl rejects. The self-host guide now sends one-machine trials to `values.single-node.example.yaml` (no per-pod caps) and keeps the small profile for small clusters.
