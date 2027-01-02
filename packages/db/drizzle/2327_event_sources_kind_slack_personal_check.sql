-- deployment-mode: rolling
-- "Slack (your DMs)" (docs/design/automations-and-events.md): a source kind
-- 'slack_personal' that carries one person's direct messages with other people
-- in Slack. This adds the kind check again with it, and a check that such a
-- source always names its Slack account and owner and is private, both NOT
-- VALID so they take no long lock; 2328 validates them and 2329 drops the old
-- kind check. Every row the previous release writes satisfies them; it never
-- creates such a source, and its feed pump idles a feed it has no reader for.
SET LOCAL lock_timeout = '5s';

ALTER TABLE event_sources
  ADD CONSTRAINT event_sources_kind_v3_check CHECK (
    kind = ANY (ARRAY['webhook', 'github', 'slack', 'gmail', 'mcp', 'workspace', 'github_personal', 'slack_personal'])
  ) NOT VALID;

ALTER TABLE event_sources
  ADD CONSTRAINT event_sources_slack_personal_chk CHECK (
    kind <> 'slack_personal'
    OR (external_key IS NOT NULL AND owner_subject_id IS NOT NULL AND visibility = 'private')
  ) NOT VALID;
