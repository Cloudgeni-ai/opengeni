---
"@opengeni/db": patch
---

Migration 2088 no longer stops schedule and artifact traffic while it runs. Its backfill set seven FORCE-RLS tables (including `scheduled_tasks`, `workspace_artifacts` and `workspace_artifact_versions`) to `NO FORCE ROW LEVEL SECURITY` and held their `ACCESS EXCLUSIVE` locks for the whole scan. On a database that has not applied 2088 yet, the runner now runs `2092_app_data_audience_schema.sql` (2088's schema alone, idempotent) in its place through the new `SUPERSEDED_MIGRATIONS` map; 2093-2099 add owner-only policies, 2100 sets the audiences in batches of 500 with only row locks, 2101 checks that every target the previous release restricts is members-only with its marker, and 2102-2108 drop the policies and the temporary flag. A database that already ran 2088 is left as it was and ends in the same schema. Databases migrated with 6.61.0's package already ran the original 2088; anyone still to apply it should upgrade to this release first.
