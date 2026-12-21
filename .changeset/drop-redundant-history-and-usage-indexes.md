---
"@opengeni/db": patch
---

Drop two indexes nothing reads (migrations 2089 and 2090): `usage_events_workspace_metric_idx`, an exact prefix of `usage_events_workspace_metric_page_idx`, and `session_history_items_turn_position_idx`, whose turn-scoped readers all use the workspace- and session-scoped index. Writes stop maintaining them and the database stops storing them.
