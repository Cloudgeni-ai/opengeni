-- deployment-mode: rolling
-- session_history_items_turn_position_idx (turn_id, position) WHERE turn_id IS
-- NOT NULL is not needed: every reader that filters by turn also filters by
-- workspace and session, which session_history_items_scope_turn_position_idx
-- (workspace_id, session_id, turn_id, position, same predicate) serves with the
-- same order, and the turn foreign key's ON DELETE SET NULL finds its rows
-- through session_history_items_turn_id_idx. On a production-size deployment it
-- was 0.76 GB with zero scans across a month of statistics. Dropping an index
-- only changes the catalog; the previous release keeps the same plans.
DROP INDEX IF EXISTS session_history_items_turn_position_idx;
