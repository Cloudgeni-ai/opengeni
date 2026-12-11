-- deployment-mode: rolling
-- Classify Nango-backed connections in the content-free lifecycle facts.
-- Since #7700 a Nango connection is stored under the `nango:<integration
-- key>` provider domain (for example `nango:gmail`, `nango:x`), which matched
-- no host rule, so `connection.created` and `connection.revoked` facts for
-- Gmail, Google Calendar, Google Drive and X were recorded as `other`. The key
-- names the service, so its first `-`-separated word (or a known multi-word
-- prefix) maps to the same closed class as the native connector; an unknown
-- key stays `other`. This mirrors `nangoConnectionClass` in
-- @opengeni/contracts, which the browser uses for PostHog, and a PostgreSQL
-- test keeps the two identical. Host rules are unchanged.
-- The function is pure and only called by the capture triggers, so old and
-- new binaries share it. Facts already exported keep their class: the export
-- is append-only and deduplicated by fact id.
CREATE OR REPLACE FUNCTION opengeni_private.product_lifecycle_connection_class(p_provider_domain text) RETURNS text
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT CASE
    WHEN host LIKE 'nango:%' THEN CASE
      WHEN nango_key = 'azure-devops' OR nango_key LIKE 'azure-devops-%' THEN 'azure_devops'
      WHEN nango_key = 'one-drive' OR nango_key LIKE 'one-drive-%' THEN 'microsoft'
      WHEN nango_word IN ('gmail', 'google', 'youtube') THEN 'google'
      WHEN nango_word = 'slack' THEN 'slack'
      WHEN nango_word = 'github' THEN 'github'
      WHEN nango_word = 'gitlab' THEN 'gitlab'
      WHEN nango_word = 'bitbucket' THEN 'bitbucket'
      WHEN nango_word IN ('microsoft', 'ms', 'office365', 'outlook', 'teams', 'sharepoint',
        'onedrive') THEN 'microsoft'
      WHEN nango_word = 'linear' THEN 'linear'
      WHEN nango_word IN ('atlassian', 'jira', 'confluence') THEN 'atlassian'
      WHEN nango_word = 'notion' THEN 'notion'
      WHEN nango_word = 'supabase' THEN 'supabase'
      WHEN nango_word = 'datadog' THEN 'datadog'
      WHEN nango_word = 'posthog' THEN 'posthog'
      WHEN nango_word = 'openai' THEN 'openai'
      WHEN nango_word IN ('x', 'twitter') THEN 'x'
      ELSE 'other'
    END
    WHEN host = 'slack.com' OR host LIKE '%.slack.com' THEN 'slack'
    WHEN host = 'github.com' OR host LIKE '%.github.com' THEN 'github'
    WHEN host = 'gitlab.com' OR host LIKE '%.gitlab.com' THEN 'gitlab'
    WHEN host = 'dev.azure.com' OR host LIKE '%.visualstudio.com' THEN 'azure_devops'
    WHEN host = 'bitbucket.org' OR host LIKE '%.bitbucket.org' THEN 'bitbucket'
    WHEN host IN ('google.com', 'googleapis.com')
      OR host LIKE '%.google.com' OR host LIKE '%.googleapis.com' THEN 'google'
    WHEN host IN ('microsoft.com', 'office.com', 'microsoftonline.com')
      OR host LIKE '%.microsoft.com' OR host LIKE '%.office.com'
      OR host LIKE '%.microsoftonline.com' THEN 'microsoft'
    WHEN host = 'linear.app' OR host LIKE '%.linear.app' THEN 'linear'
    WHEN host IN ('atlassian.com', 'atlassian.net')
      OR host LIKE '%.atlassian.com' OR host LIKE '%.atlassian.net' THEN 'atlassian'
    WHEN host IN ('notion.so', 'notion.com')
      OR host LIKE '%.notion.so' OR host LIKE '%.notion.com' THEN 'notion'
    WHEN host IN ('supabase.com', 'supabase.co')
      OR host LIKE '%.supabase.com' OR host LIKE '%.supabase.co' THEN 'supabase'
    WHEN host IN ('datadoghq.com', 'datadog.com', 'datadoghq.eu')
      OR host LIKE '%.datadoghq.com' OR host LIKE '%.datadog.com'
      OR host LIKE '%.datadoghq.eu' THEN 'datadog'
    WHEN host = 'posthog.com' OR host LIKE '%.posthog.com' THEN 'posthog'
    WHEN host IN ('openai.com', 'chatgpt.com')
      OR host LIKE '%.openai.com' OR host LIKE '%.chatgpt.com' THEN 'openai'
    WHEN host IN ('x.com', 'twitter.com')
      OR host LIKE '%.x.com' OR host LIKE '%.twitter.com' THEN 'x'
    ELSE 'other'
  END
  FROM (SELECT host, substr(host, 7) AS nango_key, split_part(substr(host, 7), '-', 1) AS nango_word
    FROM (SELECT lower(btrim(coalesce(p_provider_domain, ''))) AS host) normalized) domain
$$;

REVOKE ALL ON FUNCTION opengeni_private.product_lifecycle_connection_class(text) FROM PUBLIC;
