-- deployment-mode: rolling
-- A turn that was interrupted during a model request, recovered, and then
-- moved to another provider can make its next request.
--
-- The admission guard refuses a turn's model request while an earlier one of
-- the same turn has no known outcome, so that no request is repeated while its
-- answer may still be used. Requests of an earlier attempt that closed as
-- failed or recoverable are exempt, because a closed attempt can no longer
-- write: its answer is never used. That exemption covered only requests to the
-- same provider, so a turn that carried on well after an interruption was
-- refused, and failed, on its first request after a switch to another one.
--
-- The exemption now covers every provider. Requests of the running attempt and
-- of an attempt that is not closed still block every provider, also one that is
-- no longer registered, and no stored outcome changes.
--
-- Only this condition changes. The rest of the body, the owner, the grants, the
-- SET clauses and the triggers stay as they are.
--
-- Rolling: the previous release checks its stricter copy of the rule before it
-- inserts, so it refuses the same requests as before. This release against the
-- previous guard is refused by the guard, as before.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $settled_attempts_do_not_fence_other_providers$
DECLARE
  routine constant regprocedure :=
    'opengeni_private.guard_subscription_disconnect_admission()'::regprocedure;
  definition constant text := pg_catalog.pg_get_functiondef(routine);
  same_provider_only constant text :=
    'AND prior.provider = NEW.provider AND attempt.state = ''closed''';
  any_provider constant text := 'AND attempt.state = ''closed''';
BEGIN
  IF pg_catalog.array_length(pg_catalog.string_to_array(definition, same_provider_only), 1)
    IS DISTINCT FROM 2
  THEN
    RAISE EXCEPTION '% does not limit closed attempts to one provider as expected', routine;
  END IF;
  EXECUTE pg_catalog.replace(definition, same_provider_only, any_provider);
END;
$settled_attempts_do_not_fence_other_providers$;
