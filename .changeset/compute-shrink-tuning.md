---
---

The Helm chart can now set how long a compute host group must have more spare than it needs before the leader shrinks it: `computeControl.scaling.shrinkAfterSeconds` renders `--scale-shrink-after-s` (0 turns shrinking off). Unset, nothing is rendered and the service's default of 30 minutes holds, so existing installs are unchanged.

A host the compute leader took back because its sandboxes did not leave its drain in time is now left alone for the drain window (`--scale-drain-within-s`, six hours) by every later leader too, not only the one that took it back. The store notes when it was taken back in the existing columns of schema version 12, so no migration runs; a replica of the previous release ignores the note. Any drain or undrain of the host clears it. Previously a control-service restart forgot the hold and the new leader could drain the same host again half an hour later.

`OpenGeniComputeHostUnreachable` no longer fires for a draining host that holds no sandboxes, such as one the leader removed from its group after emptying it; live hosts, and draining hosts still holding sandboxes, alert as before.
