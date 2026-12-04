-- deployment-mode: rolling
-- App sidebar badges, part 3 of 4: a collection's optional badge rule, a
-- count filter and/or a "changed since you opened it" dot
-- (docs/site-data.md#sidebar-badges).
--
-- Rolling: a new nullable column with a NOT VALID check (no table scan); the
-- previous release neither reads nor writes it.
SET LOCAL lock_timeout = '5s';

ALTER TABLE site_data_collections
  ADD COLUMN badge jsonb,
  ADD CONSTRAINT site_data_collections_badge_check
    CHECK (badge IS NULL OR (jsonb_typeof(badge) = 'object' AND octet_length(badge::text) <= 32768)) NOT VALID;
