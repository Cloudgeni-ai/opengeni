---
---

The Helm chart can now set how long a compute host group must have more spare than it needs before the leader shrinks it: `computeControl.scaling.shrinkAfterSeconds` renders `--scale-shrink-after-s` (0 turns shrinking off). Unset, nothing is rendered and the service's default of 30 minutes holds, so existing installs are unchanged.

A host the compute leader took back because its sandboxes did not leave its drain in time is now left alone for the drain window (`--scale-drain-within-s`, six hours) by every later leader too, not only the one that took it back. The store notes when it was taken back in the existing columns of schema version 12, so no migration runs; a replica of the previous release ignores the note. Any drain or undrain of the host clears it. Previously a control-service restart forgot the hold and the new leader could drain the same host again half an hour later.

A drained host that holds no sandboxes and whose instance its group is deleting or abandoning (or no longer lists), such as one the leader removed while shrinking, no longer reports `compute_fleet_host_renewal_age_seconds`, so its planned shutdown no longer fires `OpenGeniComputeHostUnreachable`. This holds only while the leader's looks at the group confirm it: after a failed look, or six looks (at least a minute) without one, the age is reported again. The alert rule is unchanged; live hosts, hosts still holding sandboxes and hosts the group keeps report as before.
