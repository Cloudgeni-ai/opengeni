-- deployment-mode: rolling
-- contract-step: since #8881 (migrations 2005 to 2007) no binary upserts against either index; writes use the default-only indexes workspace_cloud_identities_default_uq and workspace_aws_roles_default_uq, and the previous release refuses a second identity only through these indexes, so it now adds one as the next release does
-- Dropping them lets a workspace have more than one identity per cloud.
SET LOCAL lock_timeout = '5s';
DROP INDEX IF EXISTS workspace_cloud_identities_workspace_cloud_uq;
DROP INDEX IF EXISTS workspace_aws_roles_workspace_uq;
