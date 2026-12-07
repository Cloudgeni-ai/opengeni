---
---

A dedicated compute host now powers off or restarts once when asked, instead of being reset by its watchdog: the guard, stopped as its machine goes down, stops the VMs and lengthens the watchdog to 10 minutes as it ends, so a power-off no longer becomes a restart and a cloud's reboot no longer loops. A hung guard, or one stopped while the machine stays up, still resets the machine within 3 s, and the next guard sets a lengthened watchdog back to 3 s.

Off Google Cloud (on AWS or Azure), the host agent no longer warns at every start that the metadata server refused its boot: only a server that says it is Google's is read as Compute Engine's.

Sandbox guests can no longer reach Azure's WireServer (168.63.129.16) on any port. The sandboxes' name server passes over an upstream name server that fails a query (a server failure or refusal) for the next one, instead of handing the failure to the guest.

In a new fleet, a create naming a release image that is still being built for the first time waits for the build (up to 90 s, then a retryable 503 `unavailable`) instead of failing with 400 `no such image`.
