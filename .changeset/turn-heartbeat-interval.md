---
"@opengeni/core": minor
"@opengeni/worker-bundle": patch
---

A running turn heartbeats every 3 seconds instead of every 500 ms while its session's live events would announce a Stop, Steer or recovery, and at once and every 500 ms when one is announced or could be missed. Temporal and its database do about a quarter of the heartbeat work. A Stop no longer waits for a slow message broker to confirm its live event before the turn is cancelled. `@opengeni/core` exports the new interval as `TURN_ACTIVITY_HEARTBEAT_INTERVAL_MS`.
