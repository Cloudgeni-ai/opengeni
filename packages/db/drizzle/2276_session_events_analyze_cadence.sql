-- deployment-mode: rolling
-- Refresh the planner's statistics of session_events after 1% of its rows have
-- changed instead of the default 10%. On a table with tens of millions of
-- events the default lets days pass. A workspace that becomes busy meanwhile is
-- unknown to the statistics: PostgreSQL then expects one row from any index that
-- starts with the workspace, and may scan all of the workspace's events for a
-- lookup that another index answers with two rows. Vacuum keeps its defaults.
ALTER TABLE session_events SET (autovacuum_analyze_scale_factor = 0.01);
