-- deployment-mode: rolling
-- When a model provider's safety systems refuse a request, the provider can
-- say why: a category and an explanation. The attempt now keeps them, for the
-- person reading the failed chat. They stay off the turn.failed event, which
-- agents, webhooks and embedded chats read. The column is nullable and
-- additive: an earlier release never names it, and its writes leave it NULL.
ALTER TABLE session_turn_attempts ADD COLUMN IF NOT EXISTS provider_refusal jsonb;
-- Every existing row is NULL, so the bound is added NOT VALID: it holds for
-- every new write without scanning the table under its lock.
ALTER TABLE session_turn_attempts ADD CONSTRAINT session_turn_attempts_provider_refusal_bounds
  CHECK (provider_refusal IS NULL OR (jsonb_typeof(provider_refusal) = 'object' AND octet_length(provider_refusal::text) <= 65536))
  NOT VALID;
