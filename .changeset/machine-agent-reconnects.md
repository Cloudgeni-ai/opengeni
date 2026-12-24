---
"@opengeni/api-router": patch
---

Once their machine agent updates, Connected Machines recover from a dead connection by themselves: the agent notices a server or stream relay that stopped answering after sleep or a network change and reconnects, and a connection attempt that never completes is given up after a minute instead of hanging. Enrollment rides out passing network and server errors until its code expires. An upload its sender abandoned ends after an hour instead of holding back agent updates, the attached-browser bridge keeps accepting after one failed connection, and new agent binaries are flushed to disk before they replace the old ones.
