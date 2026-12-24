---
"@opengeni/worker-bundle": patch
---

A Steer sent while the agent was opening an approval or question still replaces it when the worker is lost just before handing over, or when only one of several approvals has been answered. Before, the Steer waited behind the approval.
