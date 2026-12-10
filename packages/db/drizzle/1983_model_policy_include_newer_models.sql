-- deployment-mode: rolling
-- Whether a model allowlist also allows newer versions of the models it lists:
-- a newer model the deployment catalog declares as replacing a listed one
-- (`supersedes`) on the same provider route, credential source, billing,
-- cost class and residency. One flag on each place an allowlist is saved:
-- a workspace's own policy and its organization's ceiling.
--
-- Nullable with no default, and null reads as false, so every saved policy
-- keeps its exact meaning until its owner turns this on. Rolling: a
-- catalog-only change. The previous release neither reads nor writes either
-- column, so it keeps matching exact ids (an opted-in policy reads as exact
-- on its pods, which is narrower, never wider), and its updates name their
-- columns, so a value saved by this release stays. No backfill.
--
-- A row without a model list (null: every model, or providers only) never
-- keeps the choice: a BEFORE trigger on both tables sets it false on every
-- insert and update that leaves allowed_models null. The previous release
-- clears a list without naming this column, so without the trigger a choice
-- saved by this release would survive that clear, and a list saved later
-- by a client that omits the field would silently inherit it. The trigger
-- function is SECURITY INVOKER and touches only the row being written, so
-- readiness checks of the previous release accept it; both tables are
-- small, and ADD COLUMN already holds a stronger lock than CREATE TRIGGER.
SET LOCAL lock_timeout = '5s';

ALTER TABLE workspace_model_policies
  ADD COLUMN IF NOT EXISTS include_newer_models boolean;
ALTER TABLE organization_model_defaults
  ADD COLUMN IF NOT EXISTS include_newer_models boolean;

CREATE FUNCTION clear_model_policy_include_newer_models() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.allowed_models IS NULL THEN
    NEW.include_newer_models := false;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION clear_model_policy_include_newer_models() FROM PUBLIC;
COMMENT ON FUNCTION clear_model_policy_include_newer_models() IS 'A model policy without a model list never keeps include_newer_models, whichever release clears the list.';

CREATE TRIGGER workspace_model_policies_include_newer_models
  BEFORE INSERT OR UPDATE ON workspace_model_policies
  FOR EACH ROW EXECUTE FUNCTION clear_model_policy_include_newer_models();
CREATE TRIGGER organization_model_defaults_include_newer_models
  BEFORE INSERT OR UPDATE ON organization_model_defaults
  FOR EACH ROW EXECUTE FUNCTION clear_model_policy_include_newer_models();
