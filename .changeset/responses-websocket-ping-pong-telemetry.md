---
"@opengeni/network": patch
"@opengeni/codex": patch
---

Persistent Responses WebSockets now send a protocol ping as each request starts and every 30 seconds while it streams, and record the answers. Each request's transport receipt carries `liveness` (pings sent, pongs received, time since the socket's last pong, socket age and the idle gap before a reused socket's request), and a Codex response timeout carries the same record as `socketLiveness` and `socketReused`. This is measurement only: a missing pong never closes, retires or retries a socket, a failed ping is ignored, and pongs never count as response progress or reset any timeout.
