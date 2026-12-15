-- deployment-mode: rolling
-- online-safety-exception: constraint-validation: the table holds one row per organization and the new column is null in every row, so validation is a trivial scan under the five second lock timeout
-- An organization can count usage that spends no Opengeni credits toward the
-- per-person limit for Personal workspaces (1147), at list price, as a shared
-- workspace's budget already can with unbilledUsage 'list_price'. Whatever
-- pays for the call (the person's own model plans or keys, workspace keys, or
-- models the deployment pays for where credits aren't billed), the same rule
-- applies: the allowance triggers queue every unbilled call with a list price,
-- and usage_allowance_counts_unbilled decides whether it counts.
--
-- Null, like 'ignore', counts only credits, so every existing organization
-- keeps exactly today's behavior until an owner or admin opts in. A Personal
-- workspace's own budget still decides for itself.
--
-- The previous release names its columns when it reads and writes these
-- preferences, so it ignores the new column and leaves it unchanged; its
-- folds call the function by name, so they apply the new rule at once, which
-- counts nothing new until an organization opts in.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

ALTER TABLE organization_privacy_preferences
  ADD COLUMN personal_workspace_unbilled_usage text;

ALTER TABLE organization_privacy_preferences
  ADD CONSTRAINT organization_privacy_preferences_personal_unbilled_usage_chk
  CHECK (personal_workspace_unbilled_usage IS NULL
    OR personal_workspace_unbilled_usage IN ('ignore', 'list_price')) NOT VALID;

ALTER TABLE organization_privacy_preferences
  VALIDATE CONSTRAINT organization_privacy_preferences_personal_unbilled_usage_chk;

COMMENT ON COLUMN organization_privacy_preferences.personal_workspace_unbilled_usage IS 'How usage that spends no Opengeni credits counts in a Personal workspace without a budget of its own: list_price counts it at list price toward personal_workspace_monthly_credits and its usage reads. Null or ignore: only credits count.';

DO $install$
DECLARE
  data_schema text := current_schema();
BEGIN
  -- A workspace's own budget decides. Without one, a Personal workspace
  -- follows its organization. Its callers, the fold and the read, run as the
  -- owner with the workspace's account context and allowance capability
  -- open, which is what lets them see the organization's row and the
  -- membership naming this Personal workspace. Anywhere else it sees
  -- neither and answers false, today's rule; it never raises.
  -- (get_workspace_kind would raise unless the session's workspace is this
  -- one.) Still an invoker, as 2020 made it, for the runtime posture.
  -- plpgsql, not sql: a sql function with a pinned search_path is never
  -- inlined and is planned again by every statement that calls it, row
  -- security policies included. plpgsql keeps its plans for the session and
  -- returns before touching a table when the workspace has a budget or the
  -- organization hasn't opted in.
  EXECUTE format($create$
CREATE OR REPLACE FUNCTION usage_allowance_counts_unbilled(p_account uuid, p_workspace uuid, p_config jsonb)
  RETURNS boolean
  LANGUAGE plpgsql STABLE
  SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
  AS $body$
BEGIN
  IF p_config IS NOT NULL THEN
    RETURN coalesce(p_config->>'unbilledUsage' = 'list_price', false);
  END IF;
  PERFORM 1 FROM organization_privacy_preferences preferences
    WHERE preferences.account_id = p_account
      AND preferences.personal_workspace_unbilled_usage = 'list_price';
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  RETURN EXISTS (SELECT 1 FROM organization_memberships membership
    WHERE membership.account_id = p_account AND membership.personal_workspace_id = p_workspace);
END
$body$
$create$, data_schema);
END
$install$;

REVOKE ALL ON FUNCTION usage_allowance_counts_unbilled(uuid, uuid, jsonb) FROM PUBLIC;
