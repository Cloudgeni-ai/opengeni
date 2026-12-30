-- deployment-mode: rolling
-- online-safety-exception: constraint-validation: site_tool_allowances holds one row per tool a person chose "Always allow" for in an app, a handful per deployment, and both columns are new and empty
-- Remember which provider account an "Always allow for this Site" choice was
-- made for, so signing in to another account on the same connection asks again.
-- Both columns are hashes, never a name or an address. Null means no account
-- was recorded: such a choice keeps working and gets one when it is next used.
-- Old binaries neither read nor write the columns.
ALTER TABLE site_tool_allowances
  ADD COLUMN account_identity_key text,
  ADD COLUMN account_label_hash text,
  ADD CONSTRAINT site_tool_allowances_account_check CHECK (
    (account_identity_key IS NULL) = (account_label_hash IS NULL)
    AND (account_identity_key IS NULL OR account_identity_key ~ '^[0-9a-f]{64}$')
    AND (account_label_hash IS NULL OR account_label_hash ~ '^[0-9a-f]{64}$')
  );
