-- deployment-mode: rolling
-- Vacuum the two largest chat tables before a fifth of their rows are dead, the
-- default. Old events move to files and their rows are deleted, and each
-- compaction updates a chat's model history. On a table with tens of millions of
-- rows the default leaves that space unusable for weeks, so the table grows
-- although it holds room. A run also has a price: it reads every index of the
-- table and can write a lot of WAL, so the limit isn't lower than 5%. Large
-- values are counted on their own.
ALTER TABLE session_events SET (
  autovacuum_vacuum_scale_factor = 0.05,
  toast.autovacuum_vacuum_scale_factor = 0.05
);
ALTER TABLE session_history_items SET (
  autovacuum_vacuum_scale_factor = 0.05,
  toast.autovacuum_vacuum_scale_factor = 0.05
);
