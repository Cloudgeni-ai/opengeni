---
"@opengeni/contracts": patch
"@opengeni/db": patch
"@opengeni/runtime": patch
"@opengeni/react": patch
"@opengeni/api-router": patch
"@opengeni/worker-bundle": patch
---

Scheduled runs that can't use their chat now say why. A schedule whose owner can't use the chat it runs in records a permanent `scheduled_target_chat_unavailable` refusal instead of retrying to exhaustion, and its owner is told. A turn stopped because an attached tool server refused access carries the code `mcp_server_access_refused`, and the schedule notice names that cause. Schedules keep running as before.
