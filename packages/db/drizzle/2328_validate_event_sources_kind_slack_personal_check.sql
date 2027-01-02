-- deployment-mode: rolling
-- Validate 2327's checks. VALIDATE takes SHARE UPDATE EXCLUSIVE, so reads and
-- writes continue while it scans; every existing row satisfies them, as the
-- old kind check is stricter and no row has the new kind yet.
SET LOCAL lock_timeout = '5s';

ALTER TABLE event_sources VALIDATE CONSTRAINT event_sources_kind_v3_check;
ALTER TABLE event_sources VALIDATE CONSTRAINT event_sources_slack_personal_chk;
