-- deployment-mode: rolling
-- Invited-user setup links were HMAC(OPENGENI_BETTER_AUTH_SECRET, delivery
-- id, invitation id). Organization admins read both ids from the invitation
-- API, so anyone who also held the secret could compute a setup link for any
-- address they invited and claim it without the recipient. Each delivery now
-- gets a random key that never leaves the database except to the code that
-- sends its email, and new links bind that key too.
--
-- The key is set once, on the first claim of a delivery whose link was never
-- prepared. A delivery a previous release already prepared keeps no key, so
-- its retries rebuild the same frozen email. Rolling: a previous release
-- ignores the new claim field and keeps building links without the key; a
-- retry of such a delivery still matches its frozen email (the sending code
-- also tries the keyless link for a frozen email). The reverse doesn't hold:
-- a previous release can't rebuild an email this release froze with a keyed
-- link, so its retry of that delivery fails and a retry on a current pod (or,
-- after a rollback, a new invitation) is needed. Links prepared without a key
-- stay computable from the ids until they expire or are revoked.
-- CREATE OR REPLACE keeps the owner and EXECUTE grants.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

ALTER TABLE organization_user_setup_deliveries ADD COLUMN IF NOT EXISTS setup_token_key text;

CREATE OR REPLACE FUNCTION claim_organization_user_setup_delivery_v2(p_command jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path FROM CURRENT
AS $function$
DECLARE
  result jsonb;
  delivery_id_value uuid;
  delivery organization_user_setup_deliveries%ROWTYPE;
BEGIN
  result := opengeni_private.claim_organization_user_setup_delivery_unfenced_0401(
    p_command
  );
  IF result ->> 'claimed' IS DISTINCT FROM 'true' THEN
    RETURN result;
  END IF;
  delivery_id_value := nullif(result #>> '{delivery,id}', '')::uuid;
  PERFORM pg_catalog.set_config(
    'opengeni.organization_tenancy_lifecycle', 'organization_membership_lifecycle', true
  );
  UPDATE organization_user_setup_deliveries SET
    setup_token_key = pg_catalog.encode(
      pg_catalog.sha256(pg_catalog.convert_to(
        pg_catalog.gen_random_uuid()::text || pg_catalog.gen_random_uuid()::text, 'UTF8'
      )),
      'hex'
    )
  WHERE id = delivery_id_value
    AND setup_token_key IS NULL
    AND token_digest IS NULL
    AND payload_digest IS NULL;
  SELECT * INTO delivery FROM organization_user_setup_deliveries candidate
  WHERE candidate.id = delivery_id_value;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'organization setup delivery is unavailable' USING ERRCODE = 'P0002';
  END IF;
  RETURN result || jsonb_build_object(
    'setupTokenTransport', delivery.setup_token_transport,
    'payloadDigest', delivery.payload_digest,
    'setupTokenKey', delivery.setup_token_key
  );
END
$function$;

-- Pin the definer's path with pg_temp last, so a caller's temporary objects
-- never stand in for the ones it names.
DO $definer_search_path$
BEGIN
  EXECUTE format('ALTER FUNCTION claim_organization_user_setup_delivery_v2(jsonb) SET search_path = pg_catalog, %I, pg_temp', current_schema());
END
$definer_search_path$;

COMMENT ON FUNCTION claim_organization_user_setup_delivery_v2(p_command jsonb) IS 'Rolling claim projection including the frozen setup transport, legacy payload digest and the delivery''s server-only setup-link key.';
