---
"@opengeni/db": patch
---

Kept collection activity now finds each Knowledge entry by its primary key. For an organization the table statistics had not seen yet, the planner could pick an organization-led index for these one-id lookups and read the organization's whole range of it for each one. That made newest-first collection lists about 7% more expensive and made bulk imports into a new organization grow quadratically. Migration 2019 rewrites those lookups in `knowledge_entry_read` and `knowledge_collection_activity_refresh` to ask for the id alone, then checks the organization on the row. Results are unchanged.
