-- deployment-mode: rolling
-- Columns for a schedule's inbox thread (1957 writes and reads them).
--
-- All nullable and catalog-only; the previous release never reads them.
-- `thread_aware` is added without a default, so every existing row and every
-- row the previous writer adds before 1957 stays null; 1957 sets the default
-- with its writer. It tells a note written before threads apart from a later
-- note that was posted without a turn (for example a schedule's blocker
-- notice), so only the former is matched by 1957's catch-up for notes from
-- before threads.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

ALTER TABLE opengeni_private.inbox_items
  ADD COLUMN thread_key text,
  ADD COLUMN posted_turn_id uuid,
  ADD COLUMN superseded_by_item_id uuid,
  ADD COLUMN thread_earlier_count integer,
  ADD COLUMN thread_run_at timestamptz,
  ADD COLUMN thread_run_id uuid,
  ADD COLUMN thread_aware boolean,
  ADD COLUMN thread_alerted_version integer;
COMMENT ON COLUMN opengeni_private.inbox_items.thread_key IS
  'For a notification the recipient''s own schedule posted: schedule:<task id>. Its open notes from other turns are superseded when one opens (1957). Null otherwise.';
COMMENT ON COLUMN opengeni_private.inbox_items.posted_turn_id IS
  'The turn that last posted a notification (1957); null for other kinds and older items.';
COMMENT ON COLUMN opengeni_private.inbox_items.superseded_by_item_id IS
  'The later note of the same thread that resolved this one (1957); null otherwise.';
COMMENT ON COLUMN opengeni_private.inbox_items.thread_earlier_count IS
  'For a thread''s current note: how many notes the thread has replaced (1957). Null otherwise.';
COMMENT ON COLUMN opengeni_private.inbox_items.thread_run_at IS
  'For a thread''s note, the newest run start it stands for (1957): its own run''s, or a newer one''s whose note it replaced. A late note from an older run never replaces it. Null otherwise.';
COMMENT ON COLUMN opengeni_private.inbox_items.thread_run_id IS
  'The scheduled run that posted a thread''s note (1957): a run''s own notes are never late against each other. Null otherwise.';
COMMENT ON COLUMN opengeni_private.inbox_items.thread_aware IS
  'True for items written since inbox threads (1954); null for older items.';
COMMENT ON COLUMN opengeni_private.inbox_items.thread_alerted_version IS
  'For a thread''s note: the content version the phone''s last alert for the thread shows (1957), set when the note alerts or silently repeats notes that did. An update in place moves past it, so only a note whose current content was alerted counts as repeated. On a note that left the inbox without being replaced, its alert may still show: no repeat is silent until a later alert of the thread clears it. Null otherwise.';
