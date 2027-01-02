-- deployment-mode: rolling
-- A saved message keeps the accounts it was sent with, including the address
-- each account had then. When an account's address changed before the message
-- started, this trigger refused the whole message, and the chat stood still
-- with "Permission needed" although no permission was missing.
--
-- The account itself is still proven by its exact id, owner, kind, active
-- authority and origin workspace, and the snapshot stores the address the
-- account has now, never the one in the message. The worker already leaves out
-- a connector whose address no longer matches the message and says so, while
-- the rest of the message runs (`account_setup_changed`). So the address is no
-- longer a reason to refuse here.
--
-- One function only: owner, grants and settings stay, no table is locked or
-- rewritten, and the previous release calls it the same way.
SET LOCAL lock_timeout = '5s';

DO $moved_address$
DECLARE
  routine constant regprocedure :=
    'opengeni_private.capture_accepted_turn_connection_authorities()'::regprocedure;
  definition text := pg_catalog.pg_get_functiondef(routine);
  comparison constant text :=
    '\s+(AND|OR) lower\(connection_row\.provider_domain\) IS (NOT )?DISTINCT FROM lower\(item ->> ''providerDomain''\)';
  found integer := pg_catalog.regexp_count(definition, comparison);
BEGIN
  -- Already changed: running this file again changes nothing.
  IF found = 0 THEN RETURN; END IF;
  -- Once for an account that lapsed, once for an active one.
  IF found <> 2 THEN
    RAISE EXCEPTION 'capture_accepted_turn_connection_authorities() is not the expected definition'
      USING ERRCODE = '55000';
  END IF;
  EXECUTE pg_catalog.regexp_replace(definition, comparison, '', 'g');
END
$moved_address$;
