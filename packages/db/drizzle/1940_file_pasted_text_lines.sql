-- deployment-mode: rolling
-- A long text a person pasted into the composer is sent as a text file. The
-- file keeps how many lines the paste had, so the message reads "Pasted
-- text · 31 lines" instead of a file name and a byte count. Written once
-- with the upload, never changed; null for every other file.
--
-- Rolling: a nullable column, no rewrite. The previous release neither sets
-- nor reads it, and its uploads simply carry no line count.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

ALTER TABLE files ADD COLUMN IF NOT EXISTS pasted_text_lines integer;
