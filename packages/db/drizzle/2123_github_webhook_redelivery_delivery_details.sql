-- deployment-mode: rolling
-- The GitHub webhook reconciler keeps what GitHub's delivery list says a
-- failed delivery was: its event, and the installation and repository it was
-- about. Before it gives a delivery up, the reconciler checks whether every
-- workspace source the delivery was meant for recorded it already (routes are
-- per installation, and a source takes only its allowed repositories), and it
-- names the event when it logs a give-up.
--
-- Three nullable columns without defaults: a catalog-only change, no rewrite
-- and no backfill. Rows written before this, or by replicas of the release
-- before (whose statements name their columns), keep NULL, which reads as
-- "not known": such a delivery is given up as before, and logged without its
-- event. The release with this migration also runs against a database
-- without it, as before.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

ALTER TABLE github_webhook_redelivery_states
  ADD COLUMN IF NOT EXISTS event text,
  ADD COLUMN IF NOT EXISTS installation_id bigint,
  ADD COLUMN IF NOT EXISTS repository_id bigint;
