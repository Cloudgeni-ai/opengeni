-- deployment-mode: rolling
-- The MCP operation ledger (capture, read, claim, release and settle of a
-- recoverable tool operation) took the organization's
-- `organization-membership:<account>` advisory key exclusively. It only reads
-- under that key: the turn's principal, its organization membership and
-- revision, and its workspace membership, to authorize the call. Its writes
-- go to the operation ledger and are serialized by the attempt row
-- (FOR UPDATE OF the attempt) and by the operation's own
-- `mcp-operation:<operation>` key and row lock, never by membership.
--
-- Holding the organization key exclusively made every tool operation wait
-- for every request reading the organization's membership, and, because
-- Postgres grants a lock queue in order, made every later shared reader
-- (request authentication, session creation, turn admission) wait behind it.
-- Tool operations of different sessions of one organization also ran one at a
-- time.
--
-- The ledger now holds the key shared, like every other membership reader.
-- Membership and administrator changes still take it exclusively, so an
-- operation still authorizes against a membership no writer can change until
-- it commits. Nothing later in the same transaction takes the key
-- exclusively (the ledger only reads sessions and workspaces with share locks,
-- so their membership-keyed triggers never fire), so the shared hold is never
-- upgraded.
--
-- Rolling: callers take no membership fence before calling the ledger, so
-- the previous and the new binary behave the same against either definition.
-- CREATE OR REPLACE keeps the owner and EXECUTE grants; only the anchored
-- lock statement changes, and the anchor must appear exactly once.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $install$
DECLARE
  anchor constant text :=
    'PERFORM pg_advisory_xact_lock(hashtextextended(''organization-membership:'' || v_account::text,0));';
  definition text;
BEGIN
  definition := pg_catalog.pg_get_functiondef(
    pg_catalog.to_regprocedure('opengeni_private.mcp_operation_command_scoped(jsonb,text,jsonb)'));
  IF definition IS NULL
    OR length(definition) - length(replace(definition, anchor, '')) <> length(anchor)
    OR strpos(definition, 'FOR UPDATE OF a;') = 0
    OR strpos(definition, 'PERFORM pg_advisory_xact_lock(hashtextextended(''mcp-operation:'' || v_op::text,0));') = 0
  THEN
    RAISE EXCEPTION 'unexpected mcp_operation_command_scoped definition' USING ERRCODE = '55000';
  END IF;
  EXECUTE replace(definition, anchor,
    'PERFORM pg_advisory_xact_lock_shared(hashtextextended(''organization-membership:'' || v_account::text,0));');
END
$install$;
