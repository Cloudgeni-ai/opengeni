---
"@opengeni/db": patch
---

Of several Steers waiting for the agent, the newest one given now always decides what it does next, on that message's model. Before, a Steer sent while an older one had not started yet ran first and then handed over to the older one, so the older direction (and its model) ended up in charge. The older message is still read first, in the same history, and never runs on its own afterwards. An older queued message sent now later still takes over. A Steer that cannot start, because a permission is missing or it waits for the machine's owner, no longer holds back a newer one that can: the newer one reads it first, also when both were already waiting. A waiting message whose sender has provably left the workspace is not read; it is withdrawn.
