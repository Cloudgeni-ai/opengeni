-- deployment-mode: rolling
-- Per-account pacing of scheduled task starts (docs/scheduled-task-access.md,
-- "Start pacing"). Many schedules of one organization that fire at the same
-- instant (a daily 09:00 is common) each start a run: a session, a turn, a
-- claim and its tool preparation. Started together they made the database's
-- busiest minute of the day, mostly by growing every connection pool at once
-- and planning each statement on cold backends. A fire now reserves the next
-- start slot of its account and waits for it, so such starts follow each other
-- a couple of seconds apart, never more than a bounded delay late.
--
-- One row per account holds the next free slot. Rows hold no task, actor or
-- content and grant no authority.
--
-- Rolling: a new FORCE-RLS table with a policy, which the previous release's
-- posture check tolerates. That release starts scheduled runs at once and
-- never reads it.
SET LOCAL lock_timeout = '5s';
CREATE TABLE IF NOT EXISTS scheduled_task_start_pacing (
    account_id uuid NOT NULL REFERENCES managed_accounts(id) ON DELETE CASCADE,
    next_start_at timestamp with time zone NOT NULL,
    CONSTRAINT scheduled_task_start_pacing_pkey PRIMARY KEY (account_id)
);

ALTER TABLE scheduled_task_start_pacing ENABLE ROW LEVEL SECURITY;
ALTER TABLE scheduled_task_start_pacing FORCE ROW LEVEL SECURITY;
CREATE POLICY account_isolation ON scheduled_task_start_pacing
  USING (opengeni_private.account_rls_visible(account_id))
  WITH CHECK (opengeni_private.account_rls_visible(account_id));

REVOKE ALL ON TABLE scheduled_task_start_pacing FROM PUBLIC;
DO $opengeni_scheduled_task_start_pacing_grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengeni_app') THEN
    REVOKE ALL ON TABLE scheduled_task_start_pacing FROM opengeni_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE scheduled_task_start_pacing TO opengeni_app;
  END IF;
END
$opengeni_scheduled_task_start_pacing_grants$;
