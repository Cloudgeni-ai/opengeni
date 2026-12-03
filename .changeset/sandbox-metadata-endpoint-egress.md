---
"@opengeni/worker-bundle": patch
---

OpenSandbox stack plans now apply a `NetworkPolicy` to the `opensandbox` namespace, before the OpenSandbox chart, that denies sandbox Pods the cloud instance metadata endpoints (`169.254.169.254`, the GKE metadata server address, Azure WireServer, Alibaba Cloud) and allows all other egress. It is enforced only on a cluster with a network policy engine, which none of the Terraform roots installs by default: the Azure root gains an opt-in `aks.network_policy` (`calico` or `azure`), and installing an engine on an existing AKS cluster reimages every node pool at once. `OPENGENI_OPENSANDBOX_METADATA_EGRESS_POLICY=disabled` removes the policy, which is also the first step to replacing it with a stricter allowlist. `deployment:opensandbox-verify-cluster` accepts `--expect-metadata-egress-denied`. See "Sandbox egress and the cloud metadata endpoints" in `docs/deployment.md` for the probe that proves enforcement on a live cluster.
