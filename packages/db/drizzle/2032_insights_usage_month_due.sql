-- deployment-mode: rolling
-- A constant default enrolls existing scopes without rewriting them. New
-- scopes (including old workers' inserts) inherit it too. Discovery only
-- starts after the index and the new maintenance implementation land.
ALTER TABLE opengeni_private.insights_usage_day_rollup_scopes
  ADD COLUMN month_due timestamp with time zone NOT NULL DEFAULT '-infinity';
