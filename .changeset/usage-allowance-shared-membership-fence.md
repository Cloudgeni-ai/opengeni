---
"@opengeni/db": patch
---

Changing usage allowances no longer holds up an organization's session work. Setting or clearing a workspace allowance, setting a member rule and granting credits took the organization's membership fence exclusively, so each change waited for every request that was reading the organization's membership, and every later request (authentication, session creation, turn admission) queued behind the change. A burst of allowance updates across many workspaces stalled the whole organization. The changes now hold the fence shared, like the other membership readers: membership and administrator changes still exclude them, and changes to one workspace still run one at a time.
