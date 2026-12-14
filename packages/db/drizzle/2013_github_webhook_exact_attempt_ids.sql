-- deployment-mode: rolling
-- online-safety-exception: unbatched-data: github_webhook_delivery_states holds a few hundred rows at most (failed or redelivered deliveries of the last three days) and github_webhook_reconciliations one row per GitHub App, so emptying and resetting them here is instant.
-- The GitHub webhook reconciler rebuilds its saved delivery states with
-- exact attempt ids.
--
-- GitHub's webhook delivery attempt ids are past 2^53, and the release that
-- added github_webhook_delivery_states (2011) parsed them as JavaScript
-- numbers, so it saved rounded ids. A redelivery request naming a rounded id
-- gets a 404 and gives the delivery up, and a later read of the exact id
-- doesn't replace a rounded one that is larger. So the saved states are
-- dropped, with the scan position and settled_before: the next scan reads
-- GitHub's whole three-day record again, resumable across passes, and saves
-- every failed delivery with its exact id. Deliveries already given up after
-- a 404 are found again and redelivered; the receiver skips any it already
-- handled by their X-GitHub-Delivery id.
--
-- Where the previous release never ran 2011's reconciler (it never wrote
-- these), this only makes the first scan read the whole three days.
-- A pass already running is fenced off (a new claim generation, no lease),
-- so it saves nothing more.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

-- Both tables force row security; NO FORCE lets this owner see their rows
-- (the application role stays policy-bound) within this transaction.
ALTER TABLE github_webhook_delivery_states NO FORCE ROW LEVEL SECURITY;
DELETE FROM github_webhook_delivery_states;
ALTER TABLE github_webhook_delivery_states FORCE ROW LEVEL SECURITY;

ALTER TABLE github_webhook_reconciliations NO FORCE ROW LEVEL SECURITY;
UPDATE github_webhook_reconciliations
SET scanned_through_at = NULL,
  scan_cursor = NULL,
  scan_top_at = NULL,
  scan_failures = 0,
  settled_before = NULL,
  claim_generation = claim_generation + 1,
  lease_until = NULL,
  updated_at = now();
ALTER TABLE github_webhook_reconciliations FORCE ROW LEVEL SECURITY;
