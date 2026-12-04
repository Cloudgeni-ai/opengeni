-- deployment-mode: rolling
-- App sidebar badges, part 4 of 4: one person's mute of an app's badge,
-- beside their pin and archive of the same sidebar row.
--
-- Rolling: a new nullable column; the previous release neither reads nor
-- writes it.
SET LOCAL lock_timeout = '5s';

ALTER TABLE site_sidebar_states
  ADD COLUMN badge_muted_at timestamptz;
