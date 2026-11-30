-- deployment-mode: rolling
-- Package duties (docs/app-packages.md#duties): the duties an installed
-- package declared, kept with its install so a turn can read every installed
-- app's duties in one query. [{ "id", "collection", "key", "start"?, "finish"? }]
--
-- Rolling: a column with a constant default (no table rewrite). The previous
-- release never reads it and its upserts leave it at the default.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

ALTER TABLE app_package_installs
  ADD COLUMN duties jsonb NOT NULL DEFAULT '[]'::jsonb;

COMMENT ON COLUMN app_package_installs.duties IS
  'Duties the installed package declared: how working agents keep the app current in their own turn.';
