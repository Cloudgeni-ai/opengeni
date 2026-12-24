---
"@opengeni/db": patch
---

The database drops three indexes that nothing needs (migrations 2228, 2229 and 2230): `session_events_command_output_page_idx`, `session_history_items_turn_position_idx` and `usage_events_workspace_metric_idx`. Writing events, history and usage costs less, and a busy installation gets about 3 GB of disk back. The check that decides whether a sandbox is idle no longer reads all command output of a chat to learn that a command has been silent.
