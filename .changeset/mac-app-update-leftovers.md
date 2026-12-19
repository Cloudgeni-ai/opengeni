---
"@opengeni/api-router": patch
"@opengeni/db": patch
---

Connected Machines: the Mac agent's whole-app update no longer leaves copies of the app beside it. Each attempt staged a complete copy (several hundred MB) in a `.opengeni-app-update-*` directory that was kept after a failed exchange, after an interrupted or crashed attempt, or when removing it failed, and nothing ever removed old ones. The updater now removes its copy whenever the transaction settles, and the agent removes the copies earlier attempts left (and backups an interrupted install script left) under the update lock, on start and before each attempt. It removes all of them when the installed app verifies as the running release; otherwise it keeps the newest complete verified copy, and it removes nothing when nothing verifies. Results are logged, and an attempt that cannot remove an earlier staging copy fails as `signed_app_cleanup_failed` instead of adding another.

An agent waiting for idle with an update the server had given up as lost (for example after the machine slept) refused the new request from the same enrollment as `update_busy_updating` for good, and the server discarded the progress of the update it still carried. The agent now replaces its waiting update with the new request from the same enrollment, and for older agents the server takes the carried update back as the machine's update from its next progress report.
