-- deployment-mode: rolling
-- An administrator can give a member a custom set of permissions. The list of
-- names such a set may hold lacked `secrets:use` and `connections:personal`, so
-- a custom member could never use shared logins in their chats or connect their
-- own accounts. Both are added, with the new `secrets:personal` (one's own
-- private logins). Nobody's stored permissions change.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION opengeni_private.workspace_member_custom_permissions_valid(p_permissions jsonb)
RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path TO 'pg_catalog', 'pg_temp'
AS $$
  SELECT CASE
    WHEN pg_catalog.jsonb_typeof(p_permissions) IS DISTINCT FROM 'array' THEN false
    ELSE pg_catalog.jsonb_array_length(p_permissions) <= 128
      AND NOT EXISTS (
        SELECT 1
        FROM pg_catalog.jsonb_array_elements_text(p_permissions) permission(value)
        WHERE permission.value NOT IN (
        'members:manage', 'workspace:read', 'workspace:admin',
        'sessions:create', 'sessions:read', 'sessions:control', 'stream:view',
        'stream:control', 'stream:acknowledge', 'files:upload', 'files:read',
        'files:write', 'terminal:attach', 'documents:manage', 'documents:search',
        'scheduled_tasks:manage', 'scheduled_tasks:run', 'github:manage',
        'github:use', 'api_keys:manage', 'connections:read', 'connections:write',
        'connections:personal',
        'environments:manage', 'environments:use', 'variable-sets:list',
        'variable-sets:read', 'variable-sets:write', 'variable-sets:manage',
        'variable-sets:attach', 'variable-sets:use', 'secrets:list',
        'secrets:read', 'secrets:write', 'secrets:personal', 'secrets:use',
        'mcp_servers:attach', 'codemode:call',
        'goals:manage', 'enrollments:read', 'enrollments:manage', 'rigs:use',
        'rigs:manage', 'artifacts:read', 'artifacts:publish'
      )
    ) END
$$;
