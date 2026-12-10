-- deployment-mode: rolling
-- opengeni:batched-backfill batch-size=500 lock-timeout=5s statement-timeout=120s
-- opengeni:post-release
-- online-safety-exception: unbatched-data: each transaction classifies at most 500 debits of one account and workspace selected by LIMIT through the 1882 partial index, committing before the next batch.
-- Records the spend source (1881) of every debit written before the
-- trigger. One transaction per batch: it takes the first unclassified
-- debit, scopes the transaction to its account and workspace
-- (transaction-local, as the session tables' policies expect) and asks the
-- database to classify up to 500 unclassified debits of that same scope, by
-- naming spend_source in an UPDATE (the trigger computes the value; the one
-- written here is ignored). Debits of a deleted workspace (workspace_id NULL)
-- have no turn to read and are classified from their own attribution. The
-- owner reads and updates the debits through 1881's owner-only policies,
-- opened for this file alone by migrate.ts. Rows only gain the two columns:
-- amounts, origins and totals are untouched, and the totals trigger takes no
-- lock for them. Optional: readers count an unclassified debit as other.
-- Debits are taken in index order (account, workspace, id), and the migration
-- connection remembers where the last batch started (session setting keyed by
-- schema). Every unclassified debit sorts at or after that position, because
-- each batch starts at the first unclassified one and new debits are
-- classified on insert, so the next batch seeks there instead of walking the
-- index entries of every debit already classified (dead until vacuum, or kept
-- by an old snapshot); it passes at most the previous batch's entries.
-- Without the setting, as on another connection, it starts from the first
-- debit: slower, equally correct.
WITH saved AS MATERIALIZED (
  SELECT substr(value, 33) AS position
  FROM (SELECT pg_catalog.current_setting('opengeni.credit_spend_source_backfill_from', true) AS value) setting
  WHERE left(value, 32) = pg_catalog.md5(pg_catalog.current_schema())
    AND substr(value, 33) ~ '^[0-9a-f-]{36}/([0-9a-f-]{36})?/[0-9a-f-]{36}$'
), resume AS MATERIALIZED (
  SELECT split_part(saved.position, '/', 1)::uuid AS account_id,
    nullif(split_part(saved.position, '/', 2), '')::uuid AS workspace_id,
    split_part(saved.position, '/', 3)::uuid AS id
  FROM (SELECT 1) one
  LEFT JOIN saved ON true
), next_scope AS MATERIALIZED (
  SELECT entry.account_id, entry.workspace_id, entry.id,
    set_config('opengeni.account_id', entry.account_id::text, true) AS scoped_account,
    set_config('opengeni.workspace_id', coalesce(entry.workspace_id::text, ''), true) AS scoped_workspace,
    set_config('opengeni.credit_spend_source_backfill_from',
      pg_catalog.md5(pg_catalog.current_schema()) || entry.account_id::text || '/'
        || coalesce(entry.workspace_id::text, '') || '/' || entry.id::text, false) AS resume_from
  FROM resume
  CROSS JOIN LATERAL (
    SELECT step.account_id, step.workspace_id, step.id
    FROM (
      -- No saved position: the first unclassified debit.
      (SELECT 0 AS step, candidate.account_id, candidate.workspace_id, candidate.id
        FROM credit_ledger_entries candidate
        WHERE resume.account_id IS NULL
          AND candidate.spend_source IS NULL AND candidate.amount_micros < 0
        ORDER BY candidate.account_id, candidate.workspace_id, candidate.id
        LIMIT 1)
      UNION ALL
      -- The same workspace, from the saved debit.
      (SELECT 1, candidate.account_id, candidate.workspace_id, candidate.id
        FROM credit_ledger_entries candidate
        WHERE candidate.account_id = resume.account_id
          AND candidate.workspace_id = resume.workspace_id AND candidate.id >= resume.id
          AND candidate.spend_source IS NULL AND candidate.amount_micros < 0
        ORDER BY candidate.id
        LIMIT 1)
      UNION ALL
      -- A later workspace of the same account.
      (SELECT 2, candidate.account_id, candidate.workspace_id, candidate.id
        FROM credit_ledger_entries candidate
        WHERE candidate.account_id = resume.account_id
          AND candidate.workspace_id > resume.workspace_id
          AND candidate.spend_source IS NULL AND candidate.amount_micros < 0
        ORDER BY candidate.workspace_id, candidate.id
        LIMIT 1)
      UNION ALL
      -- The account's debits of deleted workspaces (NULL sorts last): all of
      -- them after a workspace, or from the saved debit.
      (SELECT 3, candidate.account_id, candidate.workspace_id, candidate.id
        FROM credit_ledger_entries candidate
        WHERE candidate.account_id = resume.account_id AND candidate.workspace_id IS NULL
          AND resume.workspace_id IS NOT NULL
          AND candidate.spend_source IS NULL AND candidate.amount_micros < 0
        ORDER BY candidate.workspace_id, candidate.id
        LIMIT 1)
      UNION ALL
      (SELECT 3, candidate.account_id, candidate.workspace_id, candidate.id
        FROM credit_ledger_entries candidate
        WHERE candidate.account_id = resume.account_id AND candidate.workspace_id IS NULL
          AND resume.workspace_id IS NULL AND candidate.id >= resume.id
          AND candidate.spend_source IS NULL AND candidate.amount_micros < 0
        ORDER BY candidate.workspace_id, candidate.id
        LIMIT 1)
      UNION ALL
      -- A later account.
      (SELECT 4, candidate.account_id, candidate.workspace_id, candidate.id
        FROM credit_ledger_entries candidate
        WHERE candidate.account_id > resume.account_id
          AND candidate.spend_source IS NULL AND candidate.amount_micros < 0
        ORDER BY candidate.account_id, candidate.workspace_id, candidate.id
        LIMIT 1)
    ) step
    ORDER BY step.step
    LIMIT 1
  ) entry
), batch AS MATERIALIZED (
  -- Up to 500 debits of the scope from its first unclassified one, in index
  -- order (ordering by workspace too keeps it a plain index range for the
  -- NULL workspace).
  SELECT pending.id
  FROM next_scope
  CROSS JOIN LATERAL (
    (SELECT candidate.id
      FROM credit_ledger_entries candidate
      WHERE candidate.account_id = next_scope.account_id
        AND candidate.workspace_id = next_scope.workspace_id AND candidate.id >= next_scope.id
        AND candidate.spend_source IS NULL AND candidate.amount_micros < 0
      ORDER BY candidate.workspace_id, candidate.id
      LIMIT 500)
    UNION ALL
    (SELECT candidate.id
      FROM credit_ledger_entries candidate
      WHERE candidate.account_id = next_scope.account_id AND candidate.workspace_id IS NULL
        AND next_scope.workspace_id IS NULL AND candidate.id >= next_scope.id
        AND candidate.spend_source IS NULL AND candidate.amount_micros < 0
      ORDER BY candidate.workspace_id, candidate.id
      LIMIT 500)
  ) pending
)
UPDATE credit_ledger_entries entry
SET spend_source = 'other'
FROM batch
WHERE entry.id = batch.id AND entry.spend_source IS NULL
RETURNING entry.id
