-- deployment-mode: rolling
-- NULL is every existing row and every write by an older worker: the images are
-- sent as before. The stored item is never changed.
SET LOCAL lock_timeout = '300ms';
SET LOCAL statement_timeout = '1min';

ALTER TABLE session_history_items ADD COLUMN IF NOT EXISTS image_note text;
COMMENT ON COLUMN session_history_items.image_note IS
  'This tool result''s images are sent to the model as a note: older (swapped to make room) or too_large (never fit their own step). NULL: sent as images.';
