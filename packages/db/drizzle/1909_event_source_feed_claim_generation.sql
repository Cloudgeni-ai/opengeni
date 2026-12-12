-- deployment-mode: rolling
-- A feed's claim generation. Every claim of a feed counts it up, and a read
-- records its events, advances the cursor and finishes only while its claim
-- is still the latest. A pump whose lease ran out while it read (a slow
-- source, a paused process) could otherwise write its older cursor over the
-- one a later claim already stored.
--
-- Rolling: a constant default needs no table rewrite and carries every
-- existing feed at generation 0. The previous release neither counts nor
-- checks it, so its writes behave as before; a feed it claims keeps its
-- generation and the current release's check still holds against it.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

ALTER TABLE event_source_feeds
  ADD COLUMN IF NOT EXISTS claim_generation bigint NOT NULL DEFAULT 0;
