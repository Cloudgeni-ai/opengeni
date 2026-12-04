-- deployment-mode: rolling
-- Organization owners and admins can turn off the unusual credit spending
-- alert. It stays on for every organization until someone turns it off.
--
-- `funded` remembers that the account's ledger has held unrestricted funding.
-- The ledger is append-only, so once true it stays true, and the per-minute
-- alert sample no longer has to search the whole ledger for it.
--
-- Rolling: columns with constant defaults (no table rewrite, no backfill).
-- The previous release reads this table with `select *` and ignores the extra
-- columns, never writes them, and its inserts take the defaults, so it keeps
-- alerting exactly as before. `funded` false only means "not yet seen": the
-- new sample then searches the ledger as before.
SET LOCAL lock_timeout = '5s';

ALTER TABLE billing_credit_alert_settings
  ADD COLUMN unusual_spend_alerts_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN funded boolean NOT NULL DEFAULT false;
