-- deployment-mode: rolling
-- A session may ask for a larger sandbox (`sandboxSize: "large"` on create),
-- for heavy work such as a full typecheck or database test suites. The size
-- is the session's and its shared box's: every session of a sandbox group
-- carries the group's size, and the code that creates the box reads it.
-- NULL is the standard size, which every existing session keeps.
--
-- Rolling: a nullable column without a default is catalog-only. A previous
-- binary never names it and its inserts leave it NULL, so it creates standard
-- boxes as before.
SET LOCAL lock_timeout = '5s';

ALTER TABLE sessions ADD COLUMN IF NOT EXISTS sandbox_size text;
-- Every existing row is NULL, so the bound is added NOT VALID: it holds for
-- every new write without scanning the table under its lock.
ALTER TABLE sessions ADD CONSTRAINT sessions_sandbox_size_chk
  CHECK (sandbox_size IS NULL OR sandbox_size = 'large') NOT VALID;
