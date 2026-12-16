-- deployment-mode: rolling
-- Seat-exempt email domains. The operator of a deployment can name email
-- domains whose people use no plan seat in any organization, so its own
-- support staff can join a customer's organization without taking one of the
-- seats the customer pays for. Additive and inert until an owner sets a
-- domain: with no revision (or an empty list) seat counting and seat
-- enforcement are unchanged.
--
-- A person is exempt only while their own sign-in email is verified and its
-- domain is on the list. A pending invitation is exempt when the person it is
-- bound to is exempt, or, while it is still unbound, when its address is at a
-- listed domain (only someone who verifies that address can ever bind it).
-- Exemption is read live: taking a domain off the list, or a person changing
-- their email, makes them count again. Existing people stay, as after a
-- downgrade.
--
-- Rolling: the previous release reads no new shape. It only sees lower seat
-- counts once a domain is set.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '10min';

-- Append-only, owner-only history. The newest revision for a data schema is
-- the current list.
CREATE TABLE IF NOT EXISTS opengeni_private.seat_exempt_email_domain_revisions (
  data_schema text NOT NULL,
  revision bigint NOT NULL CHECK (revision > 0),
  domains text[] NOT NULL CHECK (cardinality(domains) <= 100),
  operator text NOT NULL CHECK (octet_length(operator) BETWEEN 1 AND 200),
  reason text NOT NULL CHECK (octet_length(reason) BETWEEN 6 AND 1000),
  database_role text NOT NULL DEFAULT session_user,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (data_schema, revision)
);
REVOKE ALL ON opengeni_private.seat_exempt_email_domain_revisions FROM PUBLIC;

-- Owner-only, revision-fenced. p_expected_revision is the current revision
-- (0 before the first write); a stale value fails with 40001 and writes
-- nothing. Domains are trimmed, lower-cased, stripped of a leading "@",
-- deduplicated and sorted; an empty list clears the exemption. The setter and
-- the helpers below run as their caller, so only a role that can write the
-- owner-only table can change the list, whatever EXECUTE grants exist.
CREATE OR REPLACE FUNCTION opengeni_private.set_seat_exempt_email_domains(
  p_domains text[], p_operator text, p_reason text, p_expected_revision bigint
) RETURNS jsonb LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
DECLARE target text := session_tenancy_fence_target_schema()::regnamespace::text;
  normalized text[];
  prior opengeni_private.seat_exempt_email_domain_revisions%ROWTYPE;
  result opengeni_private.seat_exempt_email_domain_revisions%ROWTYPE;
