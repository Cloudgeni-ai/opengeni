-- deployment-mode: rolling
ALTER TABLE session_history_items
  VALIDATE CONSTRAINT session_history_items_item_file_check;
ALTER TABLE session_history_items
  VALIDATE CONSTRAINT session_history_items_item_file_fk;
