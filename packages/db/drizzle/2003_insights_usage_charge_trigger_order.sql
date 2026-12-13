-- deployment-mode: rolling
-- Charge writes stop queueing behind the per-account ledger totals.
--
-- PostgreSQL fires a table's AFTER STATEMENT triggers in name order. 1972
-- named the ledger's charge queue triggers insights_usage_charge_insert,
-- _update and _delete, so each fired after the matching
-- credit_ledger_account_totals_ trigger, which updates the account's totals
-- row that every writer of the account contends on. The queue insert then
-- ran while that row lock was held, and one workspace's 64 writers
-- committed about 15% fewer charges a second (1,199-1,206 against
-- 1,379-1,470 before 1972). Renamed to sort first, the queue writes run
-- before the totals row is locked and the writers commit as before
-- (1,432-1,433 on the same machine and data); updates and deletes of
-- ledger rows get the same order.
-- Nothing names the triggers; their functions and behaviour are unchanged.
ALTER TRIGGER insights_usage_charge_insert ON credit_ledger_entries RENAME TO aa_insights_usage_charge_insert;
ALTER TRIGGER insights_usage_charge_update ON credit_ledger_entries RENAME TO aa_insights_usage_charge_update;
ALTER TRIGGER insights_usage_charge_delete ON credit_ledger_entries RENAME TO aa_insights_usage_charge_delete;