BEGIN
  IF p_expected_revision IS NULL THEN
    RAISE EXCEPTION 'Seat-exempt email domains require the expected revision' USING ERRCODE = '22023';
  END IF;
  IF p_domains IS NULL OR array_position(p_domains, NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'Seat-exempt email domains require a list of domains' USING ERRCODE = '22023';
  END IF;
  SELECT coalesce(array_agg(DISTINCT domain ORDER BY domain), '{}') INTO normalized
    FROM (SELECT regexp_replace(lower(btrim(entry)), '^@', '') AS domain FROM unnest(p_domains) entry) entries;
  IF cardinality(normalized) > 100 OR EXISTS (SELECT 1 FROM unnest(normalized) domain
    WHERE octet_length(domain) > 253
      OR domain !~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$') THEN
    RAISE EXCEPTION 'Seat-exempt email domains must be at most 100 domain names such as example.com' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('seat-exempt-email-domains:' || target, 0));
  SELECT * INTO prior FROM opengeni_private.seat_exempt_email_domain_revisions
    WHERE data_schema = target ORDER BY revision DESC LIMIT 1;
  IF p_expected_revision <> coalesce(prior.revision, 0) THEN
    RAISE EXCEPTION 'Seat-exempt email domains changed' USING ERRCODE = '40001';
  END IF;
  INSERT INTO opengeni_private.seat_exempt_email_domain_revisions
    (data_schema, revision, domains, operator, reason)
  VALUES (target, coalesce(prior.revision, 0) + 1, normalized, p_operator, p_reason)
  RETURNING * INTO result;
  RETURN jsonb_build_object('revision', result.revision, 'domains', to_jsonb(result.domains),
    'previousRevision', coalesce(prior.revision, 0), 'previousDomains', to_jsonb(coalesce(prior.domains, '{}')),
    'operator', result.operator, 'changedAt', result.changed_at);
END $$;

-- The current list; empty when none was ever set.
CREATE OR REPLACE FUNCTION opengeni_private.seat_exempt_email_domains()
RETURNS text[] LANGUAGE sql STABLE SET search_path FROM CURRENT AS $$
  SELECT coalesce((SELECT setting.domains FROM opengeni_private.seat_exempt_email_domain_revisions setting
    WHERE setting.data_schema = session_tenancy_fence_target_schema()::regnamespace::text
    ORDER BY setting.revision DESC LIMIT 1), '{}');
$$;

-- A person is exempt while their own verified sign-in email is at a listed
-- domain. Unverified emails, unknown people and non-human subjects never are.
CREATE OR REPLACE FUNCTION opengeni_private.seat_exempt_subject(p_subject_id text, p_domains text[])
RETURNS boolean LANGUAGE sql STABLE SET search_path FROM CURRENT AS $$
  SELECT cardinality(p_domains) > 0 AND p_subject_id LIKE 'user:%' AND EXISTS (
    SELECT 1 FROM auth_users person
    WHERE person.id = substr(p_subject_id, 6) AND person.email_verified IS TRUE
      AND substring(lower(btrim(person.email)) FROM '@([^@]+)$') = ANY (p_domains));
$$;

-- A bound invitation follows the person it is bound to, whatever address it
-- was sent to. An unbound one follows its address.
CREATE OR REPLACE FUNCTION opengeni_private.seat_exempt_invitation(
  p_target_subject_id text, p_target_email text, p_domains text[]
) RETURNS boolean LANGUAGE sql STABLE SET search_path FROM CURRENT AS $$
  SELECT cardinality(p_domains) > 0 AND CASE
    WHEN p_target_subject_id IS NOT NULL THEN opengeni_private.seat_exempt_subject(p_target_subject_id, p_domains)
    ELSE coalesce(substring(lower(btrim(p_target_email)) FROM '@([^@]+)$') = ANY (p_domains), false) END;
$$;

REVOKE ALL ON FUNCTION opengeni_private.set_seat_exempt_email_domains(text[],text,text,bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_private.seat_exempt_email_domains() FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_private.seat_exempt_subject(text,text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_private.seat_exempt_invitation(text,text,text[]) FROM PUBLIC;

-- Same body as the baseline, except that exempt people and exempt
-- invitations are not counted.
CREATE OR REPLACE FUNCTION organization_plan_seats_used(p_account_id uuid)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $body$
DECLARE seats integer; previous_marker text := current_setting('opengeni.organization_tenancy_lifecycle', true);
  exempt_domains text[];
BEGIN
  IF p_account_id IS DISTINCT FROM opengeni_private.current_account_id() THEN
    RAISE EXCEPTION 'Plan account scope mismatch' USING ERRCODE = '42501';
  END IF;
  exempt_domains := opengeni_private.seat_exempt_email_domains();
  PERFORM set_config('opengeni.organization_tenancy_lifecycle', 'organization_membership_lifecycle', true);
  SELECT (SELECT count(*) FROM organization_memberships counted WHERE counted.account_id = p_account_id
    AND counted.subject_id LIKE 'user:%' AND counted.status IN ('active','provisioning')
    AND (cardinality(exempt_domains) = 0
      OR NOT opengeni_private.seat_exempt_subject(counted.subject_id, exempt_domains))) +
    (SELECT count(*) FROM organization_membership_invitations invitation
      WHERE invitation.account_id = p_account_id AND invitation.status = 'pending'
        AND invitation.expires_at > clock_timestamp()
        AND NOT EXISTS (SELECT 1 FROM organization_memberships membership
          WHERE membership.account_id = p_account_id AND membership.subject_id = invitation.target_subject_id
            AND membership.subject_id LIKE 'user:%' AND membership.status IN ('active','provisioning'))
        AND (cardinality(exempt_domains) = 0 OR NOT opengeni_private.seat_exempt_invitation(
          invitation.target_subject_id, invitation.target_email, exempt_domains))) INTO seats;
  PERFORM set_config('opengeni.organization_tenancy_lifecycle', coalesce(previous_marker,''), true);
  RETURN seats;
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('opengeni.organization_tenancy_lifecycle', coalesce(previous_marker,''), true);
  RAISE;
END $body$;

DO $pin$
DECLARE routine text;
BEGIN
  FOREACH routine IN ARRAY ARRAY[
    format('%I.organization_plan_seats_used(uuid)', current_schema()),
    'opengeni_private.set_seat_exempt_email_domains(text[],text,text,bigint)',
    'opengeni_private.seat_exempt_email_domains()',
    'opengeni_private.seat_exempt_subject(text,text[])',
    'opengeni_private.seat_exempt_invitation(text,text,text[])'
  ] LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = pg_catalog, %I, opengeni_private, pg_temp',
      routine, current_schema());
  END LOOP;
END $pin$;

-- The seat trigger keeps its body (1125, with the 1595 account-deletion
-- fence); two places learn about exemption. Patching the installed
-- definition keeps its owner, grants, triggers and pinned search path, and
-- fails on drift instead of silently dropping another migration's change.
-- The invitation trigger does not fire on target_email, and nothing
-- re-addresses a pending invitation, so an unbound invitation's exemption is
-- fixed when it is created.
DO $patch$
DECLARE
  definition text := pg_get_functiondef('opengeni_private.enforce_organization_plan_seats()'::regprocedure);
  -- 1. Binding or re-targeting keeps a seat the invitation already held. An
  --    exempt invitation held none.
  held_anchor constant text := $a$          AND subject_id LIKE 'user:%' AND status IN ('active','provisioning')) INTO reserved;$a$;
  -- 2. An exempt person or invitation needs no seat.
  count_anchor constant text := $a$  IF NOT reserved THEN
    seats := organization_plan_seats_used(NEW.account_id);$a$;
  anchor text;
BEGIN
  FOREACH anchor IN ARRAY ARRAY[held_anchor, count_anchor] LOOP
    IF length(definition) - length(replace(definition, anchor, '')) <> length(anchor) THEN
      RAISE EXCEPTION 'seat-exempt email domains seat trigger anchor drift';
    END IF;
  END LOOP;
  definition := replace(definition, held_anchor, held_anchor || $body$
      IF reserved AND opengeni_private.seat_exempt_invitation(
        OLD.target_subject_id, OLD.target_email, opengeni_private.seat_exempt_email_domains()) THEN
        reserved := false;
      END IF;$body$);
  definition := replace(definition, count_anchor, $body$  -- People at a seat-exempt email domain use no seat (migration 1923).
  IF NOT reserved THEN
    IF TG_TABLE_NAME = 'organization_memberships' THEN
      reserved := opengeni_private.seat_exempt_subject(NEW.subject_id, opengeni_private.seat_exempt_email_domains());
    ELSE
      reserved := opengeni_private.seat_exempt_invitation(
        NEW.target_subject_id, NEW.target_email, opengeni_private.seat_exempt_email_domains());
    END IF;
  END IF;
$body$ || count_anchor);
  EXECUTE definition;
END
$patch$;
