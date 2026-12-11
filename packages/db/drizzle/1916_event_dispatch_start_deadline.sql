-- deployment-mode: rolling
-- A start deadline for an automation's claimed event runs. A dispatcher that
-- claimed runs and died before starting them (or before recording that the
-- start failed) left them pending with nothing due, so they waited for the
-- next event, possibly forever. A claim that returns runs to start now keeps
-- the automation due by this deadline, a minute later; the claim after it
-- returns the still-pending runs again. The column tells the intake that a
-- due time is only this deadline, so new events still run after the usual
-- few seconds.
--
-- Rolling: a nullable column, no rewrite. The previous release neither sets
-- nor reads it; while both run, an event arriving within the minute after a
-- current release's claim may wait for the deadline on a previous release's
-- intake.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

ALTER TABLE scheduled_task_event_settings
  ADD COLUMN IF NOT EXISTS dispatch_start_deadline_at timestamptz;
