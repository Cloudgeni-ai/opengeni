-- deployment-mode: rolling
-- An imported Office file can hold content its editable copy does not, such as
-- charts or comments. The kinds left out are kept with the artifact, as short
-- codes, so people see them whenever they open it. Null means none.
--
-- A nullable column without a default: no rewrite and no scan. The previous
-- release never reads or writes it.
SET LOCAL lock_timeout = '5s';
ALTER TABLE editable_artifacts ADD COLUMN import_left_out jsonb;
